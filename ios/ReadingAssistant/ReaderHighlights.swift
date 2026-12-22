import SwiftUI
import PDFKit
import CryptoKit

/// The original version and UTF-16 range belong to the excerpt. A display page,
/// a local Core Data identifier and a discussion ID are not stable source IDs.
struct ReaderHighlight: Identifiable, Codable, Equatable {
    struct Part: Codable, Equatable {
        var page: Int?
        let start, end: Int
        let text: String
        var valid: Bool {
            start >= 0 && end > start && end - start == text.utf16.count && (page ?? 1) > 0
        }

        // Keep original page offsets even when a caption in the middle is removed.
        func removing(_ selection: NSRange) -> [Part]? {
            guard valid, selection.location >= 0, selection.length > 0,
                  selection.location <= end - start, selection.length <= end - start - selection.location,
                  // Foundation accepts offsets between surrogate halves.
                  let range = Range(selection, in: text),
                  range.lowerBound.samePosition(in: text) != nil,
                  range.upperBound.samePosition(in: text) != nil else { return nil }
            let head = Part(page: page, start: start, end: start + selection.location,
                            text: String(text[..<range.lowerBound]))
            let tail = Part(page: page, start: start + NSMaxRange(selection), end: end,
                            text: String(text[range.upperBound...]))
            return [head, tail].filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        }

        func locate(flow: FlowText, pdf: PDFDocument?) -> Passage? {
            guard valid else { return nil }
            guard let page else {
                guard pdf == nil else { return nil }
                return flow.selection(start: start, quote: text, before: nil, after: nil)
            }
            guard let pdf, page <= pdf.pageCount,
                  let leaf = pdf.page(at: page - 1), let raw = leaf.string else { return nil }
            let range = NSRange(location: start, length: end - start)
            let span = Passage.Span(page: page - 1, range: range)
            guard span.fits(min(leaf.numberOfCharacters, raw.utf16.count)),
                  let slice = Range(range, in: raw), raw[slice].utf16.elementsEqual(text.utf16) else {
                // Other PDF extractors can omit line breaks. Require a unique, exact quote on the same page.
                let string = raw as NSString
                let candidate = string.range(of: text, options: .literal)
                guard candidate.location != NSNotFound,
                      candidate == string.range(of: text, options: [.literal, .backwards]),
                      NSMaxRange(candidate) <= leaf.numberOfCharacters else { return nil }
                return Passage(kind: .pdf, spans: [.init(page: page - 1, range: candidate)], quote: text)
            }
            return Passage(kind: .pdf, spans: [span], quote: text)
        }
    }

    let id: String
    var kind = "book"
    let sourceId, title: String
    var parts: [Part]
    var color: String
    var thought, author, turnId, createdAt, version: String?
    var unavailable, thoughtOnly, retired: Bool?

    var text: String { parts.map(\.text).joined(separator: "\n") }
    var active: Bool { unavailable != true && retired != true && thoughtOnly != true && !parts.isEmpty && parts.allSatisfy(\.valid) }

    static func capture(_ selection: Passage, flow: FlowText, pdf: PDFDocument?) throws -> [Part] {
        let invalid = ReadingError.message("无法核对原文位置，请重新选择。")
        guard !selection.quote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw invalid }
        if selection.kind == .text || selection.kind == .web {
            guard let start = flow.offset(for: selection),
                  flow.selection(start: start, quote: selection.quote, before: nil, after: nil)?.spans == selection.spans
            else { throw invalid }
            return [Part(start: start, end: start + selection.quote.utf16.count, text: selection.quote)]
        }
        if selection.kind == .recognized, let first = selection.spans.first,
           first.fits(Int.max), first.range.length == selection.quote.utf16.count {
            return [Part(page: first.page + 1, start: first.range.location, end: NSMaxRange(first.range), text: selection.quote)]
        }
        guard let pdf, !selection.spans.isEmpty else { throw invalid }
        let pages = Set(selection.spans.map(\.page)).sorted()
        let parts: [Part] = try pages.enumerated().map { index, page in
            guard page >= 0, page < pdf.pageCount, page == pages[0] + index, let leaf = pdf.page(at: page),
                  let raw = leaf.string else { throw invalid }
            let ranges = selection.spans.filter { $0.page == page }
            guard let first = ranges.first, let last = ranges.last,
                  ranges.allSatisfy({ $0.fits(min(raw.utf16.count, leaf.numberOfCharacters)) }) else { throw invalid }
            let start = first.range.location, end = NSMaxRange(last.range)
            guard end > start, let range = Range(NSRange(location: start, length: end - start), in: raw),
                  range.lowerBound.samePosition(in: raw) != nil, range.upperBound.samePosition(in: raw) != nil,
                  !raw[range].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw invalid }
            return Part(page: page + 1, start: start, end: end, text: String(raw[range]))
        }
        guard parts.map(\.text).joined().filter({ !$0.isWhitespace }) == selection.quote.filter({ !$0.isWhitespace })
        else { throw invalid }
        return parts
    }
}

struct HighlightColor: Identifiable, Codable, Equatable {
    let id, hex, name: String
    static let initial = [
        Self(id: "red", hex: "#F29787", name: "红色"),
        Self(id: "yellow", hex: "#F5C852", name: "黄色"),
        Self(id: "green", hex: "#76BF9E", name: "绿色")
    ]
    static func ui(_ hex: String?) -> UIColor {
        guard let hex, hex.count == 7, hex.first == "#", let raw = UInt32(hex.dropFirst(), radix: 16)
        else { return ReadingStyle.discussionHighlight }
        return UIColor(red: CGFloat(raw >> 16) / 255, green: CGFloat((raw >> 8) & 255) / 255,
                       blue: CGFloat(raw & 255) / 255, alpha: 1)
    }
    static func ink(_ hex: String?) -> UIColor {
        guard hex != nil else { return ReadingStyle.discussionHighlight }
        return ui(hex).withAlphaComponent(0.39)
    }
}

/// Only local highlights and outstanding edits live here. Never pass these files
/// through the iCloud shelf exchange or the legacy discussion queue.
struct HighlightArchive: Codable {
    var marks: [ReaderHighlight] = []
    var colors = HighlightColor.initial

    mutating func upsert(_ item: ReaderHighlight) {
        marks.removeAll { $0.id == item.id }
        marks.insert(item, at: 0)
    }

    mutating func remove(_ ids: Set<String>, keepThought: Bool) {
        let retained = marks.compactMap { item -> ReaderHighlight? in
            guard ids.contains(item.id) else { return item }
            guard keepThought, let text = item.thought, !text.isEmpty else { return nil }
            var result = item
            result.parts = []
            result.thoughtOnly = true
            return result
        }
        marks = retained
    }

    static func file(_ scope: String, folder: URL? = nil) throws -> URL {
        let dir = folder ?? URL.applicationSupportDirectory.appending(path: "ReadingHighlights")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var url = dir
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try url.setResourceValues(attributes)
        return dir.appending(path: scope + ".json")
    }

    static func load(_ scope: String = "local", folder: URL? = nil) throws -> Self {
        let file = try file(scope, folder: folder)
        guard FileManager.default.fileExists(atPath: file.path) else { return Self() }
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: file))
    }

    func save(_ scope: String = "local", folder: URL? = nil) throws {
        try JSONEncoder().encode(self).write(to: Self.file(scope, folder: folder),
            options: [.atomic, .completeFileProtection])
    }

    static func account(_ settings: PersonalRAG) throws -> String {
        guard settings.mode == .workspace else { throw PersonalRAGError.revoked }
        let config = try settings.validated()
        return SHA256.hash(data: Data((config.address + "\0" + config.token).utf8))
            .map { String(format: "%02x", $0) }.joined()
    }

    // A disconnected draft is never a queued model request. Only an explicit
    // successful save by that same workspace can acknowledge a local copy.
    static func offline(_ method: String, arguments: [Any], config: PersonalRAG, folder: URL? = nil) throws -> Any {
        let file = try file("drafts-" + account(config), folder: folder)
        var drafts: [[String: Any]] = []
        if FileManager.default.fileExists(atPath: file.path) {
            guard let data = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [[String: Any]]
            else { throw PersonalRAGError.invalid }
            drafts = data
        }
        if arguments.isEmpty && method == "highlight-offline" { return drafts }
        guard arguments.count == 1 else { throw PersonalRAGError.invalid }
        if method == "highlight-synced", let id = arguments[0] as? String {
            drafts.removeAll { $0["id"] as? String == id }
        } else if method == "highlight-offline", let draft = arguments[0] as? [String: Any],
                  let id = draft["id"] as? String, !id.isEmpty, id.utf8.count <= 160,
                  JSONSerialization.isValidJSONObject(draft) {
            drafts.removeAll { $0["id"] as? String == id }
            drafts.append(draft)
        } else { throw PersonalRAGError.invalid }
        let data = try JSONSerialization.data(withJSONObject: drafts)
        guard data.count <= 8 * 1024 * 1024 else { throw ReadingError.message("离线草稿过大，未保存。") }
        try data.write(to: file, options: [.atomic, .completeFileProtection])
        return true
    }
}

/// The reader retains only a short title and lookup keys. The workspace owns
/// editable text, cuts, ordering, and conflict resolution across devices.
struct HighlightDock {
    let id, title: String
    let count: Int
    let thread: String?

    init?(_ args: [Any]) {
        guard (3...4).contains(args.count), let id = args[0] as? String, !id.isEmpty, id.utf8.count <= 160,
              let title = args[1] as? String, !title.isEmpty, let count = args[2] as? Int,
              (0...100_000).contains(count) else { return nil }
        let thread = args.count > 3 ? args[3] as? String : nil
        guard thread?.utf8.count ?? 0 <= 160 else { return nil }
        self.id = id
        self.title = String(title.prefix(120))
        self.count = count
        self.thread = thread
    }
}

final class HighlightDismissal {
    // A native drag or close button goes through the same draft flush as the
    // web toolbar, and the host is released only when the page acknowledges it.
    var request: (() -> Void)?
    var dock: HighlightDock?
}

struct HighlightLaunch: Identifiable {
    let dismissal = HighlightDismissal()
    let id = UUID()
    var source = ""
    var mode = "list"
    var marks: [String] = []
    var reveal: ReaderHighlight?
    var dock: HighlightDock?
    static let colorKey = "reader.highlights.recent.v1"
    @MainActor var parameters: [String: Any] {
        var result: [String: Any] = ["kind": "book", "id": source, "markIds": marks, "mode": mode,
         "lastColor": UserDefaults.standard.string(forKey: Self.colorKey) ?? "yellow",
         "device": UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"]
        if let dock {
            result["resumeId"] = dock.id
            if let thread = dock.thread { result["resumeThreadId"] = thread }
        }
        if let reveal, let bytes = try? JSONEncoder().encode(reveal),
           let encoded = try? JSONSerialization.jsonObject(with: bytes) { result["reveal"] = encoded }
        return result
    }
}

/// Book projections are transient. Workspace material disappears when its
/// account changes. A local import is never uploaded just because its digest is known.
@MainActor final class ReaderHighlights: ObservableObject {
    @Published private(set) var items: [ReaderHighlight] = []
    @Published private(set) var palette = HighlightColor.initial
    @Published private(set) var pending = Set<String>()
    @Published private(set) var source = ""
    @Published private(set) var message: String?
    @Published var notice: ReaderHighlight?
    private(set) var client: SharedDiscussion?
    private var account: String?
    private var syncing = false
    private var generation = 0
    private var removedWhileSaving = Set<String>()
    private var local = HighlightArchive()
    var localItems: [ReaderHighlight] {
        local.marks.filter { ($0.active || $0.thoughtOnly == true) && $0.unavailable != true }
    }
    private var shared = HighlightArchive()
    private var outbox = HighlightArchive()
    private var outboxName: String { "pending-" + (account ?? "local") }

    var recent: String {
        let id = UserDefaults.standard.string(forKey: HighlightLaunch.colorKey)
        let choices = client == nil ? local.colors : shared.colors
        return choices.first { $0.id == id }?.id ?? "yellow"
    }
    var localPalette: [HighlightColor] { local.colors }
    func color(_ item: ReaderHighlight) -> String? {
        palette.first { $0.id == item.color }?.hex
    }
    func isShared(_ item: ReaderHighlight) -> Bool {
        client != nil && !pending.contains(item.id) && shared.marks.contains { $0.id == item.id }
    }

    private func refresh() {
        var ids = Set<String>()
        pending = Set(outbox.marks.map(\.id))
        items = (outbox.marks + shared.marks + local.marks).filter {
            $0.active && ids.insert($0.id).inserted
        }
        palette = shared.colors + local.colors.filter { color in !shared.colors.contains { $0.id == color.id } }
    }

    func open(_ book: Book) async {
        do {
            let target = ShelfFiles.Local(id: book.id, pdf: book.isPDF)
            let key = try await Task.detached { try ShelfFiles.contentID(target) }.value
            guard !Task.isCancelled, !book.isDeleted, book.managedObjectContext != nil else { return }
            source = key
            local = try HighlightArchive.load()
            let connection = try SharedDiscussion.connected(to: book)
            let identity = try connection.map { _ in try HighlightArchive.account(PersonalRAG.load()) }
            if account != identity { shared = HighlightArchive(); outbox = HighlightArchive(); notice = nil }
            client = connection
            account = identity
            if identity != nil { outbox = try HighlightArchive.load(outboxName) }
            refresh()
            await sync()
        } catch {
            shared = HighlightArchive()
            outbox = HighlightArchive()
            client = nil
            source = ""
            refresh()
            message = error.localizedDescription
        }
    }

    private func validConnection(_ client: SharedDiscussion) throws {
        guard try client.current(), try HighlightArchive.account(PersonalRAG.load()) == account
        else { throw PersonalRAGError.revoked }
    }

    private func exchange(_ client: SharedDiscussion, command: [String: Any]? = nil) async throws -> HighlightArchive {
        try validConnection(client)
        let response = try await client.call(command == nil ? "highlights:read" : "highlights:change", command.map { [$0] } ?? [])
        try validConnection(client)
        return try JSONDecoder().decode(HighlightArchive.self, from: response)
    }

    func sync() async {
        guard let client, !syncing else { return }
        syncing = true
        defer { syncing = false }
        do {
            if outbox.marks.isEmpty {
                let revision = generation
                let snapshot = try await exchange(client)
                if revision == generation { shared = snapshot }
            }
            while let item = outbox.marks.last(where: { $0.sourceId == source && $0.kind == "book" }) {
                let mark = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item))
                shared = try await exchange(client, command: ["type": "mark", "mark": mark])
                if removedWhileSaving.remove(item.id) != nil,
                   shared.marks.contains(where: { $0.id == item.id }) {
                    shared = try await exchange(client, command: ["type": "remove", "ids": [item.id], "keepThought": true])
                }
                try updatePending { $0.marks.removeAll { $0.id == item.id } }
            }
            message = nil
            refresh()
        } catch {
            if (try? validConnection(client)) == nil { shared = HighlightArchive() }
            refresh()
            message = pending.isEmpty ? "个人工作区暂时不可用，点此重试" : "划线已存本机，点此重试同步"
        }
    }

    private func updatePending(_ edit: (inout HighlightArchive) -> Void) throws {
        var copy = try HighlightArchive.load(outboxName)
        edit(&copy)
        try copy.save(outboxName)
        outbox = copy
        refresh()
    }

    private func updateLocal(_ edit: (inout HighlightArchive) -> Void) throws {
        var copy = try HighlightArchive.load()
        edit(&copy)
        try copy.save()
        local = copy
        refresh()
    }

    func add(_ selection: Passage, title: String, flow: FlowText, pdf: PDFDocument?) throws {
        guard !source.isEmpty else { throw ReadingError.message("书籍尚未就绪，请重新选择。") }
        let parts = try ReaderHighlight.capture(selection, flow: flow, pdf: pdf)
        let kind = selection.kind == .recognized ? "ocr" : "book"
        guard !items.contains(where: { $0.kind == kind && $0.sourceId == source && $0.parts == parts }) else { return }
        let ink = kind == "ocr" && !local.colors.contains(where: { $0.id == recent }) ? "yellow" : recent
        let item = ReaderHighlight(id: UUID().uuidString.lowercased(), kind: kind, sourceId: source,
                                   title: title, parts: parts, color: ink)
        if let client, kind == "book" {
            try validConnection(client)
            try updatePending { $0.upsert(item) }
            Task { await sync() }
        } else {
            try updateLocal { $0.upsert(item) }
        }
        let old = notice?.id
        notice = item
        if old != item.id {
            Task {
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
                if notice?.id == item.id { notice = nil }
            }
        }
    }

    func recordSpeech(_ item: ReaderHighlight) async throws {
        guard let client, item.kind == "mine" || item.kind == "reply" else { throw PersonalRAGError.revoked }
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item))
        shared = try await exchange(client, command: ["type": "mark", "mark": encoded])
        refresh()
    }

    func removeShared(_ values: [ReaderHighlight]) async throws {
        guard !values.isEmpty else { return }
        guard let client, values.allSatisfy(isShared) else { throw PersonalRAGError.revoked }
        shared = try await exchange(client, command: ["type": "remove", "ids": values.map(\.id), "keepThought": true])
        refresh()
    }

    func remove(_ item: ReaderHighlight, keepThought: Bool = true) async throws {
        generation += 1
        if isShared(item), let client {
            shared = try await exchange(client, command: ["type": "remove", "ids": [item.id], "keepThought": keepThought])
        } else if pending.contains(item.id) {
            if syncing { removedWhileSaving.insert(item.id) }
            try updatePending { $0.remove([item.id], keepThought: false) }
        } else {
            try updateLocal { $0.remove([item.id], keepThought: keepThought) }
        }
        if notice?.id == item.id { notice = nil }
        refresh()
    }

    func localList() throws {
        local = try HighlightArchive.load()
        refresh()
    }

    func editLocal(_ item: ReaderHighlight, newColor: HighlightColor? = nil) throws {
        guard !pending.contains(item.id), !isShared(item) else { throw PersonalRAGError.unavailable }
        try updateLocal { copy in
            if let newColor { copy.colors.append(newColor) }
            copy.upsert(item)
        }
        UserDefaults.standard.set(item.color, forKey: HighlightLaunch.colorKey)
    }
}

struct LocalHighlightList: View {
    @ObservedObject var store: ReaderHighlights
    let select: (ReaderHighlight) -> Void
    var close: () -> Void
    @State private var query = ""
    @State private var color = ""
    @State private var folded = Set<String>()
    @State private var thoughts = false
    @State private var editing: ReaderHighlight?
    @State private var failure: String?

    private var grouped: [(String, [ReaderHighlight])] {
        var order = [String]()
        var groups = [String: [ReaderHighlight]]()
        for item in store.localItems where item.kind == "book" || item.kind == "ocr" {
            guard thoughts == (item.thoughtOnly == true) else { continue }
            let name = store.palette.first { $0.id == item.color }?.name ?? ""
            guard color.isEmpty || item.color == color,
                  query.isEmpty || [item.title, item.text, item.thought ?? "", name]
                    .contains(where: { $0.localizedCaseInsensitiveContains(query) }) else { continue }
            if groups[item.sourceId] == nil {
                if store.source == item.sourceId { order.insert(item.sourceId, at: 0) }
                else { order.append(item.sourceId) }
            }
            groups[item.sourceId, default: []].append(item)
        }
        return order.map { key in
            (key, (groups[key] ?? []).sorted {
                ($0.parts.first?.page ?? 0, $0.parts.first?.start ?? 0) < ($1.parts.first?.page ?? 0, $1.parts.first?.start ?? 0)
            })
        }
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                TextField("搜索书名、摘录、想法或颜色", text: $query)
                    .padding(12).background(ReadingStyle.rail, in: RoundedRectangle(cornerRadius: 12))
                    .padding(.horizontal)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        Button("全部") { color = "" }.frame(minHeight: 44)
                            .fontWeight(color.isEmpty ? .bold : .regular)
                        if thoughts || store.localItems.contains(where: { $0.thoughtOnly == true }) {
                            Button(thoughts ? "查看划线" : "保留的想法") { thoughts.toggle() }
                                .frame(minHeight: 44).fontWeight(thoughts ? .bold : .regular)
                        }
                        ForEach(store.localPalette) { ink in
                            Button { color = color == ink.id ? "" : ink.id } label: {
                                HStack(spacing: 5) {
                                    Circle().fill(Color(uiColor: HighlightColor.ui(ink.hex))).frame(width: 15, height: 15)
                                    Text(ink.name)
                                    if color == ink.id { Image(systemName: "checkmark") }
                                }.frame(minHeight: 44).padding(.horizontal, 8)
                            }
                        }
                    }.padding(.horizontal)
                }.font(.subheadline)
                let results = grouped
                List {
                    ForEach(results, id: \.0) { source, rows in
                        Section {
                            Button {
                                if !folded.insert(source).inserted { folded.remove(source) }
                            } label: {
                                HStack {
                                    Text(rows.first?.title ?? "").font(ReadingStyle.heading(19))
                                    Spacer()
                                    Text("\(rows.count)").monospacedDigit()
                                    Image(systemName: folded.contains(source) ? "chevron.right" : "chevron.down")
                                }.frame(minHeight: 44)
                            }
                            if !folded.contains(source) {
                                ForEach(rows) { item in
                                    HStack(spacing: 12) {
                                        RoundedRectangle(cornerRadius: 2)
                                            .fill(Color(uiColor: HighlightColor.ui(store.color(item)))).frame(width: 4)
                                        Button { if !thoughts { select(item) } } label: {
                                            VStack(alignment: .leading, spacing: 4) {
                                                if !thoughts { Text(item.text).lineLimit(4).font(ReadingStyle.prose()) }
                                                if let thought = item.thought { Text(thought).font(thoughts ? ReadingStyle.prose() : .footnote) }
                                                if store.pending.contains(item.id) {
                                                    Text("已存本机 · 待接力").font(.caption)
                                                }
                                            }.multilineTextAlignment(.leading).foregroundStyle(ReadingStyle.ink)
                                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                        }
                                        if !thoughts {
                                            Button { editing = item } label: {
                                                Image(systemName: "ellipsis").frame(width: 44, height: 44)
                                            }.accessibilityLabel("管理划线")
                                        }
                                    }.buttonStyle(.borderless)
                                }
                            }
                        }.listRowBackground(ReadingStyle.surface)
                    }
                }
                .listStyle(.plain).scrollContentBackground(.hidden)
                .overlay { if results.isEmpty { ContentUnavailableView("没有匹配的划线", systemImage: "highlighter") } }
            }
            .background(ReadingStyle.paper).navigationTitle("我的划线").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成", action: close) }
            .sheet(item: $editing) { item in
                LocalHighlightTools(store: store, item: item, close: { editing = nil },
                                    discuss: { editing = nil; select($0) })
            }
            .readingAlert($failure)
        }
    }
}

private struct LocalCutSelection: UIViewRepresentable {
    let text: String
    let select: (NSRange) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(select: select) }
    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.text = text
        view.delegate = context.coordinator
        return view
    }
    func updateUIView(_ view: UITextView, context: Context) {}
    final class Coordinator: NSObject, UITextViewDelegate {
        let select: (NSRange) -> Void
        init(select: @escaping (NSRange) -> Void) { self.select = select }
        func textViewDidChangeSelection(_ view: UITextView) { select(view.selectedRange) }
    }
}

struct LocalHighlightTools: View {
    @ObservedObject var store: ReaderHighlights
    @State var item: ReaderHighlight
    let close: () -> Void
    let discuss: (ReaderHighlight) -> Void
    @State private var adding = false
    @State private var name = ""
    @State private var custom = Color.green
    @State private var failure: String?
    @State private var deleting = false
    @State private var adjusting = false
    @State private var thinking = false
    @State private var editingPart: Int?
    @State private var selection = NSRange(location: 0, length: 0)

    private func save(_ color: HighlightColor? = nil) {
        do { try store.editLocal(item, newColor: color); close() }
        catch { failure = error.localizedDescription }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(item.text).font(ReadingStyle.prose()).lineLimit(4)
                    if store.pending.contains(item.id) {
                        Text("已存本机，连接个人工作区后可继续讨论。")
                        Button("重试接力") { Task { await store.sync(); close() } }
                    } else {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 2) {
                                ForEach(store.localPalette) { ink in
                                    Button { item.color = ink.id; save() } label: {
                                        Circle().fill(Color(uiColor: HighlightColor.ui(ink.hex))).frame(width: 27, height: 27)
                                            .overlay {
                                                if item.color == ink.id { Image(systemName: "checkmark").foregroundStyle(ReadingStyle.ink) }
                                            }.frame(width: 44, height: 44)
                                    }.accessibilityLabel(ink.name)
                                }
                                Button { adding.toggle() } label: {
                                    Image(systemName: "plus").frame(width: 44, height: 44)
                                }.accessibilityLabel("添加颜色")
                                Button("讨论") { discuss(item) }.buttonStyle(ReadingAction())
                                Menu {
                                    Button("想法") { thinking.toggle() }
                                    Button("调整") { adjusting.toggle() }
                                    Button("取消划线", role: .destructive) { deleting = true }
                                } label: { Image(systemName: "ellipsis").frame(width: 44, height: 44) }
                            }
                        }
                    }
                    if adding {
                        ColorPicker("自定义颜色", selection: $custom, supportsOpacity: false)
                        TextField("给颜色命名", text: $name).textFieldStyle(.roundedBorder)
                        Button("保存并使用") {
                            let resolved = custom.resolve(in: EnvironmentValues())
                            let rgb = [resolved.red, resolved.green, resolved.blue].map {
                                String(format: "%02X", Int(min(255, max(0, ($0 * 255).rounded()))))
                            }.joined()
                            let ink = HighlightColor(id: UUID().uuidString.lowercased(), hex: "#" + rgb, name: name)
                            item.color = ink.id
                            save(ink)
                        }.disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if thinking {
                        TextField("记下想法", text: Binding(get: { item.thought ?? "" }, set: { item.thought = $0 }),
                                  axis: .vertical).textFieldStyle(.roundedBorder)
                        Button("保存想法") { save() }
                    }
                    if adjusting {
                        Text("选中页码、图注或其他不需要的文字，再点移除。原文不变。").font(.footnote)
                        ForEach(item.parts.indices, id: \.self) { index in
                            let part = item.parts[index]
                            if let page = part.page { Text("第 \(page) 页").font(.footnote) }
                            if editingPart == index {
                                LocalCutSelection(text: part.text) { selection = $0 }
                                    .frame(height: 176)
                                let kept = part.removing(selection)
                                Button("移除选中文字") {
                                    guard let kept, item.parts.count > 1 || !kept.isEmpty else { return }
                                    item.parts.replaceSubrange(index...index, with: kept)
                                    editingPart = nil
                                }.disabled(kept == nil || (kept?.isEmpty == true && item.parts.count == 1))
                            } else {
                                Text(part.text)
                            }
                            HStack {
                                Button(editingPart == index ? "取消选择" : "选择文字") {
                                    selection = NSRange(location: 0, length: 0)
                                    editingPart = editingPart == index ? nil : index
                                }
                                Spacer()
                                Button("移除整段") {
                                    editingPart = nil
                                    item.parts.remove(at: index)
                                }.disabled(item.parts.count < 2)
                            }
                            Divider()
                        }
                        Button("保存划线") { save() }
                    }
                }.padding(20)
            }.navigationBarTitleDisplayMode(.inline).toolbar { Button("关闭", action: close) }
            .background(ReadingStyle.paper)
            .confirmationDialog("取消个人划线？历史引用仍会保留。", isPresented: $deleting, titleVisibility: .visible) {
                Button("取消划线，保留想法", role: .destructive) {
                    Task {
                        do { try await store.remove(item); close() } catch { failure = error.localizedDescription }
                    }
                }
            }
            .readingAlert($failure)
        }.presentationDetents([.medium, .large])
    }
}

/// A native discussion keeps its partner controls and Markdown rendering. The
/// selected block maps to offsets in the visible speech, never to its citations.
struct SpeechHighlight {
    let marks: [ReaderHighlight]
    let palette: [HighlightColor]
    let save: (ReaderHighlight.Part) -> Void
    let open: (ReaderHighlight) -> Void
}

private struct SpeechHighlightKey: EnvironmentKey {
    static let defaultValue: SpeechHighlight? = nil
}

extension EnvironmentValues {
    var speechHighlight: SpeechHighlight? {
        get { self[SpeechHighlightKey.self] }
        set { self[SpeechHighlightKey.self] = newValue }
    }
}

struct InkText: UIViewRepresentable {
    let text: AttributedString
    let base: Int
    let ink: SpeechHighlight
    var muted = false
    @Environment(\.openURL) private var openURL

    init(_ text: AttributedString, base: Int, ink: SpeechHighlight, muted: Bool = false) {
        self.text = text
        self.base = base
        self.ink = ink
        self.muted = muted
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.delegate = context.coordinator
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = true
        view.linkTextAttributes = [.foregroundColor: UIColor(ReadingStyle.accent)]
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
        tap.cancelsTouchesInView = false
        view.addGestureRecognizer(tap)
        return view
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width else { return nil }
        return uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
    }
    func updateUIView(_ view: UITextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        let styled = NSMutableAttributedString(attributedString: NSAttributedString(text))
        let all = NSRange(location: 0, length: styled.length)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 5
        let font = UIFont.preferredFont(forTextStyle: .body, compatibleWith: view.traitCollection)
        styled.addAttributes([.paragraphStyle: paragraph, .font: font,
                              .foregroundColor: UIColor(muted ? ReadingStyle.muted : ReadingStyle.ink)], range: all)
        var start = 0
        for run in text.runs {
            let count = String(text[run.range].characters).utf16.count
            let range = NSRange(location: start, length: count)
            if run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true {
                styled.addAttribute(.font, value: UIFont.boldSystemFont(ofSize: font.pointSize), range: range)
            } else if run.inlinePresentationIntent?.contains(.code) == true {
                styled.addAttribute(.font, value: UIFont.monospacedSystemFont(ofSize: font.pointSize, weight: .regular), range: range)
            }
            start += count
        }
        coordinator.ranges = []
        for item in ink.marks {
            for part in item.parts where part.valid && part.start >= base && part.end - base <= styled.length {
                let range = NSRange(location: part.start - base, length: part.end - part.start)
                guard (styled.string as NSString).substring(with: range) == part.text else { continue }
                let hex = ink.palette.first { $0.id == item.color }?.hex
                styled.addAttribute(.backgroundColor, value: HighlightColor.ink(hex), range: range)
                coordinator.ranges.append((range, item))
            }
        }
        if !styled.isEqual(to: view.attributedText) {
            coordinator.updating = true
            view.attributedText = styled
            coordinator.updating = false
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: InkText
        var task: Task<Void, Never>?
        var updating = false
        var ranges: [(NSRange, ReaderHighlight)] = []
        init(_ parent: InkText) { self.parent = parent }

        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem,
                      defaultAction: UIAction) -> UIAction? {
            guard case let .link(url) = textItem.content, url.scheme == "reading-source" else { return nil }
            return UIAction { [weak self] _ in self?.parent.openURL(url) }
        }
        @objc func tapped(_ target: UITapGestureRecognizer) {
            guard let view = target.view as? UITextView,
                  let point = view.closestPosition(to: target.location(in: view)) else { return }
            let offset = view.offset(from: view.beginningOfDocument, to: point)
            if let item = ranges.first(where: { NSLocationInRange(offset, $0.0) })?.1 { parent.ink.open(item) }
        }
        func textViewDidChangeSelection(_ view: UITextView) {
            guard !updating else { return }
            task?.cancel()
            let range = view.selectedRange
            guard range.length > 0, NSMaxRange(range) <= view.textStorage.length else { return }
            let quote = (view.textStorage.string as NSString).substring(with: range)
            guard !quote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            task = Task { @MainActor [weak self, weak view] in
                do { try await Task.sleep(for: .milliseconds(450)) } catch { return }
                guard let self, let view, view.window != nil, view.selectedRange == range,
                      NSMaxRange(range) <= view.textStorage.length,
                      (view.textStorage.string as NSString).substring(with: range) == quote else { return }
                self.parent.ink.save(.init(start: self.parent.base + range.location,
                                           end: self.parent.base + NSMaxRange(range), text: quote))
                view.selectedRange = NSRange(location: range.location, length: 0)
            }
        }
    }
}
