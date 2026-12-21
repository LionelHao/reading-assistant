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
                if let target { ReaderView(book:target, initialReference:source) }
                else if loaded {
                    ScrollView {
                        VStack(alignment:.leading, spacing:12) {
                            Text(source.title ?? "引用原文").font(.headline)
                            if source.kind == "library" {
                                Text(unresolved ? "未能定位这段原文，以下为当时的摘录。" :
                                     "本机没有对应版本，以下为当时的摘录。").foregroundStyle(.secondary)
                            }
                            if let page = source.page {
                                if let pageTarget {
                                    NavigationLink("打开第 \(page) 页") {
                                        ReaderView(book: pageTarget, initialReference: source)
                                    }
                                } else { Text("第 \(page) 页") }
                            }
                            if let section = source.sectionPath { Text(section) }
                            if let path = source.path { Text(path + (source.locator.map { " · " + $0 } ?? "")).font(.caption).textSelection(.enabled) }
                            if let version = source.version { Text("版本 " + version).font(.caption.monospaced()).textSelection(.enabled) }
                            Text(source.text ?? "这条来源没有保存摘录。").textSelection(.enabled)
                            if let link = source.url.flatMap(URL.init(string:)), ["https","http"].contains(link.scheme?.lowercased()) {
                                Link("打开原始来源", destination:link)
                            }
                        }.padding()
                    }
                } else { ProgressView() }
            }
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
                Text(Self.linkedAnswer(item.answer)).lineSpacing(5).foregroundStyle(ReadingStyle.ink)
                    .environment(\.openURL, OpenURLAction { url in
                        guard url.scheme == "reading-source", let number = Int(url.lastPathComponent) else { return .discarded }
                        open(number); return .handled
                    })
            }
            if references.isEmpty, (try? JSONDecoder().decode(SavedTurn.self, from:item.passageData))?.sources == nil, let passage = item.passage {
                Button { goBack(passage) } label: { Label("引用 [1] · " + passage.label, systemImage:"arrow.up.left") }
            } else {
                ForEach(references) { source in
                    if let number = source.number {
                        Button { open(number) } label: {
                            Label("引用 [\(number)] · " + (source.title ?? "原文") + (source.page.map { " · 第 \($0) 页" } ?? ""), systemImage:"arrow.up.left")
                        }
                    }
                }
            }
        }.frame(maxWidth:.infinity, alignment:.leading)
        .sheet(item:$reference) { SourceDetails(source:$0) }
        .readingAlert($missing)
    }

    static func linkedAnswer(_ answer: String) -> AttributedString {
        let raw = answer as NSString
        let matches = Self.citation.matches(in:answer,range:NSRange(location:0,length:raw.length))
        var result = AttributedString(), cursor = 0
        for match in matches {
            result.append(AttributedString(raw.substring(with:NSRange(location:cursor,length:match.range.location-cursor))))
            var token = AttributedString(raw.substring(with:match.range))
            token.link = URL(string:"reading-source://selection/" + raw.substring(with:match.range(at:1)).precomposedStringWithCompatibilityMapping)
            result.append(token); cursor = NSMaxRange(match.range)
        }
        result.append(AttributedString(raw.substring(from:cursor)))
        return result
    }
    private static let citation = try! NSRegularExpression(pattern:#"[\[［【]([1-9１-９][0-9０-９]*)[\]］】]"#)
}


struct ExcerptCard: View {
    let passage: Passage
    let goBack: (Passage) -> Void
    @State private var enlarged = false
    @State private var size = 21

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text("选段 · \(passage.quote.count) 字")
                    .font(.caption.weight(.semibold)).foregroundStyle(ReadingStyle.muted)
                Spacer(minLength: 2)
                Button { enlarged = true } label: {
                    ReadingStyle.icon("zoom-in", size: 18).frame(width: 44, height: 44)
                }.accessibilityLabel("放大摘录")
                Button { goBack(passage) } label: {
                    HStack(spacing: 4) {
                        ReadingStyle.icon("return-to-passage", size: 16)
                        Text("原文").font(.subheadline)
                    }.frame(minWidth: 54, minHeight: 44)
                }.accessibilityLabel("回到原文，" + passage.label)
            }
            Text(passage.quote).font(.system(.body, design: .serif)).lineSpacing(5)
                .lineLimit(5).padding(.bottom, 14)
        }
        .padding(.horizontal, 14)
        .background(Color.yellow.opacity(0.105), in: RoundedRectangle(cornerRadius: 10))
        .overlay(alignment: .leading) { Capsule().fill(.yellow.opacity(0.7)).frame(width: 3) }
        .tint(ReadingStyle.accent)
        .sheet(isPresented: $enlarged) {
            NavigationStack {
                ScrollView {
                    Text(passage.quote).textSelection(.enabled)
                        .font(.system(size: CGFloat(size), design: .serif)).lineSpacing(8)
                        .frame(maxWidth: 680, alignment: .leading).padding(22)
                }
                .frame(maxWidth: .infinity)
                .safeAreaInset(edge: .bottom) {
                    Stepper("字号  \(size)", value: $size, in: 15...36)
                        .padding().background(ReadingStyle.surface)
                }
                .background(ReadingStyle.paper)
                .navigationTitle(passage.label + " · 摘录").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { enlarged = false } }
            }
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
    @State private var item: Discussion?
    @State private var work: Task<Void, Never>?
    @State private var phaseLabel = ""
    @State private var timing = ""
    @State private var error: String?
    @FocusState private var editing: Bool

    var body: some View {
        Group {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    ExcerptCard(passage: passage, goBack: goBack)
                    if let prior, !prior.isDeleted {
                        if !prior.completed { Text("回复未完成").font(.caption).foregroundStyle(.secondary) }
                        AnswerView(item: prior, goBack: goBack)
                    }
                    if let item { AnswerView(item: item, goBack: goBack) }
                    if work != nil {
                        HStack {
                            ProgressView(phaseLabel)
                            Spacer()
                            Button("停止") { work?.cancel() }
                        }
                    }
                    if !timing.isEmpty { Text(timing).font(.caption).foregroundStyle(.secondary) }
                    if let error { Text(error).foregroundStyle(.red) }
                }.padding(20)
            }
            .background(ReadingStyle.paper).foregroundStyle(ReadingStyle.ink)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if work == nil {
                    HStack(alignment: .bottom, spacing: 10) {
                        TextField("就这段原文提问…", text: $question, axis: .vertical)
                            .lineLimit(1...5).focused($editing)
                            .padding(.horizontal, 14).padding(.vertical, 12)
                            .background(ReadingStyle.surface, in: RoundedRectangle(cornerRadius: 15))
                            .overlay(RoundedRectangle(cornerRadius: 15).strokeBorder(ReadingStyle.rule))
                        Button {
                            guard work == nil else { return }
                            editing = false
                            phaseLabel = "正在查阅资料…"
                            work = Task { await send() }
                        } label: {
                            ReadingStyle.icon("send", size: 21)
                                .frame(width: 44, height: 44)
                                .background(readyToSend ? ReadingStyle.accent : ReadingStyle.wash, in: Circle())
                                .foregroundStyle(readyToSend ? ReadingStyle.onAccent : ReadingStyle.muted)
                        }.disabled(!readyToSend).accessibilityLabel("发送问题")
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
        timing = ""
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
            let outcome = try await retrieval.prepare(question: prompt, origin: origin, passage: passage, books: books)
            try Task.checkCancellation()
            guard !book.isDeleted, book.managedObjectContext != nil, try PersonalRAG.load() == config,
                  try Credentials.load().validated().baseURL == settings.baseURL else { throw PersonalRAGError.revoked }
            phaseLabel = "正在回答…"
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
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(item.created.formatted(date: .abbreviated, time: .shortened))
                            .font(.caption.monospacedDigit()).foregroundStyle(ReadingStyle.muted)
                        Spacer()
                        Button("删除讨论", systemImage: "trash", role: .destructive) { removal = item }
                            .buttonStyle(.borderless)
                    }
                    if let passage = item.passage, !passage.spans.isEmpty {
                        Button { goBack(passage) } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Label("回到选段 · " + passage.label, systemImage: "arrow.up.left")
                                    .font(.caption.weight(.semibold))
                                Text(passage.quote).lineLimit(2).multilineTextAlignment(.leading)
                            }
                        }.buttonStyle(.borderless)
                    }
                    if !item.completed { Text("回复未完成").font(.caption).foregroundStyle(.secondary) }
                    AnswerView(item: item, goBack: goBack)
                }.padding(.vertical, 10).listRowBackground(ReadingStyle.surface)
            }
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
