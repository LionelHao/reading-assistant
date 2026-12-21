import Foundation

// A user-initiated search has no anchor, model, saved conversation or sync event.
// Fetch the current device grant for this request only, even without iCloud.
struct KnowledgeSearch {
    enum Scope: String, CaseIterable {
        case all, shelf, projects, current

        var title: String {
            switch self {
            case .all: "全部"
            case .shelf: "书架"
            case .projects: "项目"
            case .current: "指定书"
            }
        }
    }

    struct Result {
        let scope: Scope
        let sources: [CloudReference]
        let degraded: [String]
        let serviceMS, totalMS: Double
    }

    var settings: () throws -> PersonalRAG = PersonalRAG.load
    var transport: PersonalRAGClient.Transport = PersonalRAGClient.fetch
    var defaults = UserDefaults.standard
    var script: URL?

    func search(_ input: String, scope requested: Scope, document: String? = nil) async throws -> Result {
        try Task.checkCancellation()
        let query = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty, query.utf16.count <= 500 else {
            throw ReadingError.message("请输入 1 至 500 个字符。")
        }
        let config = try settings()
        guard config.mode != .local else {
            throw ReadingError.message("请先在个人检索服务中选择共用工作区、自动或仅远程。")
        }
        let started = ProcessInfo.processInfo.systemUptime
        var scope = requested
        if let limit = try OfflineRAG.searchBoundary(query, script: script) {
            guard let boundary = Scope(rawValue: limit) else {
                throw ReadingError.message("仅解释选段时，请回到阅读页选择原文。")
            }
            if scope == .all && boundary != .current { scope = boundary }
            guard scope == boundary || (scope == .current && boundary == .shelf) else {
                throw ReadingError.message("检索范围与输入中的限制不一致，请调整范围。")
            }
        }
        let local = try MobileCatalog.load(defaults: defaults)
        if scope == .current {
            guard let document, PersonalRAGClient.Evidence.digest(document),
                  local.formats[document] != nil, local.permitsLocal(document) else {
                throw PersonalRAGError.denied
            }
        }
        func recheck() throws {
            try Task.checkCancellation()
            guard try settings() == config, try MobileCatalog.load(defaults: defaults) == local else {
                throw PersonalRAGError.revoked
            }
        }
        let client = try PersonalRAGClient(config) { request in
            let reply = try await transport(request)
            // A forbidden individual search may concern only its scope. A
            // device rejection also pauses the discussion's automatic fallback.
            if reply.0 == 401 || (reply.0 == 403 && request.url?.path == "/v1/collections") {
                try await MobileRetrieval.recordDeviceDenial(config, saved: settings, defaults: defaults)
            }
            return reply
        }
        let catalog = try await client.collections()
        try recheck()
        let permitted = catalog.books.filter { local.permitsLocal($0.id) }
        if scope == .all {
            if catalog.projects.isEmpty { scope = .shelf }
            else if permitted.isEmpty { scope = .projects }
        }
        let books = permitted.filter { scope != .current || $0.id == document }
        guard (scope == .projects || !books.isEmpty),
              (scope == .shelf || scope == .current || !catalog.projects.isEmpty) else {
            throw PersonalRAGError.denied
        }

        // Only send excluded IDs which the service already disclosed to this device.
        let excluded: [String] = scope == .shelf || scope == .all
            ? catalog.books.compactMap { local.permitsLocal($0.id) ? nil : $0.id } : []
        guard excluded.count <= 128 else { throw PersonalRAGError.revoked }
        let (bookIDs, projects) = try OfflineRAG.searchGrants(query, scope: scope.rawValue, books: books,
                                                              projects: catalog.projects, script: script)
        let byID = Dictionary(uniqueKeysWithValues: books.filter { bookIDs.contains($0.id) }.map { ($0.id, $0) })
        let request = PersonalRAGClient.Query(requestId: UUID().uuidString.lowercased(), query: query,
            scope: scope.rawValue, currentDocument: scope == .current ? document : nil,
            mode: config.ranking, limit: 7, exclude: excluded.isEmpty ? nil : excluded)
        try recheck()
        let response = try await client.search(request)
        guard Set(response.degraded).count == response.degraded.count,
              response.degraded.allSatisfy({ ["model_unavailable", "reranker_unavailable", "index_stale"].contains($0) })
        else { throw PersonalRAGError.invalid }
        let sources = try response.evidence.enumerated().map { offset, evidence in
            try Task.checkCancellation()
            var source = try evidence.reference(for: request, format: { id in
                guard let book = byID[id], book.title == evidence.title,
                      local.formats[id] == nil || local.formats[id] == book.kind else { return nil }
                return book.kind
            }, allowsProject: projects.contains)
            source.number = offset + 1
            return source
        }
        try recheck()
        return Result(scope: scope, sources: sources, degraded: response.degraded,
                      serviceMS: response.elapsedMs, totalMS: (ProcessInfo.processInfo.systemUptime - started) * 1000)
    }
}
