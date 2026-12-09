import SwiftUI
import CoreData
import PDFKit

struct SourceDetails: View {
    let source: CloudReference
    @Environment(\.managedObjectContext) private var db
    @Environment(\.dismiss) private var dismiss
    @State private var target: Book?
    @State private var loaded = false
    var body: some View {
        NavigationStack {
            Group {
                if let target { ReaderView(book:target, initialReference:source) }
                else if loaded {
                    ScrollView {
                        VStack(alignment:.leading, spacing:12) {
                            Text(source.title ?? "引用原文").font(.headline)
                            if let path = source.path { Text(path + (source.locator.map { " · " + $0 } ?? "")).font(.caption).textSelection(.enabled) }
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
                if let id = source.document { target = books.first { ShelfFiles.cachedID($0.id) == id } }
                loaded = true
            }
        }
    }
}

struct AnswerView: View {
    @ObservedObject var item: Discussion
    let goBack: (Passage) -> Void
    @State private var reference: CloudReference?
    private var references: [CloudReference] {
        (try? JSONDecoder().decode(SavedTurn.self, from:item.passageData))?.sources ?? []
    }
    private func open(_ number: Int) {
        if let source = references.first(where:{ $0.number == number }) {
            if source.document == ShelfFiles.cachedID(item.bookID), let id = source.document, !id.isEmpty,
               let passage = ShelfFiles.locate(source, local:item.bookID, pdf:FileManager.default.fileExists(atPath:Documents.original(item.bookID, pdf:true).path)) {
                goBack(passage)
            } else { reference = source }
        } else if number == 1, (try? JSONDecoder().decode(SavedTurn.self, from:item.passageData))?.sources == nil, let passage = item.passage { goBack(passage) }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(item.question).font(.system(.title3, design: .serif, weight: .semibold))
                .foregroundStyle(ReadingStyle.ink)
            if !item.answer.isEmpty {
                Text(linkedAnswer).lineSpacing(5).foregroundStyle(ReadingStyle.ink)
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
    }

    private var linkedAnswer: AttributedString {
        let raw = item.answer as NSString
        let matches = Self.citation.matches(in:item.answer,range:NSRange(location:0,length:raw.length))
        var result = AttributedString(), cursor = 0
        for match in matches {
            result.append(AttributedString(raw.substring(with:NSRange(location:cursor,length:match.range.location-cursor))))
            var token = AttributedString(raw.substring(with:match.range))
            token.link = URL(string:"reading-source://selection/" + raw.substring(with:match.range(at:1)))
            result.append(token); cursor = NSMaxRange(match.range)
        }
        result.append(AttributedString(raw.substring(from:cursor)))
        return result
    }
    private static let citation = try! NSRegularExpression(pattern:#"\[([1-9][0-9]*)\]"#)
}


struct QuestionView: View {
    let book: Book
    let passage: Passage
    let goBack: (Passage) -> Void
    @Environment(\.managedObjectContext) private var db
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var question = ""
    @State private var item: Discussion?
    @State private var work: Task<Void, Never>?
    @State private var error: String?
    @FocusState private var editing: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 10) {
                        Label(passage.label + " · 原文", systemImage: "quote.opening")
                            .font(.caption.weight(.semibold)).foregroundStyle(ReadingStyle.accent)
                        Text(passage.quote).font(.system(.body, design: .serif)).lineSpacing(4).lineLimit(6)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).padding(16)
                    .background(ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 12))
                    if let item { AnswerView(item: item, goBack: goBack) }
                    if work != nil { ProgressView("正在回答…") }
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
                            editing = false
                            work = Task { await send() }
                        } label: {
                            Image(systemName: "arrow.up").font(.headline)
                                .frame(width: 44, height: 44)
                                .background(readyToSend ? ReadingStyle.accent : ReadingStyle.wash, in: Circle())
                                .foregroundStyle(readyToSend ? ReadingStyle.onAccent : ReadingStyle.muted)
                        }.disabled(!readyToSend).accessibilityLabel("发送问题")
                    }.padding(.horizontal, 16).padding(.vertical, 10).background(ReadingStyle.paper)
                }
            }
            .tint(ReadingStyle.accent)
            .navigationTitle("选段提问").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成") { dismiss() } }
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
        do {
            let settings = try Credentials.load().validated()
            let key = UUID().uuidString.lowercased()
            let origin = OfflineRAG.LocalBook(id:book.id,title:book.title,pdf:book.isPDF)
            let books = try db.fetch(NSFetchRequest<Book>(entityName:"Book")).map { OfflineRAG.LocalBook(id:$0.id,title:$0.title,pdf:$0.isPDF) }
            let prompt = question.trimmingCharacters(in:.whitespacesAndNewlines)
            let selection = passage
            let context = try await Task.detached {
                try OfflineRAG.prepare(question:prompt, origin:origin, passage:selection, books:books)
            }.value
            try Task.checkCancellation()
            let encoded = try JSONEncoder().encode(SavedTurn(turn:key, session:key, fromMac:false, passage:passage, sources:context.sources))
            let record = Discussion(context: db)
            record.bookID = book.id
            record.created = .now
            record.passageData = encoded
            record.question = question.trimmingCharacters(in: .whitespacesAndNewlines)
            record.answer = ""
            record.completed = false
            try db.save()
            item = record
            var saved = Date.distantPast
            try await ModelClient.stream(settings: settings, question: record.question, passage: passage, messages:context.messages) { piece in
                record.answer += piece
                if Date().timeIntervalSince(saved) >= 0.5 {
                    try db.save()
                    saved = .now
                }
            }
            record.completed = true
            try db.save()
            NotificationCenter.default.post(name: .pilotTurnSaved, object: nil)
        } catch {
            self.error = error.localizedDescription
            do { if db.hasChanges { try db.save() } }
            catch { self.error = "无法保存讨论：\(error.localizedDescription)" }
        }
    }
}

struct HistoryView: View {
    @FetchRequest private var items: FetchedResults<Discussion>
    @Environment(\.dismiss) private var dismiss
    @Environment(\.managedObjectContext) private var db
    @State private var removal: Discussion?
    @State private var error: String?
    let focused: Bool
    let didRemove: (Passage?) -> Void
    let goBack: (Passage) -> Void

    init(book: Book, discussion: Discussion? = nil, goBack: @escaping (Passage) -> Void,
         didRemove: @escaping (Passage?) -> Void) {
        self.focused = discussion != nil
        self.didRemove = didRemove
        self.goBack = goBack
        _items = FetchRequest(sortDescriptors: [SortDescriptor(\Discussion.created, order: .reverse)],
                              predicate: discussion.map { NSPredicate(format: "SELF == %@", $0) }
                                  ?? NSPredicate(format: "bookID == %@", book.id as NSUUID))
    }

    var body: some View {
        NavigationStack {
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
            .navigationTitle("本书讨论").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("关闭") { dismiss() } }
            .confirmationDialog("从这台 iPhone 删除这条讨论？", isPresented: Binding(
                get: { removal != nil }, set: { if !$0 { removal = nil } }
            ), titleVisibility: .visible, presenting: removal) { item in
                Button("删除讨论", role: .destructive) {
                    let passage = item.passage
                    do {
                        try ShelfFiles.removeDiscussion(item, in: db)
                        didRemove(passage)
                        if focused { dismiss() }
                    } catch { self.error = error.localizedDescription }
                }
                Button("取消", role: .cancel) {}
            } message: { item in Text(item.question) }
            .readingAlert($error)
        }
    }
}
