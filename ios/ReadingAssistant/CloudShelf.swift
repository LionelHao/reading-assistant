import Foundation
import CoreData
import CryptoKit
import PDFKit
import SwiftUI
import UniformTypeIdentifiers

struct CloudBook: Codable {
    let id, kind, title, created: String
    var article: ArticleMetadata? = nil
    var epub: EpubMetadata? = nil
    var marks: [ShelfMark]? = nil
    var rag: String? = nil
    let size: Int64
    var validEpub: Bool {
        kind == "epub" && PersonalRAGClient.Evidence.digest(id) && !title.isEmpty &&
            size > 0 && size <= 128 * 1024 * 1024 && (epub.map {
                PersonalRAGClient.Evidence.digest($0.digest) && $0.size > 0 && $0.size <= 256 * 1024 * 1024
            } ?? false)
    }
    var pdf: Bool { kind == "pdf" }
    var valid: Bool { id.utf8.count == 64 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        && (["pdf", "txt"].contains(kind) || kind == "web" && article?.digest.utf8.count == 64) && !title.isEmpty && size > 0 }
}

struct ShelfMark: Codable, Equatable {
    let session: String
    let anchor: CloudReference
}

struct CloudReference: Codable, Identifiable, Equatable {
    var number: Int?
    var document, title, kind, url, text, scope: String?
    var page, start, end, sourceStart: Int?
    var sourcePrefix, sourceSuffix: String?
    var path, locator: String?
    var pilotCitation: Bool?
    var evidenceID, version, method, sectionPath: String?
    var id: String { "\(number ?? 0)-\(document ?? url ?? "")" }
}

struct CloudTurn: Codable {
    let id, question, reply, state, createdAt: String
    let sources: [CloudReference]
}

struct CloudEvent: Codable {
    let version: Int
    let document, session, author: String
    let anchor: CloudReference
    let turn: CloudTurn
    let passage: Passage?
}

struct SavedTurn: Codable {
    let turn, session: String
    // v1 used this local flag to suppress the re-export of imported turns.
    // Retain the key so a downgraded client also treats another device's turn as read-only.
    let received: Bool
    private var sharedPassage: Passage?
    private var privatePassage: Passage?
    var sources: [CloudReference]? = nil

    // v1 skips turns without a passage. Keeping private anchors in a separate
    // field also protects these turns if the user reinstalls an older client.
    enum CodingKeys: String, CodingKey {
        case turn, session, received = "fromMac", sharedPassage = "passage", privatePassage, sources
    }

    init(turn: String, session: String, fromMac: Bool, passage: Passage?,
         sources: [CloudReference]? = nil, localOnly: Bool = false) {
        self.turn = turn
        self.session = session
        self.received = fromMac
        self.sources = sources
        sharedPassage = localOnly ? nil : passage
        privatePassage = localOnly ? passage : nil
    }

    init(receiving event: CloudEvent) {
        turn = event.turn.id
        session = event.session
        received = true
        sharedPassage = event.passage
        sources = event.turn.sources
    }

    var localOnly: Bool { privatePassage != nil }
    var passage: Passage? {
        get { privatePassage ?? sharedPassage }
        set {
            if localOnly { privatePassage = newValue }
            else { sharedPassage = newValue }
        }
    }
}

enum ShelfFiles {
    struct Catalog: Codable { let version: Int; let books: [CloudBook]; var projects: String? = nil }
    struct Local { let id: UUID; let pdf: Bool }
    struct Download { let book: CloudBook; let id: UUID }
    struct Changes {
        var downloads: [Download] = []
        var localIDs: [String: UUID] = [:]
        var events: [CloudEvent] = []
        var errors: [String] = []
        var catalogCount = 0
        var access = MobileCatalog()
        var updatedMarks = Set<UUID>()
    }
    static let marksChanged = Notification.Name("cloudShelf.marksChanged")
    static func markFile(_ id: UUID) -> URL { Documents.directory(id).appending(path: "marks-v1.json") }
    static func marks(_ id: UUID) throws -> [ShelfMark] {
        let url = markFile(id)
        guard FileManager.default.fileExists(atPath: url.path) else { return [] }
        return try JSONDecoder().decode([ShelfMark].self, from: Data(contentsOf: url))
    }

    // A local eviction must survive the periodic download loop without
    // publishing a shared exclusion or changing the catalogue's permissions.
    static let detachedIDsKey = "reader.detachedBookIDs.local.v1"
    static let localRemovalKey = "reader.removedBooks.local.v1"
    static func removedBooks(in defaults: UserDefaults = .standard) -> [String: String] {
        defaults.dictionary(forKey: localRemovalKey) as? [String: String] ?? [:]
    }
    static let bookmarkKey = "cloudPilotDirectory.v1"
    private static let removedTurnsKey = "cloudShelf.removedTurns.v1"
    static func removedTurns(in defaults: UserDefaults = .standard) -> Set<String> {
        Set(defaults.stringArray(forKey: removedTurnsKey) ?? [])
    }

    @MainActor static func removeDiscussion(_ item: Discussion, in db: NSManagedObjectContext,
                                            defaults: UserDefaults = .standard) throws {
        if db.hasChanges { try db.save() }
        let turn = (try? JSONDecoder().decode(SavedTurn.self, from: item.passageData))?.turn
        let previous = removedTurns(in: defaults)
        if let turn { defaults.set(Array(previous.union([turn])), forKey: removedTurnsKey) }
        db.delete(item)
        do { try db.save() }
        catch {
            db.rollback()
            if turn != nil { defaults.set(Array(previous), forKey: removedTurnsKey) }
            throw error
        }
    }

    static let excludedKey = "cloudShelf.excluded.v1"
    static func stamp(_ id: UUID) -> URL { Documents.directory(id).appending(path: "cloud-id") }
    static func cachedID(_ local: UUID) -> String? { try? String(contentsOf: stamp(local), encoding: .utf8) }

    static func fingerprint(_ url: URL, kind: String) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hash = SHA256()
        hash.update(data: Data((kind + "\0").utf8))
        while let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty { hash.update(data: chunk) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
    static func contentID(_ book: Local) throws -> String {
        if let cached = cachedID(book.id) { return cached }
        let id = try fingerprint(Documents.original(book.id, pdf: book.pdf), kind: book.pdf ? "pdf" : "txt")
        try id.write(to: stamp(book.id), atomically: true, encoding: .utf8)
        return id
    }
    static func syncUUID(_ hash: String) -> UUID {
        let s = Array(hash.prefix(32))
        return UUID(uuidString: [0..<8, 8..<12, 12..<16, 16..<20, 20..<32].map { String(s[$0]) }.joined(separator: "-"))!
    }
    static func isPresent(_ name: String, in entries: Set<String>) -> Bool {
        entries.contains(name) || entries.contains("." + name + ".icloud")
    }
    static func list(_ dir: URL) throws -> Set<String> {
        Set(try FileManager.default.contentsOfDirectory(atPath: dir.path))
    }
    static func ensureDownloaded(_ url: URL) throws {
        let fm = FileManager.default
        if fm.isUbiquitousItem(at: url),
           try url.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey]).ubiquitousItemDownloadingStatus == .notDownloaded {
            try fm.startDownloadingUbiquitousItem(at: url)
            throw ReadingError.message("等待 iCloud 下载")
        }
    }

    // Validate the Mac's catalog before changing authorization or writing any local exclusions.
    static func catalog(in folder: URL) throws -> Catalog {
        let root = folder.appending(path: "books-v1", directoryHint: .isDirectory)
        guard try list(folder).contains("books-v1"),
              try root.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
            throw ReadingError.message("请选择 Mac 使用的「阅读助理同步试点」文件夹。")
        }
        let file = root.appending(path: "catalog.json")
        guard isPresent("catalog.json", in: try list(root)) else {
            throw ReadingError.message("未找到书架目录清单，请等待 Mac 发布并完成 iCloud 下载。")
        }
        try ensureDownloaded(file)
        guard try file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
            throw ReadingError.message("书架目录清单不能是链接。")
        }
        let bytes = try PilotFiles.read(file, limit: 16_777_216)
        guard let manifest = try? JSONDecoder().decode(Catalog.self, from: bytes), manifest.version == 1,
              manifest.books.allSatisfy(\.valid),
              Set(manifest.books.map(\.id)).count == manifest.books.count else {
            throw ReadingError.message("书架清单版本或内容不受支持，请检查 Mac 上的书架。")
        }
        return manifest
    }
    static func download(_ book: CloudBook, from dir: URL) throws -> UUID {
        let fm = FileManager.default
        let id = syncUUID(book.id)
        if book.validEpub {
            try EpubSnapshot.install(book, from: dir, id: id)
            return id
        }
        if book.kind == "web" {
            try ArticleSnapshot.install(book,from:dir,id:id)
            return id
        }
        let local = Documents.original(id, pdf: book.pdf)
        if !fm.fileExists(atPath: local.path) {
            let file = dir.appending(path: book.pdf ? "original.pdf" : "original.txt")
            try ensureDownloaded(file)
            guard try file.resourceValues(forKeys: [.fileSizeKey]).fileSize == Int(exactly: book.size) else {
                throw ReadingError.message("原件大小未就绪")
            }
            _ = try Documents.importFile(file, id: id)
        }
        guard try fingerprint(local, kind: book.kind) == book.id else {
            // This deterministic staging directory has no Book row until verification succeeds.
            try fm.removeItem(at: Documents.directory(id))
            throw ReadingError.message("原件校验失败")
        }
        try book.id.write(to: stamp(id), atomically: true, encoding: .utf8)
        return id
    }

    static func exchange(folder: URL, locals: [Local], outgoing: [UUID: [CloudEvent]],
                         known: Set<String>, excluded: Set<String>, projectFile: URL = OfflineRAG.projects,
                         localRemovals: Set<String> = []) throws -> Changes {
        let manifest = try catalog(in: folder)
        let root = folder.appending(path: "books-v1", directoryHint: .isDirectory)
        let fm = FileManager.default
        let blockDir = root.appending(path: "excluded", directoryHint: .isDirectory)
        try fm.createDirectory(at: blockDir, withIntermediateDirectories: true)
        var blocked = Set(try list(blockDir).map { $0.trimmingCharacters(in: CharacterSet(charactersIn: ".")).components(separatedBy: ".").first ?? "" })
        var changes = Changes()
        var books = manifest.books
        // A pending EPUB download must not delay the original v1 exchange.
        do {
            if isPresent("epubs-v1.json", in: try list(root)) {
                let bytes = try PilotFiles.read(root.appending(path: "epubs-v1.json"), limit: 16_777_216)
                let extra = try JSONDecoder().decode(Catalog.self, from: bytes)
                guard extra.version == 1 else { throw ReadingError.message("EPUB 目录版本不符。") }
                var seen = Set(books.map(\.id))
                for book in extra.books {
                    guard book.validEpub, seen.insert(book.id).inserted else {
                        changes.errors.append("EPUB 条目信息无效。")
                        continue
                    }
                    books.append(book)
                }
            }
        } catch { changes.errors.append("EPUB：" + error.localizedDescription) }
        for id in excluded.intersection(books.map(\.id)) where !blocked.contains(id) {
            try PilotFiles.put(Data("{}".utf8), at: blockDir.appending(path: id + ".json"))
            blocked.insert(id)
        }
        changes.access = MobileCatalog(manifest: Catalog(version: 1, books: books, projects: manifest.projects),
                                       blocked: blocked)
        var downloadedProjects: String?
        var checkedProjects: MobileProjectTransfer?
        if let digest = manifest.projects {
            do {
                try OfflineRAG.receive(root.appending(path:"rag-v1.json"), into:projectFile, digest:digest)
                downloadedProjects = digest
            }
            catch { changes.errors.append("项目知识库：" + error.localizedDescription) }
        }
        for local in locals {
            do { changes.localIDs[try contentID(local)] = local.id }
            catch { changes.errors.append(error.localizedDescription) }
        }
        for book in books where !blocked.contains(book.id) && !localRemovals.contains(book.id) {
            changes.catalogCount += 1
            do {
                let dir = root.appending(path: book.id, directoryHint: .isDirectory)
                let local: UUID
                if let stored = changes.localIDs[book.id] {
                    local = stored
                    if book.kind == "epub" {
                        do { try EpubSnapshot.refreshLayout(book, from: dir, id: stored) }
                        catch { changes.errors.append(book.title + "排版：" + error.localizedDescription) }
                    }
                } else {
                    local = try download(book, from: dir)
                    changes.downloads.append(Download(book: book, id: local))
                    changes.localIDs[book.id] = local
                }
                if book.kind == "epub", let marks = book.marks {
                    // An explicit empty array clears standalone marks after a first reply.
                    if try marks != self.marks(local) {
                        try JSONEncoder().encode(marks).write(to: markFile(local), options: .atomic)
                        changes.updatedMarks.insert(local)
                    }
                }
                if let digest = book.rag {
                    do { try OfflineRAG.receive(dir.appending(path:"rag-v1.json"), into:OfflineRAG.bookFile(local), digest:digest) }
                    catch { changes.errors.append(book.title + "检索资料：" + error.localizedDescription) }
                }
                let names = try list(dir)
                for row in outgoing[local] ?? [] where !isPresent(row.turn.id + ".json", in: names) {
                    // The reply may paraphrase a source. Do not just strip the citation.
                    if row.turn.sources.contains(where: { $0.kind == "project" }) {
                        guard let digest = downloadedProjects else { continue }
                        if checkedProjects == nil {
                            do { checkedProjects = try MobileProjectTransfer(file: projectFile, digest: digest) }
                            catch {
                                downloadedProjects = nil
                                changes.errors.append("暂时无法核对项目引用版本。")
                                continue
                            }
                        }
                        let latest = try JSONDecoder().decode(Catalog.self, from: PilotFiles.read(root.appending(path: "catalog.json"), limit: 16_777_216))
                        guard latest.version == 1, latest.projects == digest else { continue }
                    }
                    guard changes.access.canTransfer(row.turn.sources, projects: checkedProjects) else { continue }
                    let sources = row.turn.sources.map { source in
                        guard source.kind == "library" && source.document == nil else { return source }
                        var ref = source; ref.document = book.id; ref.title = book.title; return ref
                    }
                    let turn = CloudTurn(id: row.turn.id, question: row.turn.question, reply: row.turn.reply,
                        state: row.turn.state, createdAt: row.turn.createdAt, sources: sources)
                    // Both mobile form factors share the v1 wire value. The UUID identifies each turn.
                    let event = CloudEvent(version: 1, document: book.id, session: row.session, author: "iphone",
                                           anchor: row.anchor, turn: turn, passage: row.passage)
                    try PilotFiles.put(JSONEncoder().encode(event), at: dir.appending(path: turn.id + ".json"))
                }
                for entry in names {
                    let name = entry.hasPrefix(".") && entry.hasSuffix(".icloud") ? String(entry.dropFirst().dropLast(7)) : entry
                    let key = String(name.dropLast(min(5, name.count)))
                    guard name.hasSuffix(".json"), UUID(uuidString: key) != nil, !known.contains(key) else { continue }
                    do {
                        let event = try JSONDecoder().decode(CloudEvent.self, from: PilotFiles.read(dir.appending(path: name), limit: 16_777_216))
                        guard event.version == 1, event.document == book.id, event.turn.id == key,
                              UUID(uuidString: event.session) != nil, ["iphone", "mac"].contains(event.author)
                        else { throw ReadingError.message("讨论标识不匹配") }
                        changes.events.append(event)
                    } catch { changes.errors.append(book.title + "：" + error.localizedDescription) }
                }
            } catch { changes.errors.append(book.title + "：" + error.localizedDescription) }
        }
        return changes
    }

    static func date(_ value: String) -> Date? {
        (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds:true))) ?? (try? Date(value, strategy: .iso8601))
    }

    static func range(of passage: Passage, in text: String) -> NSRange? {
        guard let first = passage.spans.first, !passage.quote.isEmpty else { return nil }
        // Saved article selections use DOM offsets, not reader.txt's normalized whitespace.
        if passage.kind == .web {
            guard first.page == 0, first.fits(Int.max), first.range.length == passage.quote.utf16.count else { return nil }
            return first.range
        }
        guard passage.kind == .text else { return nil }
        let sections = Documents.sections(text)
        guard sections.indices.contains(first.page), first.fits(sections[first.page].utf16.count) else { return nil }
        var cursor = sections.prefix(first.page).reduce(0) { $0 + $1.utf16.count }
        let start = cursor + first.range.location
        var end = start
        for (i, span) in passage.spans.enumerated() {
            guard span.page == first.page + i, sections.indices.contains(span.page) else { return nil }
            let length = sections[span.page].utf16.count
            guard span.fits(length), cursor + span.range.location == end else { return nil }
            end += span.range.length
            cursor += length
        }
        let range = NSRange(location: start, length: end - start)
        guard (text as NSString).substring(with: range) == passage.quote else { return nil }
        return range
    }

    static func locate(_ ref: CloudReference, local: UUID, pdf: Bool) -> Passage? {
        guard let quote = ref.text, !quote.isEmpty else { return nil }
        // An ambiguous hit in a legacy index deliberately has no exact range.
        if ref.evidenceID != nil && !pdf && ref.start == nil { return nil }
        if !pdf, FileManager.default.fileExists(atPath:ArticleSnapshot.metadataFile(local).path) {
            let start = max(0,ref.start ?? 0)
            return Passage(kind:.web,spans:[.init(page:0,range:NSRange(location:start,length:quote.utf16.count))],
                           quote:quote,preceding:ref.sourcePrefix,following:ref.sourceSuffix)
        }
        if pdf {
            guard let n = ref.page, n > 0, let doc = PDFDocument(url: Documents.original(local, pdf: true)), n <= doc.pageCount else { return nil }
            if let found = try? PilotFiles.resolve(pageNumber: n, quote: quote, in: doc) { return found }
            if let text = doc.page(at: n-1)?.string as NSString?, let start = ref.start, start >= 0, start <= text.length,
               quote.utf16.count <= text.length-start {
                let range = NSRange(location: start, length: quote.utf16.count)
                if text.substring(with: range) == quote { return Passage(kind: .pdf, spans: [.init(page:n-1, range:range)], quote:quote) }
            }
            // Exact text can be absent from a scanned page. Open its actual page and keep the excerpt.
            return Passage(kind: .pdf, spans: [.init(page: n-1, range: NSRange(location: 0, length: 0))], quote: quote)
        }
        guard let full = try? String(contentsOf: Documents.directory(local).appending(path:"reader.txt"), encoding:.utf8) else { return nil }
        let source = full as NSString
        let range: NSRange
        if let start = ref.start, start >= 0, start <= source.length, quote.utf16.count <= source.length - start,
           source.substring(with: NSRange(location: start, length: quote.utf16.count)) == quote {
            range = NSRange(location: start, length: quote.utf16.count)
        } else {
            range = source.range(of: quote)
            guard range.location != NSNotFound, range == source.range(of: quote, options: .backwards) else { return nil }
        }
        var base = 0, spans: [Passage.Span] = []
        for (index, section) in Documents.sections(full).enumerated() {
            let length = section.utf16.count
            let part = NSIntersectionRange(range, NSRange(location: base, length: length))
            if part.length > 0 {
                spans.append(.init(page: index, range: NSRange(location: part.location - base, length: part.length)))
            }
            base += length
            if base >= NSMaxRange(range) { break }
        }
        return Passage(kind: .text, spans: spans, quote: quote)
    }
}


@MainActor final class CloudShelf: ObservableObject {
    @Published var status = "打开 App 后，Mac 书架中的文章、PDF、EPUB 和 TXT 会自动下载。"
    @Published var running = false
    @Published var removing = false
    @Published private(set) var connected: Bool
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        connected = defaults.data(forKey: ShelfFiles.bookmarkKey) != nil
    }

    private var seenSources: [UUID: String] = [:]

    func connect(_ url: URL) async throws {
        guard !running, !removing else { throw ReadingError.message("请等本次同步结束后再更换目录。") }
        running = true
        defer { running = false }
        let bookmark = try await Task.detached {
            guard url.startAccessingSecurityScopedResource() else { throw ReadingError.message("请重新选择云盘文件夹。") }
            defer { url.stopAccessingSecurityScopedResource() }
            _ = try ShelfFiles.catalog(in: url)
            return try url.bookmarkData(options:.minimalBookmark, includingResourceValuesForKeys:nil, relativeTo:nil)
        }.value
        try Task.checkCancellation()
        defaults.set(bookmark, forKey: ShelfFiles.bookmarkKey)
        connected = true
    }

    func refresh(_ db: NSManagedObjectContext) async {
        guard !running, !removing, let bookmark = defaults.data(forKey:ShelfFiles.bookmarkKey) else { return }
        running = true
        defer { running = false }
        do {
            let books = try db.fetch(NSFetchRequest<Book>(entityName:"Book"))
            let local = books.map { ShelfFiles.Local(id:$0.id, pdf:$0.isPDF) }
            let exclusions = Set(defaults.stringArray(forKey:ShelfFiles.excludedKey) ?? [])
            let (outgoing, known) = try snapshot(db, books:books)
            let removed = Set(ShelfFiles.removedBooks(in: defaults).keys)
            let (changes, renewed) = try await Task.detached {
                var stale = false
                let folder = try URL(resolvingBookmarkData:bookmark, options:[], relativeTo:nil, bookmarkDataIsStale:&stale)
                guard folder.startAccessingSecurityScopedResource() else { throw ReadingError.message("请重新选择 iCloud 书架目录。") }
                defer { folder.stopAccessingSecurityScopedResource() }
                let renewed = stale ? try folder.bookmarkData(options:.minimalBookmark, includingResourceValuesForKeys:nil, relativeTo:nil) : nil
                let changes = try ShelfFiles.exchange(folder:folder, locals:local, outgoing:outgoing, known:known, excluded:exclusions, localRemovals:removed)
                return (changes, renewed)
            }.value
            if let renewed { defaults.set(renewed, forKey: ShelfFiles.bookmarkKey) }
            try apply(changes, known: known, in: db)
            status = "自动同步 · Mac 书架 \(changes.catalogCount) 份资料。" + (changes.access.permitsProjects(OfflineRAG.projects) && FileManager.default.fileExists(atPath:OfflineRAG.projects.path) ? "项目知识库可离线检索。" : "") + (changes.errors.first.map { "等待重试：" + $0 } ?? "已检查最新讨论。")
        } catch { status = "自动同步待重试：" + error.localizedDescription }
    }

    func apply(_ changes: ShelfFiles.Changes, known: Set<String>, in db: NSManagedObjectContext) throws {
        try changes.access.save(defaults: defaults)
        let fresh = try db.fetch(NSFetchRequest<Book>(entityName:"Book"))
        var localIDs = changes.localIDs
        for download in changes.downloads {
            let meta = download.book
            if let already = fresh.first(where:{ ShelfFiles.cachedID($0.id) == meta.id }) {
                localIDs[meta.id] = already.id
                if already.id != download.id { try? FileManager.default.removeItem(at:Documents.directory(download.id)) }
                continue
            }
            let row = Book(context:db)
            row.id = download.id; row.title = meta.title; row.added = ShelfFiles.date(meta.created) ?? .now
            row.isPDF = meta.pdf; row.page = 0
            try saveBook(row, digest: meta.id, in: db)
        }
        for id in changes.updatedMarks {
            NotificationCenter.default.post(name: ShelfFiles.marksChanged, object: id)
        }
        var applied = known.union(ShelfFiles.removedTurns(in: defaults))
        for event in changes.events where !applied.contains(event.turn.id) {
            guard let id = localIDs[event.document], let date = ShelfFiles.date(event.turn.createdAt) else { continue }
            // Never originate another device's turn, even if the original event is temporarily missing.
            var saved = SavedTurn(receiving: event)
            if EpubSnapshot.exists(id) {
                saved.passage = ShelfFiles.locate(event.anchor, local: id, pdf: false)
            }
            let payload = try JSONEncoder().encode(saved)
            let row = Discussion(context:db)
            row.bookID = id; row.created = date; row.passageData = payload
            row.question = event.turn.question; row.answer = event.turn.reply; row.completed = event.turn.state == "complete"
            do { try db.save() } catch { db.delete(row); throw error }
            applied.insert(event.turn.id)
        }
    }

    func snapshot(_ db: NSManagedObjectContext, books:[Book]) throws -> ([UUID:[CloudEvent]], Set<String>) {
        let rows = try db.fetch(NSFetchRequest<Discussion>(entityName:"Discussion"))
        let bookMap = Dictionary(books.map { ($0.id,$0) }, uniquingKeysWith: { first,_ in first })
        var outgoing: [UUID:[CloudEvent]] = [:], known = ShelfFiles.removedTurns(in: defaults)
        for row in rows {
            var envelope: SavedTurn
            if let existing = try? JSONDecoder().decode(SavedTurn.self, from:row.passageData) { envelope = existing }
            else {
                guard row.completed, let passage = row.passage else { continue }
                let id = UUID().uuidString.lowercased()
                envelope = SavedTurn(turn:id, session:id, fromMac:false, passage:passage)
                row.passageData = try JSONEncoder().encode(envelope)
                try db.save()
            }
            known.insert(envelope.turn)
            guard row.completed, !envelope.received, !envelope.localOnly,
                  let passage = envelope.passage, let book = bookMap[row.bookID] else { continue }
            let key = envelope.turn
            var anchor = CloudReference(text:passage.quote, scope:"selection", page:book.isPDF ? passage.page + 1 : nil,
                                         sourceStart:0, sourcePrefix:passage.preceding, sourceSuffix:passage.following, pilotCitation:true)
            if !book.isPDF {
                if seenSources[book.id] == nil { seenSources[book.id] = try? String(contentsOf:Documents.directory(book.id).appending(path:"reader.txt"),encoding:.utf8) }
                if let text = seenSources[book.id], let range = ShelfFiles.range(of: passage, in: text) {
                    anchor.start = range.location
                    anchor.end = NSMaxRange(range)
                }
            }
            var src = anchor; src.number = 1; src.kind = "library"
            let turn = CloudTurn(id:key,question:row.question,reply:row.answer,state:"complete",
                createdAt:row.created.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds:true)),sources:envelope.sources ?? [src])
            outgoing[book.id, default:[]].append(CloudEvent(version:1,document:"",session:envelope.session,author:"iphone",
                                                           anchor:anchor,turn:turn,passage:passage))
        }
        return (outgoing,known)
    }

    /// Offline imports have random local IDs. A content-identical reimport
    /// can reattach their conversations without changing the original turns.
    func saveBook(_ book: Book, digest: String, in db: NSManagedObjectContext) throws {
        var detached = defaults.dictionary(forKey: ShelfFiles.detachedIDsKey) as? [String: String] ?? [:]
        var relinked: [(Discussion, UUID)] = []
        do {
            if let old = detached[digest].flatMap(UUID.init(uuidString:)), old != book.id {
                let request = NSFetchRequest<Discussion>(entityName: "Discussion")
                request.predicate = NSPredicate(format: "bookID == %@", old as NSUUID)
                for chat in try db.fetch(request) {
                    relinked.append((chat, old))
                    chat.bookID = book.id
                }
            }
            try db.save()
        } catch {
            for (chat, old) in relinked { chat.bookID = old }
            db.delete(book)
            throw error
        }
        if detached.removeValue(forKey: digest) != nil { defaults.set(detached, forKey: ShelfFiles.detachedIDsKey) }
        restoreDownload(digest)
    }

    func restoreDownload(_ digest: String) {
        var hidden = ShelfFiles.removedBooks(in: defaults)
        hidden.removeValue(forKey: digest)
        defaults.set(hidden, forKey: ShelfFiles.localRemovalKey)
    }

    func removeFromPhone(_ book:Book, db:NSManagedObjectContext, exclude: Bool = true,
                         cancelMarks: Set<String> = []) async throws {
        guard !removing else { throw ReadingError.message("正在移除另一本书。") }
        removing = true
        defer { removing = false }
        while running { try await Task.sleep(for:.milliseconds(100)) }
        let local = ShelfFiles.Local(id:book.id,pdf:book.isPDF)
        let hash = try await Task.detached { try ShelfFiles.contentID(local) }.value
        var excluded = Set(defaults.stringArray(forKey:ShelfFiles.excludedKey) ?? [])
        let query = NSFetchRequest<Discussion>(entityName:"Discussion")
        query.predicate = NSPredicate(format:"bookID == %@",book.id as NSUUID)
        let chats = try db.fetch(query)
        let fm = FileManager.default, dir = Documents.directory(book.id)
        let trash = dir.deletingLastPathComponent().appending(path:".remove-" + book.id.uuidString)
        let localList = ShelfFiles.removedBooks(in: defaults)
        let original = cancelMarks.isEmpty ? nil : try HighlightArchive.load()
        if let original {
            var changed = original
            let ids = Set(changed.marks.filter { $0.sourceId == hash && $0.active }.map(\.id))
            guard ids == cancelMarks else { throw ReadingError.message("划线已有变化，请重新确认。") }
            changed.remove(ids, keepThought: true)
            try changed.save()
        }
        let old = Array(excluded)
        do { try fm.moveItem(at:dir,to:trash) }
        catch { try original?.save(); throw error }
        do {
            if exclude {
                excluded.insert(hash)
                defaults.set(Array(excluded), forKey:ShelfFiles.excludedKey)
                for chat in chats { db.delete(chat) }
            } else {
                var hidden = localList
                hidden[hash] = book.title
                defaults.set(hidden, forKey: ShelfFiles.localRemovalKey)
            }
            db.delete(book)
            try db.save()
        } catch {
            db.rollback()
            try fm.moveItem(at:trash,to:dir)
            defaults.set(old, forKey:ShelfFiles.excludedKey)
            defaults.set(localList, forKey: ShelfFiles.localRemovalKey)
            try original?.save()
            throw error
        }
        if !exclude {
            var detached = defaults.dictionary(forKey: ShelfFiles.detachedIDsKey) as? [String: String] ?? [:]
            detached[hash] = local.id.uuidString
            defaults.set(detached, forKey: ShelfFiles.detachedIDsKey)
        }
        defaults.removeObject(forKey: ReaderPosition.key(local.id))
        defaults.removeObject(forKey: "reader.progress." + local.id.uuidString)
        try fm.removeItem(at:trash)
        seenSources[local.id] = nil
    }
}

struct CloudShelfSection: View {
    @ObservedObject var shelf: CloudShelf
    @Environment(\.managedObjectContext) private var db
    @State private var choosing = false
    var body: some View {
        Section {
            if shelf.connected {
                Button { Task { await shelf.refresh(db) } } label: {
                    HStack {
                        if shelf.running { ProgressView() } else { ReadingStyle.icon("retry") }
                        Text(shelf.running ? "正在同步…" : "立即检查")
                    }
                }.disabled(shelf.running || shelf.removing)
            }
            Button { choosing = true } label: {
                HStack {
                    ReadingStyle.icon(shelf.connected ? "folder" : "cloud")
                    Text(shelf.connected ? "更换书架目录" : "选择书架目录")
                }
            }
        } header: {
            Text("iCloud 云盘 · 书架同步").textCase(nil)
        } footer: {
            if shelf.connected { Text(shelf.status).foregroundStyle(ReadingStyle.muted) }
        }
        .listRowBackground(ReadingStyle.surface)
        .sheet(isPresented: $choosing) {
            CloudConnectionView(shelf: shelf, firstUse: false) { choosing = false }
        }
    }
}

struct CloudConnectionView: View {
    @ObservedObject var shelf: CloudShelf
    let firstUse: Bool
    let onFinish: () -> Void
    @Environment(\.managedObjectContext) private var db
    @State private var choosing = false
    @State private var folder: URL?
    @State private var connecting = false
    @State private var failure: String?

    var body: some View {
        GeometryReader { bounds in
            ScrollView {
                VStack(spacing: 18) {
                    if let folder {
                        confirmation(folder)
                    } else {
                        introduction(bounds.size)
                    }
                }
                .frame(maxWidth: folder == nil ? 340 : 440).padding(24)
                .frame(maxWidth: .infinity, minHeight: bounds.size.height)
            }
        }
        .foregroundStyle(ReadingStyle.ink)
        .tint(ReadingStyle.accent)
        .background(ReadingStyle.paper.ignoresSafeArea())
        .interactiveDismissDisabled(connecting)
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.folder]) { result in
            switch result {
            case .success(let url): folder = url
            case .failure(let error):
                if (error as NSError).code != NSUserCancelledError { failure = error.localizedDescription }
            }
        }
    }

    @ViewBuilder private func introduction(_ size: CGSize) -> some View {
        if firstUse {
            Image("ShelfBook").resizable().scaledToFit()
                .frame(maxWidth: min(316, size.width * 0.66), maxHeight: size.height * 0.24)
                .accessibilityHidden(true)
            Text("阅读助理").font(ReadingStyle.heading(34, relativeTo: .largeTitle))
                .tracking(3).multilineTextAlignment(.center).accessibilityAddTraits(.isHeader)
                .padding(.bottom, min(48, size.height * 0.04))
        } else {
            Text(shelf.connected ? "更换 iCloud 书架" : "iCloud 书架")
                .font(ReadingStyle.heading(28)).multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
        }
        if let failure { Text(failure).font(.callout).foregroundStyle(.red) }
        VStack(spacing: 10) {
            Text("请选择「阅读助理同步试点」文件夹")
                .font(.footnote).foregroundStyle(ReadingStyle.muted).multilineTextAlignment(.center)
            Button { failure = nil; choosing = true } label: {
                HStack {
                    ReadingStyle.icon("cloud")
                    Text("选择 iCloud 书架")
                }.frame(maxWidth: .infinity, minHeight: 50)
            }.buttonStyle(ReadingAction())
            Button(action: onFinish) {
                Text(firstUse ? "只在本机阅读" : "取消")
                    .foregroundStyle(ReadingStyle.accent).frame(maxWidth: .infinity, minHeight: 44)
                    .contentShape(Rectangle())
            }
        }
    }

    private func confirmation(_ url: URL) -> some View {
        Group {
            Text("使用这个书架？").font(ReadingStyle.heading(28))
                .multilineTextAlignment(.center).accessibilityAddTraits(.isHeader)
            HStack(spacing: 14) {
                ReadingStyle.icon("folder").foregroundStyle(ReadingStyle.accent)
                Text(verbatim: url.lastPathComponent).font(.headline)
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(14)
            .background(ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 12))
            VStack(alignment: .leading, spacing: 14) {
                scope("book", "下载 PDF、TXT、EPUB 原件与图文、网页和已有项目检索快照。")
                scope("discussion", "接收讨论，回传书架内符合条件的已完成问答。移动设备共用排除名单。")
                scope("shield", "阅读位置、星标和模型设置只留本机。个人检索需另行授权。")
            }.font(.callout).lineSpacing(3).frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 4)
            if let failure { Text(failure).font(.callout).foregroundStyle(.red) }
            Button { connect(url) } label: {
                HStack {
                    if connecting { ProgressView() } else { ReadingStyle.icon("check") }
                    Text(connecting ? "正在核对目录…" : "接入这个书架")
                }.frame(maxWidth: .infinity, minHeight: 50)
            }
            .buttonStyle(ReadingAction()).disabled(shelf.running || shelf.removing || connecting)
            Button {
                failure = nil
                folder = nil
            } label: {
                Text("返回上一步").foregroundStyle(ReadingStyle.accent).frame(maxWidth: .infinity, minHeight: 50)
            }.disabled(connecting)
        }
    }

    private func scope(_ icon: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            ReadingStyle.icon(icon, size: 20).foregroundStyle(ReadingStyle.accent)
            Text(detail)
        }
    }

    private func connect(_ url: URL) {
        guard !connecting else { return }
        connecting = true
        failure = nil
        Task {
            defer { connecting = false }
            do {
                try await shelf.connect(url)
                onFinish()
                await shelf.refresh(db)
            } catch { failure = error.localizedDescription }
        }
    }
}
