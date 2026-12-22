import SwiftUI
import CoreData
import UniformTypeIdentifiers

@main
struct ReadingAssistantApp: App {
    private let database = Result { try ShelfDatabase.container() }
    var body: some Scene {
        WindowGroup {
            switch database {
            case .success(let container):
                ShelfView().environment(\.managedObjectContext, container.viewContext)
                    .tint(ReadingStyle.accent)
            case .failure(let error):
                ContentUnavailableView("无法打开书架", systemImage: "books.vertical",
                                       description: Text(error.localizedDescription))
            }
        }
    }
}

struct ShelfView: View {
    @Environment(\.managedObjectContext) private var db
    @Environment(\.scenePhase) private var phase
    @FetchRequest(sortDescriptors: [SortDescriptor(\Book.added, order: .reverse)]) private var books: FetchedResults<Book>
    @StateObject private var pilot = CloudShelf()
    @AppStorage("lastOpenedBookID") private var lastOpened = ""
    @AppStorage("shelf.firstUseDone.v1") private var firstUseDone = false
    @AppStorage("shelf.stars.v1") private var starIDs = ""
    @AppStorage("shelf.recent.v1") private var recentIDs = ""
    @State private var metadata: [UUID: ShelfMetadata] = [:]
    @State private var path: [UUID] = []
    @State private var detailID: UUID?
    @State private var removal: Book?
    @State private var localRemoval: Book?
    @State private var restoring = false
    @State private var localList = false
    @State private var launch = HighlightLaunch()
    @State private var preview: ReaderHighlight?
    @StateObject private var highlights = ReaderHighlights()
    @State private var choosing = false
    @State private var settings = false
    @State private var knowledgeSearch = false
    @State private var workspace: WorkspaceScreen?
    @State private var connection = false
    @State private var importing = false
    @State private var error: String?

    private var currentBooks: [Book] {
        books.filter { !$0.isDeleted && $0.managedObjectContext != nil }
    }

    private func shelfItems(_ books: [Book]) -> [ShelfItem] {
        let stars = Set(starIDs.split(separator: ",").map(String.init))
        let recents = ([lastOpened] + recentIDs.split(separator: ",").map(String.init)).enumerated()
        let rank = Dictionary(recents.map { ($0.element, $0.offset) }, uniquingKeysWith: min)
        return books.map { book in
            let id = book.id.uuidString
            let progress = UserDefaults.standard.integer(forKey: "reader.progress." + id)
            return ShelfItem(id: book.id, title: book.title, page: max(0, book.page), isPDF: book.isPDF,
                             metadata: metadata[book.id] ?? ShelfMetadata(byline: "", isArticle: false),
                             starred: stars.contains(id), progress: min(100, max(0, progress)), recent: rank[id] ?? .max)
        }
    }

    private func toggleStar(_ id: UUID) {
        var stars = Set(starIDs.split(separator: ",").map(String.init))
        if !stars.insert(id.uuidString).inserted { stars.remove(id.uuidString) }
        starIDs = stars.sorted().joined(separator: ",")
    }

    private func remember(_ id: UUID) {
        let previous = recentIDs.split(separator: ",").map(String.init)
        let recents = [id.uuidString] + previous.filter { $0 != id.uuidString }
        recentIDs = recents.joined(separator: ",")
        lastOpened = id.uuidString
    }

    var body: some View {
        let available = currentBooks
        Group {
            if !firstUseDone, !pilot.connected, available.isEmpty {
                CloudConnectionView(shelf: pilot, firstUse: true) { firstUseDone = true }
            } else {
                library(available).onAppear { firstUseDone = true }
            }
        }
        .task(id: phase) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                if pilot.connected { await pilot.refresh(db) }
                do { try await Task.sleep(for: .seconds(12)) } catch { return }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .pilotTurnSaved)) { _ in
            if pilot.connected { Task { await pilot.refresh(db) } }
        }
    }

    private func library(_ available: [Book]) -> some View {
        let ids = available.map(\.id)
        let items = shelfItems(available)
        return NavigationStack(path: $path) {
            ShelfBrowser(items: items, importing: importing, connected: pilot.connected,
                         chooseFile: { choosing = true }, settings: { settings = true },
                         knowledgeSearch: { knowledgeSearch = true }, workspace: { workspace = $0 },
                         cloud: { connection = true }, detail: { detailID = $0 }, star: toggleStar,
                         remove: { id in localRemoval = available.first { $0.id == id } },
                         removeShared: { id in removal = available.first { $0.id == id } },
                         showMarks: showHighlights, restore: { restoring = true })
                .navigationTitle("书架").toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: UUID.self) { id in
                    if let book = available.first(where: { $0.id == id }) {
                        ReaderView(book: book).onAppear { remember(id) }
                    } else { ContentUnavailableView("找不到这份资料", systemImage: "doc") }
                }
                .task(id: ids) {
                    let missing = ids.filter { metadata[$0] == nil }
                    let fresh = await Task.detached(priority: .utility) {
                        Dictionary(uniqueKeysWithValues: missing.map { ($0, ShelfMetadata.read($0)) })
                    }.value
                    guard !Task.isCancelled else { return }
                    let present = Set(ids)
                    metadata = metadata.filter { present.contains($0.key) }.merging(fresh) { _, next in next }
                }
                .safeAreaInset(edge: .bottom) {
                    if importing || (items.isEmpty && pilot.running) {
                        ProgressView(importing ? "正在导入…" : "正在接收 iCloud 书架…")
                            .padding().background(.regularMaterial, in: Capsule())
                    }
                }
                .fileImporter(isPresented: $choosing, allowedContentTypes: [.plainText, .pdf]) { result in
                    switch result {
                    case .failure(let err):
                        if (err as NSError).code != NSUserCancelledError { error = err.localizedDescription }
                    case .success(let url): Task { await add(url) }
                    }
                }
                .sheet(isPresented: $settings) { SettingsView(pilot: pilot) }
                .fullScreenCover(item: $workspace) { WorkspaceView(screen: $0, launch: launch) }
                .fullScreenCover(isPresented: $localList) {
                    LocalHighlightList(store: highlights, select: { preview = $0 },
                                       close: { localList = false })
                        .fullScreenCover(item: $preview) { item in HighlightSourceView(item: item) }
                }
                .sheet(item: $localRemoval) { book in
                    RemoveFromDevice(book: book) { cancelMarks in
                        localRemoval = nil
                        Task { await remove(book, exclude: false, cancelMarks: cancelMarks) }
                    }
                }
                .sheet(isPresented: $restoring) {
                    NavigationStack {
                        List {
                            let removed = ShelfFiles.removedBooks()
                            ForEach(removed.keys.sorted(), id: \.self) { key in
                                Button(removed[key] ?? key) {
                                    restoring = false
                                    if pilot.connected && (try? MobileCatalog.load().formats[key]) != nil {
                                        pilot.restoreDownload(key)
                                        Task { await pilot.refresh(db) }
                                    } else { choosing = true }
                                }
                            }
                        }
                        .navigationTitle("重新加入本机").navigationBarTitleDisplayMode(.inline)
                        .toolbar { Button("关闭") { restoring = false } }
                    }
                }
                .sheet(isPresented: $knowledgeSearch) { KnowledgeSearchView() }
                .sheet(isPresented: $connection) {
                    if pilot.connected {
                        NavigationStack {
                            Form { CloudShelfSection(shelf: pilot) }
                                .scrollContentBackground(.hidden).background(ReadingStyle.paper)
                                .navigationTitle("iCloud 书架").navigationBarTitleDisplayMode(.inline)
                                .toolbar { Button("关闭") { connection = false } }
                        }
                    } else {
                        CloudConnectionView(shelf: pilot, firstUse: false) { connection = false }
                    }
                }
                .sheet(isPresented: Binding(get: { detailID != nil }, set: { if !$0 { detailID = nil } })) {
                    if let item = items.first(where: { $0.id == detailID }) {
                        ShelfDetail(item: item, toggleStar: { toggleStar(item.id) }) {
                            detailID = nil
                            path.append(item.id)
                        }
                    }
                }
                .confirmationDialog("从本机移除《" + (removal?.title ?? "") + "》及其本地讨论？",
                                    isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
                                    titleVisibility: .visible, presenting: removal) { book in
                    Button("移除并排除同步", role: .destructive) { Task { await remove(book) } }
                    Button("取消", role: .cancel) {}
                } message: { _ in
                    Text("排除名单会同步到同一书架。其他 iPhone 和 iPad 也将停止接收这个版本和它的讨论，已下载的副本和 Mac 原件保留。")
                }
                .readingAlert($error)
        }
    }

    private func showHighlights(_ mode: String) {
        if WorkspaceClient.enabled && mode != "local" {
            launch = HighlightLaunch(mode: mode)
            workspace = .highlights
        } else {
            do { try highlights.localList(); localList = true }
            catch { self.error = error.localizedDescription }
        }
    }

    @MainActor private func remove(_ book: Book, exclude: Bool = true, cancelMarks: Set<String> = []) async {
        let id = book.id.uuidString
        do {
            try await pilot.removeFromPhone(book, db: db, exclude: exclude, cancelMarks: cancelMarks)
            starIDs = starIDs.split(separator: ",").filter { $0 != id }.joined(separator: ",")
            recentIDs = recentIDs.split(separator: ",").filter { $0 != id }.joined(separator: ",")
            if lastOpened == id { lastOpened = "" }
            await pilot.refresh(db)
        } catch { self.error = error.localizedDescription }
    }


    @MainActor private func add(_ url: URL) async {
        importing = true
        defer { importing = false }
        let id = UUID()
        do {
            let pdf = try await Task.detached { try Documents.importFile(url, id: id) }.value
            let digest = try await Task.detached { try ShelfFiles.contentID(.init(id: id, pdf: pdf)) }.value
            let book = Book(context: db)
            book.id = id
            book.title = url.deletingPathExtension().lastPathComponent
            book.added = .now
            book.isPDF = pdf
            book.page = 0
            do {
                try pilot.saveBook(book, digest: digest, in: db)
            } catch {
                try? FileManager.default.removeItem(at: Documents.directory(id))
                throw error
            }
        } catch { self.error = error.localizedDescription }
    }
}

struct SettingsView: View {
    @ObservedObject var pilot: CloudShelf
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    NavigationLink {
                        PersonalRAGSettings()
                    } label: {
                        Label("个人检索服务", systemImage: "desktopcomputer")
                    }
                    NavigationLink {
                        ModelSettingsView()
                    } label: {
                        Label("独立模型", systemImage: "text.bubble")
                    }
                }.listRowBackground(ReadingStyle.surface)
                CloudShelfSection(shelf: pilot)
            }
            .scrollContentBackground(.hidden).background(ReadingStyle.paper)
            .navigationTitle("设置").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
        }.tint(ReadingStyle.accent)
    }
}

private struct ModelSettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ModelSettings()
    @State private var original = ModelSettings()
    @State private var loaded = false
    @State private var secret = ""
    @State private var status = ""
    @State private var busy = false

    var body: some View {
        Form {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text("服务地址").font(.caption).foregroundStyle(ReadingStyle.muted)
                    TextField("https://", text: Binding(get: { draft.baseURL }, set: { address in
                        guard address != draft.baseURL else { return }
                        secret = ""
                        status = ""
                        draft.baseURL = address
                    })).keyboardType(.URL)
                }.padding(.vertical, 4)
                VStack(alignment: .leading, spacing: 6) {
                    Text("模型名称").font(.caption).foregroundStyle(ReadingStyle.muted)
                    TextField("输入模型名称", text: $draft.model)
                }.padding(.vertical, 4)
                VStack(alignment: .leading, spacing: 6) {
                    Text("API Key").font(.caption).foregroundStyle(ReadingStyle.muted)
                    SecureField(original.key.isEmpty || draft.baseURL != original.baseURL ? "输入密钥" : "已保存 · 输入可替换", text: $secret)
                }.padding(.vertical, 4)
            } header: {
                Label("OpenAI 兼容服务", systemImage: "network").textCase(nil)
            }.autocorrectionDisabled().textInputAutocapitalization(.never)
                .listRowBackground(ReadingStyle.surface)
            Section {
                Button("测试连接") {
                    busy = true
                    status = "正在测试流式回复…"
                    Task {
                        defer { busy = false }
                        do {
                            try await ModelClient.stream(settings: try configuration(), question: try PromptCatalog.render("portable.test"),
                                                         passage: nil) { _ in }
                            status = "连接成功，模型已返回流式回复。"
                        } catch { status = error.localizedDescription }
                    }
                }
                if !status.isEmpty { Text(status).font(.footnote) }
            } footer: {
                Text("测试会请求模型。密钥保存在本机钥匙串，改地址后需重新输入。")
            }.listRowBackground(ReadingStyle.surface)
        }
        .scrollContentBackground(.hidden).background(ReadingStyle.paper)
        .tint(ReadingStyle.accent)
        .disabled(busy)
        .navigationTitle("独立模型").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") {
                    do { try Credentials.save(configuration()); dismiss() }
                    catch { status = error.localizedDescription }
                }.disabled(busy)
            }
        }
        .onAppear {
            guard !loaded else { return }
            loaded = true
            do {
                original = try Credentials.load()
                draft.baseURL = original.baseURL
                draft.model = original.model
            }
            catch { status = error.localizedDescription }
        }
    }

    private func configuration() throws -> ModelSettings {
        var config = draft
        config.key = !secret.isEmpty ? secret : (draft.baseURL == original.baseURL ? original.key : "")
        return try config.validated()
    }
}


private struct RemoveFromDevice: View {
    @ObservedObject var book: Book
    let remove: (Set<String>) -> Void
    @Environment(\.dismiss) private var dismiss
    @StateObject private var store = ReaderHighlights()
    @State private var keep = true
    @State private var ready = false
    @State private var busy = false
    @State private var failure: String?

    private var marks: [ReaderHighlight] {
        store.items.filter { $0.sourceId == store.source && ["book", "ocr"].contains($0.kind) }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(book.title).font(ReadingStyle.heading(22))
                    Text("仅移除本机书架副本与阅读位置。讨论、其他设备和同步设置保持不变。")
                        .font(.subheadline)
                }
                if ready {
                    Section {
                        Toggle("保留个人划线（\(marks.count) 条）", isOn: $keep)
                            .disabled(marks.isEmpty || store.message != nil || !store.pending.isEmpty)
                    } footer: {
                        if store.message != nil || !store.pending.isEmpty {
                            Text("暂时不能核对全部划线，移书时保留个人划线。")
                        } else {
                            Text(keep ? "保留颜色和想法，再次加入同一版本即可回到原文。" :
                                 "将同时取消以上划线，共用工作区的标记会同步取消。保留想法与历史引用。")
                        }
                    }
                } else { ProgressView() }
                Button("从本机移除", role: .destructive) {
                    busy = true
                    Task {
                        do {
                            let local = keep ? [] : marks.filter { !store.isShared($0) }
                            if !keep { try await store.removeShared(marks.filter { store.isShared($0) }) }
                            remove(Set(local.map(\.id)))
                        } catch {
                            busy = false
                            failure = error.localizedDescription
                        }
                    }
                }.disabled(!ready || busy)
            }
            .navigationTitle("从本机移除").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("取消") { dismiss() }.disabled(busy) }
            .task { await store.open(book); ready = true }
            .readingAlert($failure)
        }.presentationDetents([.medium, .large]).interactiveDismissDisabled(busy)
    }
}
