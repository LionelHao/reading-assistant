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
    @FetchRequest(sortDescriptors: [SortDescriptor(\Book.added, order: .reverse)]) private var books: FetchedResults<Book>
    @State private var removal: Book?
    @State private var choosing = false
    @State private var settings = false
    @State private var importing = false
    @State private var error: String?

    @Environment(\.dynamicTypeSize) private var textSize
    @StateObject private var pilot = CloudShelf()
    @Environment(\.scenePhase) private var phase
    @AppStorage("lastOpenedBookID") private var lastOpened = ""

    private var featured: Book? { books.first { !$0.isDeleted && $0.managedObjectContext != nil && $0.id.uuidString == lastOpened } ?? books.first { !$0.isDeleted && $0.managedObjectContext != nil } }

    private func reader(_ book: Book) -> some View {
        ReaderView(book: book).onAppear { lastOpened = book.id.uuidString }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HStack {
                        Text("我的书架").font(.system(.largeTitle, design: .serif, weight: .bold))
                            .accessibilityAddTraits(.isHeader)
                        Spacer()
                        Button { settings = true } label: {
                            Image(systemName: "slider.horizontal.3").font(.system(size: 19)).frame(width: 46, height: 46)
                                .background(ReadingStyle.wash, in: Circle())
                        }.accessibilityLabel("模型设置")
                    }
                    if let book = featured {
                        NavigationLink { reader(book) } label: {
                            ReadingHero(book: book, returning: book.id.uuidString == lastOpened)
                        }.buttonStyle(.plain)
                    } else {
                        Button { choosing = true } label: { ReadingHero(book: nil, returning: false) }
                            .buttonStyle(.plain).disabled(importing)
                    }
                    if !books.isEmpty {
                        HStack(spacing: 8) {
                            Text("全部文档").font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
                            Text(books.count, format: .number).font(.subheadline.monospacedDigit())
                                .foregroundStyle(ReadingStyle.muted)
                            Spacer()
                            Button { choosing = true } label: {
                                if textSize.isAccessibilitySize {
                                    Image(systemName: "plus").font(.system(size: 19, weight: .medium))
                                } else { Label("导入", systemImage: "plus") }
                            }.accessibilityLabel("导入文档")
                                .buttonStyle(ReadingAction()).disabled(importing)
                        }.padding(.top, 4)
                        LazyVStack(spacing: 0) {
                            ForEach(books, id: \.objectID) { book in
                                if !book.isDeleted && book.managedObjectContext != nil {
                                Rectangle().fill(ReadingStyle.rule).frame(height: 1)
                                NavigationLink { reader(book) } label: { BookRow(book: book) }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        Button("从手机移除并排除同步", role: .destructive) { removal = book }
                                    }
                                }
                            }
                        }.padding(.top, -8)
                    }
                }.padding(.horizontal, 22).padding(.top, 12).padding(.bottom, 28)
            }
            .background(ReadingStyle.paper).foregroundStyle(ReadingStyle.ink)
            .navigationTitle("书架").toolbar(.hidden, for: .navigationBar)
            .safeAreaInset(edge: .bottom) {
                if importing { ProgressView("正在导入…").padding().background(.regularMaterial, in: Capsule()) }
            }
            .fileImporter(isPresented: $choosing, allowedContentTypes: [.plainText, .pdf]) { result in
                switch result {
                case .failure(let err):
                    if (err as NSError).code != NSUserCancelledError { error = err.localizedDescription }
                case .success(let url): Task { await add(url) }
                }
            }
            .sheet(isPresented: $settings) { SettingsView(pilot: pilot) }
            .confirmationDialog("从 iPhone 移除《" + (removal?.title ?? "") + "》及其本地讨论？", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }), titleVisibility: .visible, presenting: removal) { book in
                Button("移除并排除同步", role: .destructive) {
                    Task {
                        do { try await pilot.removeFromPhone(book, db: db); await pilot.refresh(db) }
                        catch { self.error = error.localizedDescription }
                    }
                }
                Button("取消", role: .cancel) {}
            } message: { _ in Text("以后这本书不会自动下载。Mac 上的原件保留。") }
            .readingAlert($error)
        }
            .task(id: phase) {
                guard phase == .active else { return }
                while !Task.isCancelled {
                    await pilot.refresh(db)
                    do { try await Task.sleep(for: .seconds(12)) } catch { return }
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .pilotTurnSaved)) { _ in Task { await pilot.refresh(db) } }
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
    @State private var secret = ""
    @State private var status = ""
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("服务地址").font(.caption).foregroundStyle(ReadingStyle.muted)
                        TextField("https://", text: $draft.baseURL).keyboardType(.URL)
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
                } footer: { Text("密钥保存在此 iPhone 的钥匙串。更换服务地址时请重新输入密钥。") }
                CloudShelfSection(shelf: pilot)
            }
            .scrollContentBackground(.hidden).background(ReadingStyle.paper)
            .tint(ReadingStyle.accent)
            .disabled(busy)
            .navigationTitle("模型设置").navigationBarTitleDisplayMode(.inline)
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
                do { original = try Credentials.load(); draft = original }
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
