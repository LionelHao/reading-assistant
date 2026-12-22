import Foundation

struct PersonalRAG: Codable, Equatable {
    enum Mode: String, Codable { case local, automatic, remote, workspace }
    enum Ranking: String, Codable { case keyword, semantic, hybrid, deep }

    var mode: Mode = .local
    var ranking: Ranking = .hybrid
    var address = ""
    var token = ""
    var approvedModelURL: String?

    static let account = "personal-rag-v1"
    static func load() throws -> Self { try Credentials.loadItem(account) ?? Self() }

    func validated() throws -> Self {
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parts = URLComponents(string: address), parts.scheme == "https",
              let host = parts.host?.lowercased(), parts.percentEncodedHost == parts.host,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              ["", "/"].contains(parts.percentEncodedPath), let url = parts.url,
              url.absoluteString == address, (1...65535).contains(parts.port ?? 443),
              Self.privateHost(host) else {
            throw ReadingError.message("请输入 HTTPS 私网根地址，可使用局域网 IP、.local 或 .ts.net 域名。")
        }
        let key = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard key.utf8.count == 43, key.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else {
            throw ReadingError.message("请填写此服务签发的设备令牌。")
        }
        var result = self
        result.address = "https://" + host + (parts.port.map { ":\($0)" } ?? "")
        result.token = key
        return result
    }

    private static func privateHost(_ host: String) -> Bool {
        let parts = host.components(separatedBy: ".")
        if host.hasSuffix(".ts.net") || host.hasSuffix(".local") {
            return host.utf8.count <= 253 && parts.allSatisfy { label in
                label.utf8.count <= 63 && label.range(of: #"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$"#,
                                                      options: .regularExpression) != nil
            }
        }
        let ip = parts.compactMap(UInt8.init)
        guard ip.count == 4, ip.map({ String($0) }) == parts else { return false }
        return ip[0] == 10 || (ip[0] == 192 && ip[1] == 168) ||
            (ip[0] == 172 && (16...31).contains(ip[1])) || (ip[0] == 100 && (64...127).contains(ip[1]))
    }
}

enum PersonalRAGError: LocalizedError {
    case unreachable, denied, stale, invalid, busy, unavailable, noConsent, revoked

    var errorDescription: String? {
        switch self {
        case .unreachable: return "无法连接个人检索服务或等待超时，请检查 Mac 和私网。"
        case .denied: return "设备或资料未获授权。已停止本次提问，请在 Mac 上核对权限。"
        case .stale: return "检索版本已变化，请先更新索引或同步书架。"
        case .invalid: return "服务地址、证书或返回内容无法核实。已停止本次提问。"
        case .busy: return "个人检索服务繁忙，请稍后重试。"
        case .unavailable: return "检索服务或本机模型暂不可用。"
        case .noConsent: return "需在个人检索设置中允许把远程摘录交给当前模型。"
        case .revoked: return "资料或设备权限发生变化。请在确认授权后重新提问。"
        }
    }
}

struct PersonalRAGClient {
    struct Status: Decodable {
        enum State: String, Decodable { case ready, stale, unavailable }
        let version: Int
        let capabilities: [String]
        let state: State
        let indexedAt: String?
    }

    struct Query: Codable {
        let requestId: String
        let query, scope: String
        let currentDocument: String?
        let mode: PersonalRAG.Ranking
        let limit: Int
        let exclude: [String]?
    }

    struct Collections: Decodable {
        struct Book: Decodable {
            let id, title, kind: String
        }
        let version: Int
        let books: [Book]
        let projects: [String]
    }

    struct Result: Decodable {
        let version: Int
        let requestId: String
        let evidence: [Evidence]
        let degraded: [String]
        let indexedAt: String?
        let elapsedMs: Double
    }

    struct Evidence: Decodable {
        let id, kind, title, text, version, method: String
        let document, sectionPath, path, locator, url: String?
        let page, start, end, sourceStart, sourceEnd: Int?

        func reference(for request: Query, catalog: MobileCatalog) throws -> CloudReference {
            try reference(for: request, format: { catalog.excluded.contains($0) ? nil : catalog.formats[$0] },
                          allowsProject: { _ in catalog.projectDigest != nil })
        }

        func reference(for request: Query, format: (String) -> String?,
                       allowsProject: (String) -> Bool) throws -> CloudReference {
            guard Self.digest(id), !title.isEmpty, title.utf16.count <= 4096, !text.isEmpty,
                  text.utf16.count <= 10_000, ["keyword", "semantic", "hybrid", "deep", "keyword+rerank"].contains(method),
                  (sectionPath?.utf16.count ?? 0) <= 2048 else { throw PersonalRAGError.invalid }
            var row = CloudReference(title: title, kind: kind, text: text, evidenceID: id,
                                     version: version, method: method, sectionPath: sectionPath)
            switch kind {
            case "library":
                guard let document, Self.digest(document), version == document,
                      let format = format(document),
                      request.scope != "projects",
                      request.scope != "current" || document == request.currentDocument,
                      request.scope != "other" || document != request.currentDocument,
                      path == nil, url == nil, locator == nil,
                      format == "pdf" ? (1...1_000_000).contains(page ?? 0) : page == nil
                else { throw PersonalRAGError.invalid }
                row.document = document
                row.page = page
                if let offset = start ?? sourceStart {
                    guard (0...1_000_000_000).contains(offset),
                          (end ?? sourceEnd) == offset + text.utf16.count,
                          start == nil || sourceStart == nil || start == sourceStart,
                          end == nil || sourceEnd == nil || end == sourceEnd else { throw PersonalRAGError.invalid }
                    row.start = offset
                    row.end = offset + text.utf16.count
                    row.sourceStart = offset
                } else if end != nil || sourceEnd != nil { throw PersonalRAGError.invalid }
            case "project":
                guard request.scope == "projects" || request.scope == "all",
                      document == nil, page == nil,
                      start == nil, end == nil, sourceStart == nil, sourceEnd == nil,
                      Self.digest(version, length: 40), let path, let locator, let url,
                      MobileProjectTransfer.valid(path: path, locator: locator, url: url, revision: version),
                      allowsProject(path.components(separatedBy: "/")[1])
                else { throw PersonalRAGError.invalid }
                row.path = path
                row.locator = locator
                row.url = url
            default: throw PersonalRAGError.invalid
            }
            return row
        }

        static func digest(_ value: String, length: Int = 64) -> Bool {
            value.utf8.count == length && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        }
    }

    typealias Transport = (URLRequest) async throws -> (Int, Data)
    let settings: PersonalRAG
    let transport: Transport

    init(_ settings: PersonalRAG, transport: @escaping Transport = fetch) throws {
        self.settings = try settings.validated()
        self.transport = transport
    }

    func status() async throws -> Status {
        let result: Status = try await send("status", timeout: 4)
        guard result.version == 1, result.capabilities.count <= 32,
              result.capabilities.allSatisfy({ ["keyword", "semantic", "hybrid", "deep", "projects"].contains($0) }),
              result.indexedAt.map({ ShelfFiles.date($0) != nil }) ?? true else { throw PersonalRAGError.invalid }
        return result
    }

    func collections() async throws -> Collections {
        let result: Collections = try await send("collections", timeout: 6)
        guard result.version == 1, result.books.count <= 2048, result.projects.count <= 256,
              Set(result.books.map(\.id)).count == result.books.count,
              Set(result.projects).count == result.projects.count,
              result.books.allSatisfy({ Evidence.digest($0.id) && ["pdf", "txt", "web", "epub"].contains($0.kind)
                  && !$0.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.title.utf16.count <= 2048 }),
              result.projects.allSatisfy({ name in
                  !name.isEmpty && name.utf16.count <= 255 && !name.hasPrefix(".") &&
                  name == name.trimmingCharacters(in: .whitespacesAndNewlines) &&
                  !name.contains("/") && !name.contains("\\") &&
                  !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
              }) else { throw PersonalRAGError.invalid }
        return result
    }

    func search(_ query: Query) async throws -> Result {
        let timeout: TimeInterval = query.mode == .deep ? 50 : 6
        let result: Result = try await send("search", body: JSONEncoder().encode(query), timeout: timeout)
        guard result.version == 1, result.requestId == query.requestId, result.evidence.count <= query.limit,
              Set(result.evidence.map(\.id)).count == result.evidence.count,
              result.elapsedMs.isFinite, (0...120_000).contains(result.elapsedMs), result.degraded.count <= 32,
              result.indexedAt.map({ ShelfFiles.date($0) != nil }) ?? true else { throw PersonalRAGError.invalid }
        return result
    }

    private struct Failure: Decodable {
        struct Details: Decodable { let code: String }
        let error: Details
    }

    private func send<T: Decodable>(_ route: String, body: Data? = nil, timeout: TimeInterval) async throws -> T {
        try Task.checkCancellation()
        guard let url = URL(string: settings.address + "/v1/" + route) else { throw PersonalRAGError.invalid }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.setValue("Bearer " + settings.token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        do {
            let (code, bytes) = try await transport(request)
            try Task.checkCancellation()
            guard bytes.count <= Self.byteLimit else { throw PersonalRAGError.invalid }
            switch code {
            case 200: return try JSONDecoder().decode(T.self, from: bytes)
            case 401, 403: throw PersonalRAGError.denied
            case 409: throw PersonalRAGError.stale
            case 429: throw PersonalRAGError.busy
            case 499: throw CancellationError()
            case 503: throw PersonalRAGError.unavailable
            case 504 where try JSONDecoder().decode(Failure.self, from: bytes).error.code == "timeout":
                throw PersonalRAGError.unreachable
            default: throw PersonalRAGError.invalid
            }
        } catch let error as URLError {
            try Task.checkCancellation()
            switch error.code {
            case .cancelled: throw CancellationError()
            case .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .timedOut:
                throw PersonalRAGError.unreachable
            default: throw PersonalRAGError.invalid
            }
        } catch is DecodingError { throw PersonalRAGError.invalid }
    }

    private static let byteLimit = 512 * 1024

    static func fetch(_ request: URLRequest) async throws -> (Int, Data) {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = request.timeoutInterval
        let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (stream, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, response.url == request.url else { throw PersonalRAGError.invalid }
        // A later read timeout must not convert an explicit denial into offline access.
        guard [200, 504].contains(http.statusCode) else { return (http.statusCode, Data()) }
        guard response.mimeType == "application/json", response.expectedContentLength <= byteLimit else {
            throw PersonalRAGError.invalid
        }
        var bytes = Data()
        for try await byte in stream {
            guard bytes.count < byteLimit else { throw PersonalRAGError.invalid }
            bytes.append(byte)
        }
        return (http.statusCode, bytes)
    }
}
