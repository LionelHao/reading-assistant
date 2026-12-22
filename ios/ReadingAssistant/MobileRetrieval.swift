import Foundation
import CryptoKit

// A project answer can quote an older snapshot. The URL pins its revision.
// Validate the exact saved material against this exchange before transferring it.
struct MobileProjectTransfer {
    private struct Snapshot: Decodable {
        let revision: String
        let rows: [CloudReference]
    }
    let digest: String
    private let revision: String
    private let byPath: [String: [CloudReference]]

    init(file: URL, digest: String) throws {
        guard let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 128 * 1024 * 1024
        else { throw PersonalRAGError.stale }
        let data = try Data(contentsOf: file, options: .mappedIfSafe)
        guard SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == digest
        else { throw PersonalRAGError.stale }
        let snapshot = try JSONDecoder().decode(Snapshot.self, from: data)
        guard PersonalRAGClient.Evidence.digest(snapshot.revision, length: 40) else { throw PersonalRAGError.stale }
        self.digest = digest
        revision = snapshot.revision
        byPath = Dictionary(grouping: snapshot.rows, by: { $0.path ?? "" })
    }

    func includes(_ source: CloudReference) -> Bool {
        guard source.version == nil || source.version == revision,
              let path = source.path, let locator = source.locator, let url = source.url,
              Self.valid(path: path, locator: locator, url: url, revision: revision),
              source.text?.isEmpty == false, source.title?.isEmpty == false,
              source.document == nil, source.sourcePrefix == nil, source.sourceSuffix == nil else { return false }
        return byPath[path]?.contains { row in
            row.kind == "project" && row.text == source.text && row.title == source.title &&
            row.locator == locator && row.url == url
        } == true
    }

    static func valid(path: String, locator: String, url: String, revision: String) -> Bool {
        let parts = path.components(separatedBy: "/")
        let privateNames = ["讨论","观点","个人观点","日记","收件箱","daily","00-inbox","个人作品","写作草稿","草稿","思想回顾","长期问题"]
        guard parts.count >= 3, parts[0] == "10-Projects", path.utf16.count <= 4096, !path.contains("\\"),
              !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              parts.allSatisfy({ !$0.isEmpty && !$0.hasPrefix(".") && !privateNames.contains($0.lowercased()) }),
              !locator.isEmpty, locator.utf8.count <= 512,
              !locator.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              let link = URLComponents(string: url), link.scheme == "https", link.host == "github.com",
              link.user == nil, link.password == nil, link.port == nil, link.query == nil,
              link.path == "/LionelHao/dev-brain/blob/" + revision + "/" + path else { return false }
        if path.hasSuffix(".md") {
            return link.fragment == locator &&
                locator.range(of: #"^L[1-9][0-9]*(-L[1-9][0-9]*)?$"#, options: .regularExpression) != nil
        }
        return parts.count == 3 && parts[2] == parts[1] + "-蓝图.html" && locator.first == "/" && link.fragment == nil
    }
}

// cloud-id is a content hash, also computed for independent imports. Authorize
// remote requests using the most recent catalog, never the presence of that file.
struct MobileCatalog: Codable, Equatable {
    var formats = [String: String]()
    var excluded = Set<String>()
    var projectDigest: String?
    private var known = Set<String>()
    private var received = false
    private static let key = "personal-rag.catalog-v1"

    init() {}

    init(manifest: ShelfFiles.Catalog, blocked: Set<String>) {
        received = true
        excluded = blocked.filter { PersonalRAGClient.Evidence.digest($0) }
        for item in manifest.books where item.valid || item.validEpub {
            known.insert(item.id)
            if !excluded.contains(item.id) { formats[item.id] = item.kind }
        }
        if let digest = manifest.projects, PersonalRAGClient.Evidence.digest(digest) { projectDigest = digest }
    }

    func save(defaults: UserDefaults = .standard) throws {
        var updated = self
        if let data = defaults.data(forKey: Self.key) {
            let previous = try JSONDecoder().decode(Self.self, from: data)
            updated.known.formUnion(previous.known)
            if updated == previous { return }
        }
        defaults.set(try JSONEncoder().encode(updated), forKey: Self.key)
    }

    static func load(defaults: UserDefaults = .standard) throws -> Self {
        var result = try defaults.data(forKey: key).map { try JSONDecoder().decode(Self.self, from: $0) } ?? Self()
        for id in defaults.stringArray(forKey: ShelfFiles.excludedKey) ?? [] {
            result.formats.removeValue(forKey: id)
            result.excluded.insert(id)
        }
        return result
    }

    func permitsLocal(_ document: String) -> Bool {
        !excluded.contains(document) && (!known.contains(document) || formats[document] != nil)
    }

    func permitsProjects(_ file: URL) -> Bool {
        guard received else { return true }
        guard let projectDigest else { return false }
        return (try? String(contentsOf: file.appendingPathExtension("sha256"), encoding: .utf8)) == projectDigest
    }

    func canTransfer(_ sources: [CloudReference], projects: MobileProjectTransfer? = nil) -> Bool {
        sources.allSatisfy { source in
            if source.evidenceID != nil { return false }
            switch source.kind {
            case "library": return source.document.map { formats[$0] != nil } ?? true
            case "project": return projects?.digest == projectDigest && projects?.includes(source) == true
            case "web": return true
            default: return false
            }
        }
    }

    // An independent import may never have appeared in the Mac catalog.
    // Do not disclose those hashes as exclusions when talking to the server.
    var remoteExclusions: [String] { excluded.intersection(known).sorted() }
}

struct MobileRetrieval {
    enum Route: String { case local = "本地检索", fallback = "服务无法连接，已用本地资料", remote = "个人检索服务" }
    struct Outcome {
        let context: OfflineRAG.AnswerContext
        let route: Route
        let localOnly: Bool
        var degraded = false
        var serviceMS: Double?
        var roundtripMS: Double?

        var label: String {
            var value = route.rawValue
            if let serviceMS, let roundtripMS {
                value += " · 检索 \(Int(serviceMS)) ms · 网络及处理约 \(Int(max(0, roundtripMS - serviceMS))) ms"
                if degraded { value += " · 部分能力不可用" }
            }
            if localOnly { value += " · 仅存本机" }
            return value
        }
    }

    let settings: PersonalRAG
    let modelURL: String
    var transport: PersonalRAGClient.Transport = PersonalRAGClient.fetch
    var defaults = UserDefaults.standard
    var script: URL?
    var projects = OfflineRAG.projects
    private static let blocked = "personal-rag.fallback-suspended-v1"
    private static let deviceBlocked = "personal-rag.device-suspended-v1"

    struct Suspension {
        let device, access: Bool
        var active: Bool { device || access }
    }

    static func suspension(defaults: UserDefaults = .standard) -> Suspension {
        Suspension(device: defaults.bool(forKey: deviceBlocked),
                   access: !(defaults.stringArray(forKey: blocked) ?? []).isEmpty)
    }

    @MainActor static func recordDeviceDenial(_ tested: PersonalRAG, saved: () throws -> PersonalRAG,
                                              defaults: UserDefaults) throws {
        let device = try saved()
        if device.address == tested.address && device.token == tested.token {
            defaults.set(true, forKey: deviceBlocked)
        }
    }

    // Drafts can test connectivity. Only the saved endpoint and credential
    // can change the device gate, independently of any denied searches.
    @MainActor static func testConnection(_ draft: PersonalRAG,
        saved: () throws -> PersonalRAG = PersonalRAG.load, defaults: UserDefaults = .standard,
        transport: @escaping PersonalRAGClient.Transport = PersonalRAGClient.fetch
    ) async throws -> PersonalRAGClient.Status {
        let client = try PersonalRAGClient(draft, transport: transport)
        func matchesSavedDevice() throws -> Bool {
            let device = try saved()
            return device.address == client.settings.address && device.token == client.settings.token
        }
        let testingSavedDevice = try matchesSavedDevice()
        do {
            let status = try await client.status()
            try Task.checkCancellation()
            if testingSavedDevice, status.state == .ready, try matchesSavedDevice() {
                defaults.set(false, forKey: deviceBlocked)
            }
            return status
        } catch PersonalRAGError.denied {
            if testingSavedDevice {
                try recordDeviceDenial(client.settings, saved: saved, defaults: defaults)
            }
            throw PersonalRAGError.denied
        }
    }

    // Another title in the same scope cannot restore a revoked request.
    // Preserve a comparison digest, not the question, token or title.
    @MainActor private func updateSuspension(_ query: PersonalRAGClient.Query, denied: Bool) {
        var scopes = Set(defaults.stringArray(forKey: Self.blocked) ?? [])
        let input = [query.currentDocument ?? "", query.scope, query.query].joined(separator: "\0")
        let key = Data(SHA256.hash(data: Data(input.utf8))).base64EncodedString()
        if denied { scopes.insert(key) } else { scopes.remove(key) }
        defaults.set(Array(scopes), forKey: Self.blocked)
    }

    func prepare(question: String, origin: OfflineRAG.LocalBook, passage: Passage,
                 books: [OfflineRAG.LocalBook], selectionOnly: Bool = false) async throws -> Outcome {
        try Task.checkCancellation()
        let scope = selectionOnly ? "selection" : try OfflineRAG.scope(question, script: script)
        let catalog = try MobileCatalog.load(defaults: defaults)
        let current = try ShelfFiles.contentID(.init(id: origin.id, pdf: origin.pdf))
        guard catalog.permitsLocal(current) else { throw PersonalRAGError.revoked }

        func local(_ route: Route) throws -> Outcome {
            try Task.checkCancellation()
            let permitted = try books.filter { book in
                if scope == "selection" || scope == "projects" { return false }
                if scope == "current" && book.id != origin.id || scope == "other" && book.id == origin.id { return false }
                let id = try ShelfFiles.contentID(.init(id: book.id, pdf: book.pdf))
                return catalog.permitsLocal(id)
            }
            let context = try OfflineRAG.prepare(question: question, origin: origin, passage: passage,
                                                 books: permitted, script: script, projectFile: projects,
                                                 allowProjects: scope != "selection" && catalog.permitsProjects(projects),
                                                 selectionOnly: selectionOnly)
            try Task.checkCancellation()
            guard try MobileCatalog.load(defaults: defaults) == catalog else { throw PersonalRAGError.revoked }
            if route == .fallback && Self.suspension(defaults: defaults).active { throw PersonalRAGError.revoked }
            let privateSources = context.sources.contains { $0.kind == "library" && $0.document != current &&
                $0.document.map { catalog.formats[$0] == nil } == true }
            return Outcome(context: context, route: route, localOnly: selectionOnly || privateSources)
        }

        guard settings.mode != .local, scope != "selection" else {
            return try local(.local)
        }
        guard catalog.formats[current] != nil else {
            // Deterministic IDs are assigned when downloading through iCloud.
            // An older synced install needs one catalog refresh before first use.
            guard PersonalRAGClient.Evidence.digest(current), origin.id != ShelfFiles.syncUUID(current) else {
                throw ReadingError.message("请先在设置中检查一次 iCloud 书架，确认当前资料仍可查阅。")
            }
            return try local(.local)
        }
        guard !modelURL.isEmpty, settings.approvedModelURL == modelURL else { throw PersonalRAGError.noConsent }
        guard !question.isEmpty, question.utf16.count <= 500 else {
            throw ReadingError.message("远程检索的问题限 500 个字符，请缩短问题。")
        }
        if scope == "projects" || scope == "all" {
            guard catalog.projectDigest != nil else { throw PersonalRAGError.denied }
        }
        let exclusions = catalog.remoteExclusions
        guard exclusions.count <= 128 else { throw PersonalRAGError.revoked }
        let query = PersonalRAGClient.Query(requestId: UUID().uuidString.lowercased(), query: question,
            scope: scope, currentDocument: current, mode: settings.ranking,
            limit: scope == "current" || scope == "all" ? 6 : 7, exclude: exclusions.isEmpty ? nil : exclusions)
        let client = try PersonalRAGClient(settings, transport: transport)
        let start = ProcessInfo.processInfo.systemUptime
        let result: PersonalRAGClient.Result
        do {
            result = try await client.search(query)
        } catch PersonalRAGError.unreachable where settings.mode == .automatic {
            try Task.checkCancellation()
            guard !Self.suspension(defaults: defaults).active,
                  try MobileCatalog.load(defaults: defaults) == catalog else { throw PersonalRAGError.revoked }
            return try local(.fallback)
        } catch let reason as PersonalRAGError {
            if reason == .denied || reason == .stale { await updateSuspension(query, denied: true) }
            throw reason
        }
        let elapsed = (ProcessInfo.processInfo.systemUptime - start) * 1000
        try Task.checkCancellation()
        let sources = try result.evidence.map { try $0.reference(for: query, catalog: catalog) }
        let context = try OfflineRAG.prepare(question: question, origin: origin, passage: passage,
                                             books: [], script: script, remote: sources, formats: catalog.formats)
        try Task.checkCancellation()
        guard try MobileCatalog.load(defaults: defaults) == catalog else { throw PersonalRAGError.revoked }
        await updateSuspension(query, denied: false)
        try Task.checkCancellation()
        return Outcome(context: context, route: .remote, localOnly: true, degraded: !result.degraded.isEmpty,
                       serviceMS: result.elapsedMs, roundtripMS: elapsed)
    }
}
