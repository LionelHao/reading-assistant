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
                         remove: { id in removal = available.first { $0.id == id } })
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
                .fullScreenCover(item: $workspace) { WorkspaceView(screen: $0) }
                .sheet(isPresented: $knowledgeSearch) { KnowledgeSearchView() }
                .sheet(isPresented: $connection) {
                    if pilot.connected {
                        NavigationStack {
                            Form { CloudShelfSection(shelf: pilot) }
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

    @MainActor private func remove(_ book: Book) async {
        let id = book.id.uuidString
        do {
            try await pilot.removeFromPhone(book, db: db)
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
            let book = Book(context: db)
            book.id = id
            book.title = url.deletingPathExtension().lastPathComponent
            book.added = .now
            book.isPDF = pdf
            book.page = 0
            do { try db.save() } catch {
                db.delete(book)
                try? FileManager.default.removeItem(at: Documents.directory(id))
                throw error
            }
        } catch { self.error = error.localizedDescription }
    }
}

extension View {
    func readingAlert(_ message: Binding<String?>) -> some View {
        alert("阅读助理", isPresented: Binding(get: { message.wrappedValue != nil },
                                          set: { if !$0 { message.wrappedValue = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(message.wrappedValue ?? "") }
    }
}

struct SettingsView: View {
    @ObservedObject var pilot: CloudShelf
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ModelSettings()
    @State private var original = ModelSettings()
    @State private var loaded = false
    @State private var secret = ""
    @State private var status = ""
    @State private var busy = false

    var body: some View {
        NavigationStack {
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
                } footer: { Text("密钥保存在本机钥匙串。更换服务地址时请重新输入密钥。") }
                Section {
                    NavigationLink("个人检索服务") { PersonalRAGSettings() }
                } footer: { Text("默认仅本地。个人检索与模型设置分开保存。") }
                CloudShelfSection(shelf: pilot)
            }
            .scrollContentBackground(.hidden).background(ReadingStyle.paper)
            .tint(ReadingStyle.accent)
            .disabled(busy)
            .navigationTitle("设置").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        do { try Credentials.save(configuration()); dismiss() }
                        catch { status = error.localizedDescription }
                    }.disabled(busy)
                }
            }
            .onAppear {
                // Returning from personal retrieval settings must preserve the address paired with the draft key.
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
    }

    private func configuration() throws -> ModelSettings {
        var config = draft
        config.key = !secret.isEmpty ? secret : (draft.baseURL == original.baseURL ? original.key : "")
        return try config.validated()
    }
}
