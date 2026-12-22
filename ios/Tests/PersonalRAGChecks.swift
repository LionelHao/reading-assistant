import Foundation
import CryptoKit

extension ReaderChecks {
    @MainActor private static func loopback(_ first: ShelfFiles.Changes, _ origin: OfflineRAG.LocalBook,
                                 _ books: [OfflineRAG.LocalBook], _ passage: Passage, _ projects: URL,
                                 defaults: UserDefaults, script: URL) async throws {
        struct Endpoint: Decodable { let port: UInt16; let token, personal: String }
        let endpoint = try JSONDecoder().decode(Endpoint.self, from: FileHandle.standardInput.readDataToEndOfFile())
        precondition(endpoint.port > 0)
        let model = "https://model.invalid"
        let settings = PersonalRAG(mode: .remote, ranking: .keyword, address: "https://fixture.local",
                                   token: endpoint.token, approvedModelURL: model)
        let local: PersonalRAGClient.Transport = { request in
            guard let path = request.url?.path, ["/v1/status", "/v1/collections", "/v1/search"].contains(path),
                  let url = URL(string: "http://127.0.0.1:\(endpoint.port)" + path) else {
                throw PersonalRAGError.invalid
            }
            var redirected = request
            redirected.url = url
            return try await PersonalRAGClient.fetch(redirected)
        }
        let personal = PersonalRAG(mode: .workspace, address: "https://fixture.local", token: endpoint.personal)
        let page = UUID()
        let send: @MainActor (String, [Any]) async throws -> Data = { method, args in
            try await WorkspaceClient.send(method, args, session: page, settings: { personal }) { request in
                guard request.url?.absoluteString == "https://fixture.local/v1/workspace",
                      let target = URL(string: "http://127.0.0.1:\(endpoint.port)/v1/workspace") else {
                    throw PersonalRAGError.invalid
                }
                var redirected = request
                redirected.url = target
                return try await WorkspaceTransfer().fetch(redirected)
            }
        }
        let shared = SharedDiscussion(document: ShelfFiles.cachedID(origin.id)!, current: { true }, call: send)
        let novel = first.downloads.first { $0.book.kind == "epub" }!
        let epubClient = SharedDiscussion(document: novel.book.id, current: { true }, call: send)
        let highlight = try await epubClient.create(["scope": "selection", "text": "清晨", "start": 0, "end": 2, "highlighted": true])
        let answer = try await epubClient.ask(highlight.id, question: "说一句问候。", partners: ["wenchuan"], exchange: false)
        let saved = try await epubClient.open(answer.id)
        precondition(saved.turns.count == 1 && saved.turns.first?.reply == "**问川**\n\n共用回复。" &&
                     saved.turns.first?.speeches?.first?.text == "共用回复。" && saved.anchor.text == "清晨")
        print("PASS EPUB shared highlight, companion reply and reopened session")
        let roster = try await shared.companions()
        precondition(roster.profiles.first?.name == "问川")
        let session = try await shared.create(["scope": "document"])
        let records = try await shared.history()
        precondition(records.first?.id == session.id)
        let reopened = try await shared.open(session.id)
        precondition(reopened.id == session.id && reopened.turns.isEmpty)
        let answered = try await shared.ask(session.id, question: "说一句问候。", partners: ["wenchuan"], exchange: false)
        guard let target = answered.rateable.first, answered.turns.count == 1,
              target.excerpt == "共用回复。" else { throw PersonalRAGError.invalid }
        let feedback = try await shared.quality(answered)
        let command = try feedback.command(target, rows: answered.rateable, rating: "有帮助",
                                           reasons: [], note: "合成标注", remove: false)
        let rated = try await shared.quality(answered, command: command)
        precondition(rated.revision == 1 && rated.entry(target.id)?.note == "合成标注")
        print("PASS Swift → Mac discussion with one simulated generation and a versioned quality rating")
        // The desktop already marked the EPUB. Add a reader sentence on the device,
        // send both once and leave a separate question for the desktop to resume.
        let markedBook = try await send("highlights:read", [])
        let initial = try JSONDecoder().decode(HighlightArchive.self, from: markedBook)
        guard let quote = initial.marks.first, quote.text == "云雀归巢",
              quote.sourceId == novel.book.id, let turn = answered.turns.first else { throw PersonalRAGError.invalid }
        let markID = UUID().uuidString.lowercased()
        let own: [String: Any] = ["kind": "mine", "sourceId": session.id, "turnId": turn.id,
                                  "id": markID, "title": "我的发言", "color": "green", "author": "我",
                                  "parts": [["text": "问候", "start": 3, "end": 5]]]
        let both = try await send("highlights:change", [["type": "mark", "mark": own]])
        let archive = try JSONDecoder().decode(HighlightArchive.self, from: both)
        precondition(archive.marks.count == 2)
        let questionID = UUID().uuidString.lowercased()
        var draft: [String: Any] = ["id": questionID, "question": "一起看这两处", "scope": "only",
                                    "route": "auto", "device": "iPhone",
                                    "refs": [["markId": quote.id], ["markId": markID]]]
        _ = try await send("highlights:change", [["type": "draft", "draft": draft]])
        draft["id"] = UUID().uuidString.lowercased()
        draft["question"] = "等回到桌面继续"
        draft["device"] = "iPad"
        _ = try await send("highlights:change", [["type": "draft", "draft": draft]])
        let mixedResult = try await send("highlights:ask", [["id": questionID, "revision": 1]])
        guard let object = try JSONSerialization.jsonObject(with: mixedResult) as? [String: Any],
              let sent = object["sentId"] as? String,
              let threads = object["threads"] as? [[String: Any]],
              let mixed = threads.first(where: { $0["id"] as? String == sent }),
              mixed["route"] as? String == "多来源讨论", mixed["private"] as? Bool == true,
              let turns = mixed["turns"] as? [[String: Any]], turns.first?["state"] as? String == "complete"
        else { throw PersonalRAGError.invalid }
        print("PASS 101 Swift and desktop share book and speech highlights, one private mixed question and an unsent draft")
        let work = try await send("writing:list", [])
        let vault = try await send("vault:open", [])
        precondition(String(decoding: work, as: UTF8.self).contains("items"))
        precondition(String(decoding: vault, as: UTF8.self).contains("合成个人库"))
        print("PASS Swift URLSession → personal service → desktop session, writing and vault")
        let status = try await PersonalRAGClient(settings, transport: local).status()
        precondition(status.state == .ready && status.capabilities.contains("keyword") && status.indexedAt != nil)
        let route = MobileRetrieval(settings: settings, modelURL: model, transport: local,
                                    defaults: defaults, script: script, projects: projects)
        let generator = ModelSettings(baseURL: model, key: "local-fixture-model")
        let stub = URLSessionConfiguration.ephemeral
        stub.protocolClasses = [LoopbackModel.self]
        for (question, kind) in [("哪些文章提到了石桥？", "web"), ("只看当前文档，第一段原文是什么？", "txt")] {
            let previous = LoopbackModel.generations
            var answer = ""
            let started = ProcessInfo.processInfo.systemUptime
            let result = try await route.prepare(question: question, origin: origin, passage: passage, books: books)
            let generation = ProcessInfo.processInfo.systemUptime
            try await ModelClient.stream(settings: generator, question: question, passage: passage,
                                         messages: result.context.messages, configuration: stub) { answer += $0 }
            let finished = ProcessInfo.processInfo.systemUptime
            let modelMS = (finished - generation) * 1000
            let totalMS = (finished - started) * 1000
            guard let serviceMS = result.serviceMS, let roundtripMS = result.roundtripMS else {
                throw ReadingError.message("缺少真实检索服务计时。")
            }
            // The server rounds elapsedMs to the nearest millisecond.
            precondition(serviceMS >= 0 && serviceMS <= roundtripMS + 0.5 && roundtripMS > 0)
            precondition(modelMS > 0 && totalMS >= roundtripMS + modelMS)
            guard let book = first.downloads.first(where: { $0.book.kind == kind }),
                  let hit = result.context.sources.first(where: { $0.evidenceID != nil }),
                  let quote = hit.text, let start = hit.start, let end = hit.end, let number = hit.number,
                  let located = ShelfFiles.locate(hit, local: book.id, pdf: false) else {
                throw ReadingError.message("未取得可定位的跨端引用。")
            }
            precondition(result.route == .remote && result.localOnly && hit.method == "keyword")
            precondition(hit.document == book.book.id && hit.version == book.book.id)
            precondition(end - start == quote.utf16.count && located.quote == quote)
            let original = try String(contentsOf: Documents.directory(book.id).appending(path: "reader.txt"), encoding: .utf8)
            precondition((original as NSString).substring(with: NSRange(location: start, length: end - start)) == quote)
            precondition(result.context.messages.last?["content"]?.contains(quote) == true)
            precondition(hit.number == (kind == "txt" ? 2 : 1))
            precondition(answer == "\(quote) [\(number)]" && LoopbackModel.generations == previous + 1)
            precondition(!result.context.messages.flatMap(\.values).contains { $0.contains(endpoint.token) })
            let times = String(format: "服务检索 %.1f ms · HTTP 往返 %.1f ms · 其中网络及处理约 %.1f ms · 客户端准备 %.1f ms · 模拟生成 %.1f ms · 共 %.1f ms",
                               serviceMS, roundtripMS, max(0, roundtripMS - serviceMS),
                               totalMS - roundtripMS - modelMS, modelMS, totalMS)
            print("PASS Node SQLite → Swift URLSession → JavaScriptCore → in-memory SSE \(kind) citation [\(number)] · \(times)")
        }
        let searchConfig = PersonalRAG(mode: .automatic, ranking: .keyword, address: settings.address,
                                      token: endpoint.token)
        let lookup = KnowledgeSearch(settings: { searchConfig }, transport: local, defaults: defaults, script: script)
        let generations = LoopbackModel.generations
        let novelHits = try await lookup.search("银杏叶", scope: .shelf)
        let hit = novelHits.sources.first { $0.document == novel.book.id }
        guard let hit, let location = ShelfFiles.locate(hit, local: novel.id, pdf: false),
              location.quote.contains("银杏叶") else { throw ReadingError.message("EPUB 检索定位失败") }
        print("PASS EPUB search from another book, version and location")
        let result = try await lookup.search("石桥", scope: .shelf)
        guard let web = first.downloads.first(where: { $0.book.kind == "web" }),
              let match = result.sources.first(where: { $0.document == web.book.id }),
              let passage = ShelfFiles.locate(match, local: web.id, pdf: false) else {
            throw ReadingError.message("独立检索未取得网页原文。")
        }
        precondition(match.evidenceID != nil && match.text == passage.quote && match.method == "keyword")
        precondition(result.scope == .shelf && LoopbackModel.generations == generations && SyntheticModel.calls == 0)
        print("PASS independent Node → Swift collections, shelf search and original location without model")
    }

    private static func knowledgeChecks(script: URL) async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = PersonalRAG(mode: .automatic, address: "https://fixture.local",
                                   token: String(repeating: "z", count: 43))
        let doc = String(repeating: "a", count: 64)
        let revision = String(repeating: "3", count: 40)
        let entry = ["id": doc, "kind": "txt", "title": "夜航"]
        let library: [String: Any] = ["kind": "library", "document": doc, "title": "夜航", "text": "合成航标",
            "start": 0, "end": 4, "version": doc, "id": String(repeating: "b", count: 64), "method": "keyword"]
        let path = "10-Projects/Test/route.md"
        let project: [String: Any] = ["kind": "project", "path": path, "title": "航标记录", "text": "合成摘录",
            "version": revision, "locator": "L3-L5", "id": String(repeating: "c", count: 64), "method": "keyword",
            "url": "https://github.com/LionelHao/dev-brain/blob/\(revision)/\(path)#L3-L5"]
        let never: PersonalRAGClient.Transport = { _ in fatalError("独立查阅不得自动发送") }
        func lookup(_ transport: @escaping PersonalRAGClient.Transport) -> KnowledgeSearch {
            KnowledgeSearch(settings: { settings }, transport: transport, defaults: defaults, script: script)
        }
        func service(_ scope: String, _ hits: [[String: Any]], books: [[String: String]]? = nil,
                     projects: [String] = ["Test"], current: String? = nil) -> PersonalRAGClient.Transport {
            { request in
                precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer " + settings.token)
                if request.url?.absoluteString == settings.address + "/v1/collections" {
                    precondition(request.httpMethod == "GET" && request.httpBody == nil)
                    let payload: [String: Any] = ["version": 1, "books": books ?? [entry], "projects": projects]
                    return (200, try JSONSerialization.data(withJSONObject: payload))
                }
                precondition(request.httpMethod == "POST" && request.url?.absoluteString == settings.address + "/v1/search")
                let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
                var keys: Set<String> = ["query", "scope", "mode", "limit", "requestId"]
                if current != nil { keys.insert("currentDocument") }
                precondition(Set(body.keys) == keys && body["scope"] as? String == scope)
                precondition(body["query"] as? String == "航标" && body["currentDocument"] as? String == current)
                let data: [String: Any] = ["version": 1, "requestId": body["requestId"] as! String,
                    "evidence": hits, "degraded": ["model_unavailable"], "elapsedMs": 5]
                return (200, try JSONSerialization.data(withJSONObject: data))
            }
        }
        let before = LoopbackModel.generations
        var disabled = lookup(never)
        disabled.settings = { PersonalRAG() }
        do { _ = try await disabled.search("航标", scope: .all); fatalError("未启用") }
        catch is ReadingError {}
        for text in [" \n", "只看选区", String(repeating: "文", count: 501)] {
            do { _ = try await lookup(never).search(text, scope: .all); fatalError("无效查询") }
            catch is ReadingError {}
        }
        do { _ = try await lookup(never).search("航标", scope: .current, document: doc); fatalError("独有书") }
        catch PersonalRAGError.denied {}

        let both = try await lookup(service("all", [library, project])).search(" 航标\n", scope: .all)
        precondition(both.sources.map(\.number) == [1, 2] && both.sources.first?.document == doc)
        precondition(both.sources.last?.path == path && both.sources.last?.version == revision)
        precondition(both.degraded == ["model_unavailable"] && both.serviceMS == 5 && both.totalMS > 0)
        let projects = try await lookup(service("projects", [project], books: [])).search("航标", scope: .projects)
        precondition(projects.sources.first?.locator == "L3-L5")
        let shelf = try await lookup(service("shelf", [library], projects: [])).search("航标", scope: .all)
        precondition(shelf.scope == .shelf && shelf.sources.first?.text == "合成航标")
        precondition(defaults.persistentDomain(forName: suite)?.isEmpty != false)

        for (status, atCatalog) in [(401, true), (403, true), (401, false), (403, false)] {
            let valid = service("shelf", [library])
            let rejected = lookup { request in
                if atCatalog || request.httpBody != nil { return (status, Data()) }
                return try await valid(request)
            }
            do { _ = try await rejected.search("航标", scope: .shelf); fatalError("设备或范围拒权") }
            catch PersonalRAGError.denied {}
            let paused = MobileRetrieval.suspension(defaults: defaults)
            precondition(paused.device == (status == 401 || atCatalog) && !paused.access)
            _ = try await MobileRetrieval.testConnection(settings, saved: { settings }, defaults: defaults) { _ in
                (200, Data(#"{"version":1,"state":"ready","capabilities":["keyword"]}"#.utf8))
            }
            precondition(!MobileRetrieval.suspension(defaults: defaults).active)
        }

        var wrongVersion = library
        wrongVersion["version"] = String(repeating: "1", count: 64)
        let invalid: [(KnowledgeSearch.Scope, PersonalRAGClient.Transport)] = [
            (.projects, service("projects", [library])), (.shelf, service("shelf", [project])),
            (.shelf, service("shelf", [wrongVersion])), (.shelf, service("shelf", [library], books: [entry, entry])),
            (.projects, service("projects", [project], projects: ["Other"]))
        ]
        for (scope, fake) in invalid {
            do {
                _ = try await lookup(fake).search("航标", scope: scope)
                fatalError("拒绝越权或版本不一致的证据")
            } catch PersonalRAGError.invalid {}
        }

        let book = CloudBook(id: doc, kind: "txt", title: "夜航", created: "", size: 1)
        try MobileCatalog(manifest: .init(version: 1, books: [book]), blocked: []).save(defaults: defaults)
        let one = lookup(service("current", [library], current: doc))
        let result = try await one.search("航标", scope: .current, document: doc)
        precondition(result.sources.first?.document == doc && result.scope == .current)
        do { _ = try await lookup { _ in throw URLError(.timedOut) }.search("航标", scope: .all); fatalError("静默回退") }
        catch PersonalRAGError.unreachable {}
        let ok = service("shelf", [library])
        let late = Task {
            try await lookup { request in
                if request.httpBody != nil { withUnsafeCurrentTask { $0?.cancel() } }
                return try await ok(request)
            }.search("航标", scope: .shelf)
        }
        do { _ = try await late.value; fatalError("迟到结果") }
        catch is CancellationError {}
        do {
            _ = try await lookup { request in
                if request.httpBody != nil { defaults.set([doc], forKey: ShelfFiles.excludedKey) }
                return try await ok(request)
            }.search("航标", scope: .shelf)
            fatalError("查阅时撤权")
        } catch PersonalRAGError.revoked {}
        precondition(LoopbackModel.generations == before && SyntheticModel.calls == 0)
        print("PASS independent search scopes, disabled/empty inputs, grants, cancellation and no model or history")
    }

    private static func projectTransfer(_ origin: OfflineRAG.LocalBook, directory: URL) throws {
        let folder = directory.appending(path: "project-sync")
        let root = folder.appending(path: "books-v1")
        let document = ShelfFiles.cachedID(origin.id)!
        let target = root.appending(path: document)
        let fm = FileManager.default
        try fm.createDirectory(at: target, withIntermediateDirectories: true)
        let file = directory.appending(path: "project-transfer.json")
        let sha = String(repeating: "d", count: 40)
        func source(_ path: String) -> CloudReference {
            let link = "https://github.com/LionelHao/dev-brain/blob/" + sha + "/" + path + "#L1-L3"
            return CloudReference(number: 1, title: "示例", kind: "project", url: link, text: "合法项目引用",
                                  path: path, locator: "L1-L3")
        }
        let current = source("10-Projects/Allowed/note.md")
        let transcript = source("10-Projects/Allowed/讨论/chat.md")
        let opinion = source("10-Projects/Allowed/观点/note.md")
        let missing = source("10-Projects/Allowed/removed.md")
        var changed = current
        changed.text = "旧原文"
        var moved = current
        moved.url = moved.url?.replacingOccurrences(of: sha, with: String(repeating: "1", count: 40))
        struct Snapshot: Encodable { let revision: String; let rows: [CloudReference] }
        let snapshot = try JSONEncoder().encode(Snapshot(revision: sha, rows: [current, transcript, opinion]))
        let digest = SHA256.hash(data: snapshot).map { String(format: "%02x", $0) }.joined()
        let book = CloudBook(id: document, kind: "txt", title: "测试", created: "", size: 1)
        let manifest = ShelfFiles.Catalog(version: 1, books: [book], projects: digest)
        try JSONEncoder().encode(manifest).write(to: root.appending(path: "catalog.json"))
        try snapshot.write(to: root.appending(path: "rag-v1.json"))
        func exchange(_ sources: [CloudReference]) throws -> ([Bool], [String]) {
            let events = sources.map { row in
                let id = UUID().uuidString.lowercased()
                let turn = CloudTurn(id: id, question: "问题", reply: "回答", state: "complete",
                                     createdAt: "", sources: [row])
                return CloudEvent(version: 1, document: document, session: id, author: "iphone",
                                  anchor: .init(text: "试验"), turn: turn, passage: nil)
            }
            let changes = try ShelfFiles.exchange(folder: folder, locals: [.init(id: origin.id, pdf: false)],
                                                 outgoing: [origin.id: events], known: [], excluded: [], projectFile: file)
            return (events.map { fm.fileExists(atPath: target.appending(path: $0.turn.id + ".json").path) }, changes.errors)
        }
        let (sent, errors) = try exchange([current, transcript, opinion, missing, changed, moved])
        precondition(errors.isEmpty && sent == [true, false, false, false, false, false])
        // A matching local stamp cannot vouch for tampered bytes.
        try Data("{}".utf8).write(to: file)
        let blocked = try exchange([current])
        precondition(blocked.0 == [false] && !blocked.1.isEmpty)
        print("PASS project sync checks current bytes, source text, revision, deletion and restricted folders")
    }

    @MainActor static func personalRAGChecks(_ first: ShelfFiles.Changes, _ origin: OfflineRAG.LocalBook,
                                            _ books: [OfflineRAG.LocalBook], _ passage: Passage,
                                            _ projects: URL, phone: UUID) async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let script = URL(fileURLWithPath: "../src/shared/reading-rag.cjs")
        try await knowledgeChecks(script: script)
        if ProcessInfo.processInfo.environment["READER_RAG_LOOPBACK"] == "1" {
            try first.access.save(defaults: defaults)
            try await loopback(first, origin, books, passage, projects, defaults: defaults, script: script)
        }
        try projectTransfer(origin, directory: projects.deletingLastPathComponent())
        let model = ModelSettings(baseURL: "https://model.invalid", key: "local-fixture-model")
        let token = String(repeating: "x", count: 43)
        let config = PersonalRAG(mode: .automatic, address: "https://mac.home.ts.net:7843", token: token,
                                 approvedModelURL: model.baseURL)
        precondition(PersonalRAG().mode == .local)
        for host in ["192.168.1.4", "172.19.1.5", "10.9.0.1", "100.64.0.4", "mac.local", "mac.home.ts.net"] {
            var setting = config
            setting.address = "https://" + host + ":7843/"
            precondition((try? setting.validated())?.address == "https://" + host + ":7843")
        }
        for address in ["https://example.com", "http://mac.local", "https://192.168.1.1:0", "https://8.8.8.8",
                        "https://x@mac.local", "https://mac.local/path", "https://mac.local?token=secret",
                        "https://mac.ts.net.evil.org", "https://mac.local./", "https://192.168.000.5"] {
            var setting = config
            setting.address = address
            precondition((try? setting.validated()) == nil)
        }
        let status = try await PersonalRAGClient(config) { request in
            precondition(request.url?.path == "/v1/status" && request.httpBody == nil)
            precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer " + token)
            return (200, Data(#"{"version":1,"state":"ready","capabilities":["hybrid"],"indexedAt":"2026-12-20T00:00:00Z"}"#.utf8))
        }.status()
        precondition(status.capabilities == ["hybrid"] && status.state == .ready)

        let current = ShelfFiles.cachedID(origin.id)!
        let missed = String(repeating: "c", count: 64)
        var catalog = first.access
        catalog.formats[missed] = "txt"
        try catalog.save(defaults: defaults)
        let remoteText = "REMOTE-CITATION"
        let library: [String: Any] = ["id": String(repeating: "f", count: 64), "version": missed, "document": missed,
            "kind": "library", "title": "未下载的书", "text": remoteText, "start": 12, "end": 12 + remoteText.utf16.count,
            "method": "hybrid", "messages": ["POISON"]]
        func reply(_ request: URLRequest, _ rows: [[String: Any]]) throws -> (Int, Data) {
            precondition(request.url?.absoluteString == config.address + "/v1/search")
            precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer " + token)
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            precondition(Set(body.keys).isSubset(of: ["requestId","scope","query","mode","limit","exclude","currentDocument"]))
            precondition(body["currentDocument"] as? String == current)
            precondition(body["mode"] as? String == "hybrid")
            let data: [String: Any] = ["version": 1, "requestId": body["requestId"] as! String, "evidence": rows,
                                      "degraded": [], "indexedAt": NSNull(), "elapsedMs": 2, "messages": ["POISON"]]
            return (200, try JSONSerialization.data(withJSONObject: data))
        }
        func ask(_ question: String, _ config: PersonalRAG, book: OfflineRAG.LocalBook? = nil,
                 _ send: @escaping PersonalRAGClient.Transport) async throws -> MobileRetrieval.Outcome {
            let route = MobileRetrieval(settings: config, modelURL: model.baseURL, transport: send,
                                        defaults: defaults, script: script, projects: projects)
            return try await route.prepare(question: question, origin: book ?? origin, passage: passage,
                                           books: book.map { [$0] } ?? books)
        }
        let never: PersonalRAGClient.Transport = { _ in fatalError("禁止向服务发送请求") }
        let question = "在书架和项目知识库里核实内容"
        var limited = passage
        limited.preceding = "私人上文哨兵"
        limited.following = "私人下文哨兵"
        let strictRoute = MobileRetrieval(settings: config, modelURL: model.baseURL, transport: never,
                                          defaults: defaults, script: script, projects: projects)
        let excerptOnly = try await strictRoute.prepare(question: question, origin: origin, passage: limited,
                                                       books: books, selectionOnly: true)
        let payload = String(decoding: try JSONEncoder().encode(excerptOnly.context.messages), as: UTF8.self)
        precondition(excerptOnly.localOnly && excerptOnly.context.sources.count == 1)
        precondition(!payload.contains("哨兵") && excerptOnly.context.sources[0].sourcePrefix == nil)
        print("PASS 101 forced excerpt excludes neighbouring text and remote search")
        for only in ["仅解释当前选中段落", "只解释这段", "只看划线，书架上有其他资料吗？", "只看选区"] {
            let selected = try await ask(only, config, never)
            precondition(selected.route == .local && selected.context.sources.count == 1)
        }
        let local = try await ask(question, PersonalRAG(), never)
        precondition(local.route == .local)
        try "手机独有书".write(to: Documents.directory(phone).appending(path: "reader.txt"), atomically: true, encoding: .utf8)
        let independent = try await ask("当前文档", config, book: .init(id: phone, title: "手机独有书", pdf: false), never)
        precondition(independent.route == .local && !independent.context.sources.isEmpty)
        var unapproved = config
        unapproved.approvedModelURL = "https://other.invalid"
        do { _ = try await ask(question, unapproved, never); fatalError("模型地址变化后必须重新授权") }
        catch PersonalRAGError.noConsent {}

        let start = ProcessInfo.processInfo.systemUptime
        let remote = try await ask(question, config) { request in
            let query = try JSONDecoder().decode(PersonalRAGClient.Query.self, from: request.httpBody!)
            precondition(query.scope == "all" && query.query == question)
            try await Task.sleep(for: .milliseconds(5))
            return try reply(request, [library])
        }
        precondition(remote.localOnly && remote.route == .remote)
        let refs = remote.context.sources
        precondition(refs.count == 2 && refs[0].text == passage.quote && refs[1].number == 2 && refs[1].document == missed)
        precondition(!catalog.canTransfer(refs))
        let key = UUID().uuidString.lowercased()
        let saved = SavedTurn(turn: key, session: key, fromMac: false, passage: passage, sources: refs, localOnly: true)
        let bytes = try JSONEncoder().encode(saved)
        let restored = try JSONDecoder().decode(SavedTurn.self, from: bytes)
        struct LegacyTurn: Decodable { let passage: Passage? }
        let legacy = try JSONDecoder().decode(LegacyTurn.self, from: bytes)
        precondition(restored.passage == passage && restored.localOnly && restored.sources == refs && legacy.passage == nil)
        let generation = ProcessInfo.processInfo.systemUptime
        var answer = ""
        let stub = URLSessionConfiguration.ephemeral
        stub.protocolClasses = [SyntheticModel.self]
        try await ModelClient.stream(settings: model, question: question, passage: passage, messages: remote.context.messages,
                                     configuration: stub) { answer += $0 }
        let finish = ProcessInfo.processInfo.systemUptime
        precondition(answer == "合成回答 [2]" && SyntheticModel.calls == 1)
        print("PASS synthetic model, one generation, private round and rollback. Mock timings: \(remote.label) · 生成 \(Int((finish-generation)*1000)) ms · 共 \(Int((finish-start)*1000)) ms")

        let cloud = projects.deletingLastPathComponent().appending(path: "cloud")
        let protected = CloudTurn(id: key, question: "机密", reply: "机密答复", state: "complete", createdAt: "", sources: refs)
        let event = CloudEvent(version: 1, document: current, session: key, author: "iphone", anchor: refs[0],
                               turn: protected, passage: passage)
        let changes = try ShelfFiles.exchange(folder: cloud, locals: books.map { .init(id: $0.id, pdf: $0.pdf) },
            outgoing: [origin.id: [event]], known: [], excluded: [], projectFile: projects)
        precondition(changes.errors.isEmpty)
        precondition(!FileManager.default.fileExists(atPath: cloud.appending(path: "books-v1/\(current)/\(key).json").path))

        let sha = String(repeating: "e", count: 40)
        var project: [String: Any] = ["id": String(repeating: "b", count: 64), "version": sha, "kind": "project",
            "method": "keyword", "title": "测试", "text": remoteText, "path": "10-Projects/Fake/doc.md", "locator": "L9-L11",
            "url": "https://github.com/LionelHao/dev-brain/blob/" + sha + "/10-Projects/Fake/doc.md#L9-L11"]
        let notes = try await ask("只在项目知识库中查资料", config) { try reply($0, [project]) }
        precondition(notes.context.sources.first?.version == sha && notes.context.sources.first?.locator == "L9-L11")
        var target = library
        target["document"] = current
        target["version"] = current
        target["start"] = 0
        target["end"] = passage.quote.utf16.count
        target["text"] = passage.quote
        let downloaded = try await ask("查书架", config) { try reply($0, [target]) }
        let hit = downloaded.context.sources[0]
        precondition(hit.evidenceID != nil && ShelfFiles.locate(hit, local: origin.id, pdf: false)?.quote == passage.quote)
        var ambiguous = hit
        ambiguous.start = nil
        precondition(ShelfFiles.locate(ambiguous, local: origin.id, pdf: false) == nil)
        let oldSnapshot = projects.deletingLastPathComponent().appending(path: "old-snapshot.json")
        let oldRows = ["10-Projects/Fake/讨论", "10-Projects/Fake/观点", "Daily", "10-Projects/../Other"].map {
            ["kind":"project", "title":"Zebra", "text":"Zebra", "path":$0 + "/p.md"]
        }
        try JSONSerialization.data(withJSONObject: ["rows": oldRows]).write(to: oldSnapshot)
        let filtered = try OfflineRAG.prepare(question: "只在项目知识库查 Zebra", origin: origin,
            passage: passage, books: books, script: script, projectFile: oldSnapshot)
        precondition(filtered.sources.isEmpty)
        project["url"] = "https://example.org/POISON"
        do { _ = try await ask(question, config) { try reply($0, [project]) }; fatalError("拒绝伪造提交") }
        catch PersonalRAGError.invalid {}
        do { _ = try await ask("只看当前文档", config) { try reply($0, [library]) }; fatalError("拒绝越权资料") }
        catch PersonalRAGError.invalid {}
        do { _ = try await ask(question, config) { _ in (200, Data("{}".utf8)) }; fatalError("拒绝格式错误") }
        catch PersonalRAGError.invalid {}
        do { _ = try await ask(question, config) { _ in throw URLError(.serverCertificateUntrusted) }; fatalError("拒绝证书错误") }
        catch PersonalRAGError.invalid {}

        let offline: PersonalRAGClient.Transport = { _ in throw URLError(.cannotConnectToHost) }
        let fallback = try await ask(question, config, offline)
        let timeout = try await ask(question, config) { _ in throw URLError(.timedOut) }
        precondition(fallback.route == .fallback && timeout.route == .fallback && fallback.context.sources == local.context.sources)
        let timedOut = try await ask(question, config) { _ in (504, Data(#"{"error":{"code":"timeout"}}"#.utf8)) }
        precondition(timedOut.route == .fallback)

        func checkDevice(_ candidate: PersonalRAG, _ code: Int, state: String = "ready") async throws {
            do {
                let result = try await MobileRetrieval.testConnection(candidate, saved: { config }, defaults: defaults) { request in
                    precondition(request.url?.absoluteString == candidate.address + "/v1/status" && request.httpBody == nil)
                    precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer " + candidate.token)
                    return (code, Data(#"{"version":1,"state":"\#(state)","capabilities":["keyword"]}"#.utf8))
                }
                precondition(code == 200 && result.state.rawValue == state)
            } catch PersonalRAGError.denied {
                precondition(code == 401 || code == 403)
            }
        }
        var otherToken = config
        otherToken.token = String(repeating: "y", count: 43)
        var otherHost = config
        otherHost.address = "https://other.local"
        for draft in [otherToken, otherHost] {
            try await checkDevice(draft, 403)
            precondition(!MobileRetrieval.suspension(defaults: defaults).active)
        }
        for code in [401, 403] {
            try await checkDevice(config, code)
            try await checkDevice(otherToken, 200)
            try await checkDevice(otherHost, 200)
            try await checkDevice(config, 200, state: "stale")
            try await checkDevice(config, 200, state: "unavailable")
            _ = try await ask(question, config) { try reply($0, [library]) }
            precondition(MobileRetrieval.suspension(defaults: defaults).device)
            do { _ = try await ask(question, config, offline); fatalError("已保存设备被拒后不能离线回退") }
            catch PersonalRAGError.revoked {}
            try await checkDevice(config, 200)
            let resumed = try await ask(question, config, offline)
            precondition(resumed.route == .fallback)
        }
        var strict = config
        strict.mode = .remote
        do { _ = try await ask(question, strict, offline); fatalError("仅远程不能回退") }
        catch PersonalRAGError.unreachable {}
        let cancelled = Task {
            try await ask(question, config) { request in
                withUnsafeCurrentTask { $0?.cancel() }
                return try reply(request, [library])
            }
        }
        do { _ = try await cancelled.value; fatalError("取消时不得采用迟到返回") }
        catch is CancellationError {}
        for status in [403, 401, 409, 429, 503] {
            do { _ = try await ask(question, config) { _ in (status, Data()) }; fatalError("拒权、过期和服务错误不得回退") }
            catch let error as PersonalRAGError {
                precondition(error == ([403,401].contains(status) ? .denied : status == 409 ? .stale : status == 429 ? .busy : .unavailable))
            }
        }
        _ = try await ask("只看当前文档", config) { try reply($0, [target]) }
        _ = try await ask("在书架和项目知识库里查《其他书》", config) { try reply($0, []) }
        try await checkDevice(config, 403)
        try await checkDevice(config, 200)
        let suspension = MobileRetrieval.suspension(defaults: defaults)
        precondition(suspension.access && !suspension.device)
        let stored = String(describing: defaults.persistentDomain(forName: suite))
        precondition(!stored.contains(question) && !stored.contains(config.token) && !stored.contains(config.address))
        do { _ = try await ask(question, config, offline); fatalError("曾收到拒权后不能离线绕过") }
        catch PersonalRAGError.revoked {}
        _ = try await ask(question, config) { try reply($0, [library]) }
        let restoredFallback = try await ask(question, config, offline)
        precondition(restoredFallback.route == .fallback)
        print("PASS saved device denial, draft isolation and independent search permission recovery")
        let late = try? await ask(question, config) { request in
            defaults.set([missed], forKey: ShelfFiles.excludedKey)
            return try reply(request, [library])
        }
        precondition(late == nil && SyntheticModel.calls == 1)
        print("PASS private HTTPS, status, scope, independent import, fixed project, refusal, invalid response, timeout, cancellation and changed access")
    }
}
