import Foundation
import CoreData
import CryptoKit
import PDFKit
import SwiftUI
import UniformTypeIdentifiers

struct CloudBook: Codable {
    let id, kind, title, created: String
    var article: ArticleMetadata? = nil
    var rag: String? = nil
    let size: Int64
    var pdf: Bool { kind == "pdf" }
    var valid: Bool { id.utf8.count == 64 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        && (["pdf", "txt"].contains(kind) || kind == "web" && article?.digest.utf8.count == 64) && !title.isEmpty && size > 0 }
}

struct CloudReference: Codable, Identifiable, Equatable {
    var number: Int?
    var document, title, kind, url, text, scope: String?
    var page, start, end, sourceStart: Int?
    var sourcePrefix, sourceSuffix: String?
    var path, locator: String?
    var pilotCitation: Bool?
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
    let fromMac: Bool
    var passage: Passage?
    var sources: [CloudReference]? = nil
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
    static func download(_ book: CloudBook, from dir: URL) throws -> UUID {
        let fm = FileManager.default
        let id = syncUUID(book.id)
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
                         known: Set<String>, excluded: Set<String>, projectFile: URL = OfflineRAG.projects) throws -> Changes {
        let root = folder.appending(path: "books-v1", directoryHint: .isDirectory)
        let fm = FileManager.default
        let blockDir = root.appending(path: "excluded", directoryHint: .isDirectory)
        try fm.createDirectory(at: blockDir, withIntermediateDirectories: true)
        var blocked = Set(try list(blockDir).map { $0.trimmingCharacters(in: CharacterSet(charactersIn: ".")).components(separatedBy: ".").first ?? "" })
        for id in excluded where !blocked.contains(id) {
            try PilotFiles.put(Data("{}".utf8), at: blockDir.appending(path: id + ".json"))
            blocked.insert(id)
        }
        let manifest = try JSONDecoder().decode(Catalog.self, from: PilotFiles.read(root.appending(path: "catalog.json"), limit: 16_777_216))
        guard manifest.version == 1 else { throw ReadingError.message("书架版本暂不支持。") }
        var changes = Changes()
        if let digest = manifest.projects {
            do { try OfflineRAG.receive(root.appending(path:"rag-v1.json"), into:projectFile, digest:digest) }
            catch { changes.errors.append("项目知识库：" + error.localizedDescription) }
        }
        for local in locals {
            do { changes.localIDs[try contentID(local)] = local.id }
            catch { changes.errors.append(error.localizedDescription) }
        }
        for book in manifest.books where book.valid && !blocked.contains(book.id) {
            changes.catalogCount += 1
            do {
                let dir = root.appending(path: book.id, directoryHint: .isDirectory)
                let local: UUID
                if let stored = changes.localIDs[book.id] { local = stored }
                else {
                    local = try download(book, from: dir)
                    changes.downloads.append(Download(book: book, id: local))
                    changes.localIDs[book.id] = local
                }
                if let digest = book.rag {
                    do { try OfflineRAG.receive(dir.appending(path:"rag-v1.json"), into:OfflineRAG.bookFile(local), digest:digest) }
                    catch { changes.errors.append(book.title + "检索资料：" + error.localizedDescription) }
                }
                let names = try list(dir)
                for row in outgoing[local] ?? [] where !isPresent(row.turn.id + ".json", in: names) {
                    let sources = row.turn.sources.map { source in
                        guard source.kind == "library" && source.document == nil else { return source }
                        var ref = source; ref.document = book.id; ref.title = book.title; return ref
                    }
                    let turn = CloudTurn(id: row.turn.id, question: row.turn.question, reply: row.turn.reply,
                        state: row.turn.state, createdAt: row.turn.createdAt, sources: sources)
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

    static func locate(_ ref: CloudReference, local: UUID, pdf: Bool) -> Passage? {
        guard let quote = ref.text, !quote.isEmpty else { return nil }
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
        let pages = Documents.sections(full)
        var base = 0, matches: [Passage] = []
        for (i, page) in pages.enumerated() {
            let text = page as NSString, length = text.length
            defer { base += length }
            if let start = ref.start, start >= base, start-base <= length, quote.utf16.count <= length-(start-base) {
                let range = NSRange(location:start-base, length:quote.utf16.count)
                if text.substring(with: range) == quote { return Passage(kind:.text, spans:[.init(page:i, range:range)], quote:quote) }
            }
            let first = text.range(of:quote)
            if first.location != NSNotFound {
                guard first == text.range(of:quote, options:.backwards) else { return nil }
                matches.append(Passage(kind:.text, spans:[.init(page:i, range:first)], quote:quote))
            }
        }
        return matches.count == 1 ? matches[0] : nil
    }
}


@MainActor final class CloudShelf: ObservableObject {
    @Published var status = "打开 App 后，Mac 书架中的文章、PDF 和 TXT 会自动下载。"
    @Published var running = false
    @Published var removing = false
    @Published private(set) var connected = UserDefaults.standard.data(forKey: ShelfFiles.bookmarkKey) != nil
    private var seenSources: [UUID: String] = [:]

    func connect(_ url: URL) async throws {
        let bookmark = try await Task.detached {
            guard url.startAccessingSecurityScopedResource() else { throw ReadingError.message("请重新选择云盘文件夹。") }
            defer { url.stopAccessingSecurityScopedResource() }
            let names = try ShelfFiles.list(url)
            guard ShelfFiles.isPresent("pilot-v1.json", in:names) || names.contains("books-v1") else {
                throw ReadingError.message("请选择 Mac 使用的「阅读助理同步试点」文件夹。")
            }
            return try url.bookmarkData(options:.minimalBookmark, includingResourceValuesForKeys:nil, relativeTo:nil)
        }.value
        UserDefaults.standard.set(bookmark, forKey:ShelfFiles.bookmarkKey)
        connected = true
    }

    func refresh(_ db: NSManagedObjectContext) async {
        guard !running, !removing, let bookmark = UserDefaults.standard.data(forKey:ShelfFiles.bookmarkKey) else { return }
        running = true
        defer { running = false }
        do {
            let books = try db.fetch(NSFetchRequest<Book>(entityName:"Book"))
            let local = books.map { ShelfFiles.Local(id:$0.id, pdf:$0.isPDF) }
            let exclusions = Set(UserDefaults.standard.stringArray(forKey:ShelfFiles.excludedKey) ?? [])
            let (outgoing, known) = try snapshot(db, books:books)
            let changes = try await Task.detached {
                var stale = false
                let folder = try URL(resolvingBookmarkData:bookmark, options:[], relativeTo:nil, bookmarkDataIsStale:&stale)
                guard folder.startAccessingSecurityScopedResource() else { throw ReadingError.message("请重新选择 iCloud 书架目录。") }
                defer { folder.stopAccessingSecurityScopedResource() }
                if stale {
                    let renewed = try folder.bookmarkData(options:.minimalBookmark, includingResourceValuesForKeys:nil, relativeTo:nil)
                    UserDefaults.standard.set(renewed, forKey:ShelfFiles.bookmarkKey)
                }
                return try ShelfFiles.exchange(folder:folder, locals:local, outgoing:outgoing, known:known, excluded:exclusions)
            }.value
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
                do { try db.save() } catch { db.delete(row); throw error }
            }
            var applied = known.union(ShelfFiles.removedTurns())
            for event in changes.events where !applied.contains(event.turn.id) {
                guard let id = localIDs[event.document], let date = ShelfFiles.date(event.turn.createdAt) else { continue }
                // Keep the original sources. Resolve desktop citations on tap, including cross-book references.
                let envelope = SavedTurn(turn:event.turn.id, session:event.session, fromMac:event.author == "mac",
                                         passage:event.passage, sources:event.turn.sources)
                let payload = try JSONEncoder().encode(envelope)
                let row = Discussion(context:db)
                row.bookID = id; row.created = date; row.passageData = payload
                row.question = event.turn.question; row.answer = event.turn.reply; row.completed = event.turn.state == "complete"
                do { try db.save() } catch { db.delete(row); throw error }
                applied.insert(event.turn.id)
            }
            status = "自动同步 · Mac 书架 \(changes.catalogCount) 份资料。" + (FileManager.default.fileExists(atPath:OfflineRAG.projects.path) ? "项目知识库可离线检索。" : "") + (changes.errors.first.map { "等待重试：" + $0 } ?? "已检查最新讨论。")
        } catch { status = "自动同步待重试：" + error.localizedDescription }
    }

    private func snapshot(_ db: NSManagedObjectContext, books:[Book]) throws -> ([UUID:[CloudEvent]], Set<String>) {
        let rows = try db.fetch(NSFetchRequest<Discussion>(entityName:"Discussion"))
        let bookMap = Dictionary(books.map { ($0.id,$0) }, uniquingKeysWith: { first,_ in first })
        var outgoing: [UUID:[CloudEvent]] = [:], known = ShelfFiles.removedTurns()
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
            guard row.completed, !envelope.fromMac, let passage = envelope.passage, let book = bookMap[row.bookID] else { continue }
            let key = envelope.turn
            var anchor = CloudReference(text:passage.quote, scope:"selection", page:book.isPDF ? passage.page + 1 : nil,
                                         sourceStart:0, sourcePrefix:passage.preceding, sourceSuffix:passage.following, pilotCitation:true)
            if !book.isPDF, let span = passage.spans.first {
                if seenSources[book.id] == nil { seenSources[book.id] = try? String(contentsOf:Documents.directory(book.id).appending(path:"reader.txt"),encoding:.utf8) }
                if let text = seenSources[book.id] {
                    let offset = Documents.sections(text).prefix(span.page).reduce(0) { $0 + $1.utf16.count } + span.range.location
                    anchor.start = offset; anchor.end = offset + span.range.length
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

    func removeFromPhone(_ book:Book, db:NSManagedObjectContext) async throws {
        guard !removing else { throw ReadingError.message("正在移除另一本书。") }
        removing = true
        defer { removing = false }
        while running { try await Task.sleep(for:.milliseconds(100)) }
        let local = ShelfFiles.Local(id:book.id,pdf:book.isPDF)
        let hash = try await Task.detached { try ShelfFiles.contentID(local) }.value
        var excluded = Set(UserDefaults.standard.stringArray(forKey:ShelfFiles.excludedKey) ?? [])
        let query = NSFetchRequest<Discussion>(entityName:"Discussion")
        query.predicate = NSPredicate(format:"bookID == %@",book.id as NSUUID)
        let chats = try db.fetch(query)
        let fm = FileManager.default, dir = Documents.directory(book.id)
        let trash = dir.deletingLastPathComponent().appending(path:".remove-" + book.id.uuidString)
        try fm.moveItem(at:dir,to:trash)
        let old = Array(excluded)
        excluded.insert(hash)
        UserDefaults.standard.set(Array(excluded), forKey:ShelfFiles.excludedKey)
        do {
            for chat in chats { db.delete(chat) }
            db.delete(book)
            try db.save()
        } catch {
            db.rollback()
            try fm.moveItem(at:trash,to:dir)
            UserDefaults.standard.set(old, forKey:ShelfFiles.excludedKey)
            throw error
        }
        try fm.removeItem(at:trash)
        seenSources[local.id] = nil
    }
}

struct CloudShelfSection: View {
    @ObservedObject var shelf: CloudShelf
    @Environment(\.managedObjectContext) private var db
    @State private var choosing = false
    var body: some View {
        Section("iCloud 云盘 · 书架同步") {
            Button(shelf.connected ? "更换书架目录" : "选择书架目录") { choosing = true }
            if shelf.connected {
                Button(shelf.running ? "正在同步…" : "立即检查") { Task { await shelf.refresh(db) } }.disabled(shelf.running)
                Text(shelf.status).font(.footnote)
            } else {
                Text("选择一次云盘中的「阅读助理同步试点」文件夹，即可自动接收 Mac 文章、书籍和相关讨论。").font(.footnote)
            }
        }
        .fileImporter(isPresented:$choosing,allowedContentTypes:[.folder]) { result in
            Task {
                do { try await shelf.connect(result.get()); await shelf.refresh(db) }
                catch { shelf.status = error.localizedDescription }
            }
        }
        if !shelf.connected && shelf.status.contains("请") { Text(shelf.status).font(.footnote) }
    }
}
