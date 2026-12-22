import SwiftUI
import CoreData
import PDFKit

struct SourceDetails: View {
    let source: CloudReference
    @Environment(\.managedObjectContext) private var db
    @Environment(\.dismiss) private var dismiss
    @State private var target: Book?
    @State private var pageTarget: Book?
    @State private var loaded = false
    @State private var unresolved = false
    var body: some View {
        NavigationStack {
            Group {
                if let target { ReaderView(book: target, initialReference: source) }
                else if loaded { excerpt }
                else { ProgressView() }
            }
            .background(ReadingStyle.paper)
            .toolbar { ToolbarItem(placement:.cancellationAction) { Button("关闭") { dismiss() } } }
            .task {
                let books = (try? db.fetch(NSFetchRequest<Book>(entityName:"Book"))) ?? []
                pageTarget = nil
                unresolved = false
                if let id = source.document, let found = books.first(where: { ShelfFiles.cachedID($0.id) == id }) {
                    let match = ShelfFiles.locate(source, local: found.id, pdf: found.isPDF)
                    if match?.spans.contains(where: { $0.range.length > 0 }) == true {
                        target = found
                    } else {
                        unresolved = true
                        // A zero-length PDF match verifies only the page. Keep the excerpt on this screen.
                        if let match, match.kind == .pdf, source.page == match.page + 1 {
                            pageTarget = found
                        }
                    }
                }
                loaded = true
            }
        }
    }

    private var excerpt: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(source.title ?? "引用原文").font(ReadingStyle.heading(23))
                    .accessibilityAddTraits(.isHeader)
                if source.kind == "library" {
                    Text(unresolved ? "未能定位原文，已显示当时的摘录。" : "本机没有对应版本，已显示当时的摘录。")
                        .font(.footnote).foregroundStyle(ReadingStyle.muted)
                }
                if let page = source.page {
                    if let pageTarget {
                        NavigationLink("打开第 \(page) 页") {
                            ReaderView(book: pageTarget, initialReference: source)
                        }
                    } else { Text("第 \(page) 页").font(.subheadline) }
                }
                if let section = source.sectionPath { Text(section).font(.subheadline).textSelection(.enabled) }
                Text(source.text ?? "这条来源没有保存摘录。")
                    .font(ReadingStyle.prose()).lineSpacing(6).textSelection(.enabled)
                if source.path != nil || source.version != nil {
                    Divider()
                    DisclosureGroup("来源详情") {
                        VStack(alignment: .leading, spacing: 8) {
                            if let path = source.path { Text(path + (source.locator.map { " · " + $0 } ?? "")) }
                            if let version = source.version { Text("版本 " + version).font(.caption.monospaced()) }
                        }.frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                    }.font(.footnote).foregroundStyle(ReadingStyle.muted)
                }
                if let link = source.url.flatMap(URL.init(string:)), ["https", "http"].contains(link.scheme?.lowercased()) {
                    Link(destination: link) { Label("打开原始来源", systemImage: "arrow.up.right").frame(minHeight: 44) }
                }
            }
            .frame(maxWidth: 680, alignment: .leading).padding(22)
        }.frame(maxWidth: .infinity).foregroundStyle(ReadingStyle.ink).tint(ReadingStyle.accent)
    }
}

struct CitationLinks: View {
    let numbers: [Int]
    let sources: [CloudReference]
    var fallback: String = "原文"
    let open: (Int) -> Void

    private func title(_ number: Int) -> String {
        let source = sources.first { $0.number == number }
        return "引用 [\(number)] · " + (source?.title ?? fallback) + (source?.page.map { " · 第 \($0) 页" } ?? "")
    }

    var body: some View {
        if numbers.count == 1, let number = numbers.first {
            Button { open(number) } label: {
                Label(title(number), systemImage: "arrow.up.left").lineLimit(2)
                    .multilineTextAlignment(.leading).frame(minHeight: 44)
            }.font(.footnote).buttonStyle(.borderless)
        } else if !numbers.isEmpty {
            Menu {
                ForEach(numbers, id: \.self) { number in
                    Button(title(number)) { open(number) }
                }
            } label: {
                Label("引用 · \(numbers.count)", systemImage: "text.quote")
                    .font(.footnote.weight(.semibold)).frame(minHeight: 44)
            }
        }
    }
}

struct AnswerView: View {
    @ObservedObject var item: Discussion
    let goBack: (Passage) -> Void
    @State private var reference: CloudReference?
    @State private var missing: String?
    private var references: [CloudReference] {
        (try? JSONDecoder().decode(SavedTurn.self, from:item.passageData))?.sources ?? []
    }
    private func open(_ number: Int) {
        if let source = references.first(where:{ $0.number == number }) {
            if source.document == ShelfFiles.cachedID(item.bookID), let id = source.document, !id.isEmpty,
               let passage = ShelfFiles.locate(source, local:item.bookID, pdf:FileManager.default.fileExists(atPath:Documents.original(item.bookID, pdf:true).path)),
               passage.spans.contains(where: { $0.range.length > 0 }) {
                goBack(passage)
            } else { reference = source }
        } else if number == 1, (try? JSONDecoder().decode(SavedTurn.self, from:item.passageData))?.sources == nil, let passage = item.passage { goBack(passage) }
        else { missing = "未找到对应的引用来源。" }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(item.question).textSelection(.enabled)
                .foregroundStyle(ReadingStyle.ink).lineSpacing(4).padding(13)
                .background(ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 14))
                .frame(maxWidth: .infinity, alignment: .trailing)
            if !item.answer.isEmpty {
                HStack(spacing: 7) {
                    Image("ShelfLogo").resizable().scaledToFit().frame(width: 23, height: 23)
                    Text("阅读助理").font(.subheadline.weight(.semibold)).foregroundStyle(ReadingStyle.accent)
                }
                ReplyMarkdown(source: item.answer, openCitation: open)
            }
            if references.isEmpty, (try? JSONDecoder().decode(SavedTurn.self, from:item.passageData))?.sources == nil, let passage = item.passage {
                CitationLinks(numbers: [1], sources: [], fallback: passage.label, open: open)
            } else {
                CitationLinks(numbers: references.compactMap(\.number), sources: references, open: open)
            }
        }.frame(maxWidth:.infinity, alignment:.leading)
        .sheet(item:$reference) { SourceDetails(source:$0) }
        .readingAlert($missing)
    }
}

struct ExcerptCard: View {
    let passage: Passage
    let goBack: (Passage) -> Void
    @State private var enlarged = false
    @State private var size = 21

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text(passage.label)
                    .font(.caption.weight(.semibold)).foregroundStyle(ReadingStyle.ochre)
                    .accessibilityValue("\(passage.quote.count) 字")
                Spacer(minLength: 2)
                Button { enlarged = true } label: {
                    ReadingStyle.icon("zoom-in", size: 18).frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("放大摘录")
                Button { goBack(passage) } label: {
                    HStack(spacing: 4) {
                        ReadingStyle.icon("return-to-passage", size: 16)
                        Text("原文").font(.subheadline)
                    }.frame(minWidth: 54, minHeight: 44)
                }.accessibilityLabel("回到原文，" + passage.label)
            }
            Text(passage.quote).font(ReadingStyle.heading(19, relativeTo: .body)).lineSpacing(5)
                .lineLimit(3).padding(.bottom, 14)
        }
        .padding(.horizontal, 14)
        .excerptPaper()
        .tint(ReadingStyle.accent)
        .sheet(isPresented: $enlarged) {
            NavigationStack {
                ScrollView {
                    Text(passage.quote).textSelection(.enabled)
                        .font(ReadingStyle.printFont(CGFloat(size))).lineSpacing(8)
                        .foregroundStyle(Color(uiColor: ReadingStyle.typeColor))
                        .frame(maxWidth: 680, alignment: .leading).padding(22)
                }
                .frame(maxWidth: .infinity)
                .safeAreaInset(edge: .bottom) {
                    Stepper("字号  \(size)", value: $size, in: 15...36)
                        .padding().background(ReadingStyle.surface)
                }
                .background(ReadingStyle.paper)
                .navigationTitle(passage.label + " · \(passage.quote.count) 字").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { enlarged = false } }
            }
        }
    }
}

struct DiscussionInput: View {
    let placeholder: String
    @Binding var question: String
    let editing: FocusState<Bool>.Binding
    let ready: Bool
    let send: () -> Void
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField(placeholder, text: $question, axis: .vertical)
                .lineLimit(1...(type.isAccessibilitySize ? 2 : 5)).focused(editing)
                .padding(.horizontal, 14).padding(.vertical, 12)
                .background(ReadingStyle.surface, in: RoundedRectangle(cornerRadius: 15))
                .overlay(RoundedRectangle(cornerRadius: 15).strokeBorder(ReadingStyle.rule))
            Button(action: send) {
                ReadingStyle.icon("send", size: 21).frame(width: 44, height: 44)
                    .background(ready ? ReadingStyle.accent : ReadingStyle.wash, in: Circle())
                    .foregroundStyle(ready ? ReadingStyle.onAccent : ReadingStyle.muted)
            }.disabled(!ready).accessibilityLabel("发送问题")
        }
    }
}

struct QuestionView: View {
    let book: Book
    let passage: Passage
    var prior: Discussion? = nil
    let goBack: (Passage) -> Void
    @Environment(\.managedObjectContext) private var db
    @Environment(\.scenePhase) private var phase
    @State private var question = ""
    @State private var onlySelection = false
    @State private var item: Discussion?
    @State private var work: Task<Void, Never>?
    @State private var phaseLabel = ""
    @State private var route = ""
    @State private var timing = ""
    @State private var showingTiming = false
    @State private var error: String?
    @FocusState private var editing: Bool

    var body: some View {
        Group {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    ExcerptCard(passage: passage, goBack: goBack)
                    Toggle("仅这几段", isOn: $onlySelection).disabled(work != nil)
                        .font(.footnote).accessibilityHint("仅带选中的摘录和本轮问题，不附上下文、历史或其他资料")
                    if let prior, !prior.isDeleted {
                        if !prior.completed { Text("回复未完成").font(.caption).foregroundStyle(.secondary) }
                        AnswerView(item: prior, goBack: goBack)
                    }
                    if let item { AnswerView(item: item, goBack: goBack) }
                    if !route.isEmpty {
                        DisclosureGroup(isExpanded: $showingTiming) {
                            Text(timing).frame(maxWidth: .infinity, alignment: .leading)
                        } label: {
                            Text(showingTiming ? "检索与耗时" : route).frame(minHeight: 44)
                        }.font(.caption).foregroundStyle(ReadingStyle.muted)
                    }
                    if let error { Text(error).foregroundStyle(.red) }
                }.padding(20)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(ReadingStyle.paper).foregroundStyle(ReadingStyle.ink)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let work {
                    HStack {
                        ProgressView(phaseLabel)
                        Spacer()
                        Button { work.cancel() } label: { Text("停止").frame(minWidth: 44, minHeight: 44) }
                    }.padding(.horizontal, 16).padding(.vertical, 8).background(ReadingStyle.surface)
                } else {
                    DiscussionInput(placeholder: "就这段原文提问…", question: $question,
                                    editing: $editing, ready: readyToSend) {
                        guard work == nil else { return }
                        editing = false
                        phaseLabel = "正在查阅资料…"
                        work = Task { await send() }
                    }.padding(.horizontal, 16).padding(.vertical, 10).background(ReadingStyle.paper)
                }
            }
            .tint(ReadingStyle.accent)
            .onDisappear { work?.cancel() }
            .onChange(of: phase) { _, phase in
                if phase != .active, db.hasChanges {
                    do { try db.save() } catch { self.error = error.localizedDescription }
                }
            }
        }
    }

    private var readyToSend: Bool {
        !question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    @MainActor private func send() async {
        defer { work = nil }
        error = nil
        route = ""
        timing = ""
        showingTiming = false
        do {
            let start = ProcessInfo.processInfo.systemUptime
            let config = try PersonalRAG.load()
            var routing = config
            if config.mode == .workspace {
                // A catalog refresh can make an independent book shared while this
                // composer is open. Never silently switch its model or send it twice.
                guard try SharedDiscussion.connected(to: book) == nil else {
                    throw ReadingError.message("本书已接入共用讨论，请重新打开选段。")
                }
                routing.mode = .local
            }
            let settings = try Credentials.load().validated()
            let key = UUID().uuidString.lowercased()
            let origin = OfflineRAG.LocalBook(id:book.id,title:book.title,pdf:book.isPDF)
            let books = try db.fetch(NSFetchRequest<Book>(entityName:"Book")).map { OfflineRAG.LocalBook(id:$0.id,title:$0.title,pdf:$0.isPDF) }
            let prompt = question.trimmingCharacters(in:.whitespacesAndNewlines)
            let retrieval = MobileRetrieval(settings: routing, modelURL: settings.baseURL)
            let outcome = try await retrieval.prepare(question: prompt, origin: origin, passage: passage, books: books,
                                                      selectionOnly: onlySelection)
            try Task.checkCancellation()
            guard !book.isDeleted, book.managedObjectContext != nil, try PersonalRAG.load() == config,
                  try Credentials.load().validated().baseURL == settings.baseURL else { throw PersonalRAGError.revoked }
            phaseLabel = "正在回答…"
            route = onlySelection ? "仅这几段" : outcome.route.rawValue
            if outcome.degraded { route += " · 部分能力不可用" }
            if outcome.localOnly { route += " · 仅存本机" }
            timing = outcome.label
            let context = outcome.context
            let encoded = try JSONEncoder().encode(SavedTurn(turn:key, session:key, fromMac:false,
                passage:passage, sources:context.sources, localOnly:outcome.localOnly))
            let record = Discussion(context: db)
            record.bookID = book.id
            record.created = .now
            record.passageData = encoded
            record.question = prompt
            record.answer = ""
            record.completed = false
            try db.save()
            question = ""
            item = record
            var saved = Date.distantPast
            let generation = ProcessInfo.processInfo.systemUptime
            try await ModelClient.stream(settings: settings, question: record.question, passage: passage, messages:context.messages) { piece in
                try Task.checkCancellation()
                record.answer += piece
                if Date().timeIntervalSince(saved) >= 0.5 {
                    try db.save()
                    saved = .now
                }
            }
            try Task.checkCancellation()
            let finish = ProcessInfo.processInfo.systemUptime
            timing += " · 生成 \(Int((finish - generation) * 1000)) ms · 共 \(Int((finish - start) * 1000)) ms"
            record.completed = true
            try db.save()
            if !outcome.localOnly { NotificationCenter.default.post(name: .pilotTurnSaved, object: nil) }
        } catch {
            self.error = Task.isCancelled ? "已停止。" : error.localizedDescription
            do { if db.hasChanges { try db.save() } }
            catch { self.error = "无法保存讨论：\(error.localizedDescription)" }
        }
    }
}

struct HistoryView: View {
    @FetchRequest private var items: FetchedResults<Discussion>
    @Environment(\.managedObjectContext) private var db
    @State private var removal: Discussion?
    @State private var error: String?
    let didRemove: (Passage?) -> Void
    let goBack: (Passage) -> Void

    init(book: Book, goBack: @escaping (Passage) -> Void,
         didRemove: @escaping (Passage?) -> Void) {
        self.didRemove = didRemove
        self.goBack = goBack
        _items = FetchRequest(sortDescriptors: [SortDescriptor(\Discussion.created, order: .reverse)],
                              predicate: NSPredicate(format: "bookID == %@", book.id as NSUUID))
    }

    var body: some View {
        Group {
            List(items) { item in
                LocalDiscussionRow(item: item, goBack: goBack, remove: { removal = item })
                    .listRowBackground(Color.clear)
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden).background(ReadingStyle.paper).tint(ReadingStyle.accent)
            .overlay { if items.isEmpty { ContentUnavailableView("暂无讨论", systemImage: "text.bubble") } }
            .confirmationDialog("从此设备删除这条讨论？", isPresented: Binding(
                get: { removal != nil }, set: { if !$0 { removal = nil } }
            ), titleVisibility: .visible, presenting: removal) { item in
                Button("删除讨论", role: .destructive) {
                    let passage = item.passage
                    do {
                        try ShelfFiles.removeDiscussion(item, in: db)
                        didRemove(passage)
                    } catch { self.error = error.localizedDescription }
                }
                Button("取消", role: .cancel) {}
            } message: { item in Text(item.question) }
            .readingAlert($error)
        }
    }
}

private struct LocalDiscussionRow: View {
    @ObservedObject var item: Discussion
    let goBack: (Passage) -> Void
    let remove: () -> Void
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { expanded.toggle() } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(item.created.formatted(date: .abbreviated, time: .shortened))
                        if !item.completed { Text("回复未完成") }
                        Spacer()
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    }.font(.caption.monospacedDigit()).foregroundStyle(ReadingStyle.muted)
                    if !expanded {
                        Text(item.question).lineLimit(2).multilineTextAlignment(.leading)
                            .foregroundStyle(ReadingStyle.ink)
                    }
                }.frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(expanded ? "收起回答" : "展开回答")
            if expanded {
                if let passage = item.passage, !passage.spans.isEmpty {
                    ExcerptCard(passage: passage, goBack: goBack)
                }
                AnswerView(item: item, goBack: goBack)
                Button(role: .destructive, action: remove) {
                    Label("删除讨论", systemImage: "trash").font(.footnote).frame(minHeight: 44)
                }
            }
        }.buttonStyle(.borderless).padding(.vertical, 6)
    }
}
