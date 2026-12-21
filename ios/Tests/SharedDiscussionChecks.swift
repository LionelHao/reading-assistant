import Foundation
import UIKit
import PDFKit

@MainActor enum SharedDiscussionChecks {
    static func run() async throws {
        let document = String(repeating: "a", count: 64)
        let sessionID = UUID().uuidString.lowercased()
        let turnID = UUID().uuidString.lowercased()
        let speechID = UUID().uuidString.lowercased()
        let text = "前段📕原文后段"
        let flow = FlowText(sections: ["前段📕", "原文后段"])
        let passage = flow.selection(start: 2, quote: "📕原文", before: nil, after: nil)
        let selection = try SharedDiscussion.selection(passage, flow: flow, pdf: nil)
        precondition(selection["start"] as? Int == 2 && selection["end"] as? Int == 6)
        precondition(selection["sourcePrefix"] == nil && selection["sourceSuffix"] == nil)
        precondition(selection["text"] as? String == "📕原文" && passage?.preceding != nil)
        let full = try SharedDiscussion.selection(nil, flow: flow, pdf: nil)
        precondition(full.count == 1 && full["scope"] as? String == "document")
        let webFlow = FlowText(sections: [])
        let web = webFlow.selection(start: 12, quote: " 段落 ", before: text, after: text)
        let webAnchor = try SharedDiscussion.selection(web, flow: webFlow, pdf: nil)
        precondition(webAnchor["start"] as? Int == 13 && webAnchor["end"] as? Int == 15)
        let pages = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 390, height: 560)).pdfData { context in
            for line in ["begin end", "second line"] {
                context.beginPage()
                (line as NSString).draw(at: CGPoint(x: 32, y: 50), withAttributes: [.font: UIFont.systemFont(ofSize: 24)])
            }
        }
        guard let pdf = PDFDocument(data: pages) else { throw ReadingError.message("缺少样页。") }
        let joined = Passage(kind: .pdf, spans: [.init(page: 0, range: NSRange(location: 6, length: 3)),
                                                .init(page: 1, range: NSRange(location: 0, length: 6))],
                             quote: "end\nsecond")
        let pdfAnchor = try SharedDiscussion.selection(joined, flow: flow, pdf: pdf)
        let parts = pdfAnchor["pdfRanges"] as? [[String: Int]]
        precondition(parts?.map { $0["page"] } == [1, 2] && pdfAnchor["start"] == nil)
        let decoded = try JSONDecoder().decode(SharedDiscussion.Anchor.self, from: JSONSerialization.data(withJSONObject: pdfAnchor))
        precondition(decoded.locate(flow: flow, pdf: pdf)?.spans == joined.spans)

        let speech: [String: Any] = ["id": speechID, "partnerId": "ming", "name": "明", "phase": "first",
                                     "state": "failed", "text": "部分回复[1]", "sourceNumbers": [1]]
        let turn: [String: Any] = ["id": turnID, "question": "请联网查证", "reply": "部分回复[1]", "state": "failed",
                                   "webRequested": true, "agentVersion": 1, "speeches": [speech], "sources": [["number": 1]]]
        let base: [String: Any] = ["document": document, "id": sessionID, "anchor": selection, "turns": [turn]]
        var calls = [String]()
        var permitted = true
        let connection = UUID()
        let config = PersonalRAG(mode: .workspace, address: "https://synthetic.local",
                                 token: UUID().uuidString + "-mobile")
        var requests = Set<String>()
        let transport: PersonalRAGClient.Transport = { request in
            guard request.url?.absoluteString == config.address + "/v1/workspace", request.httpMethod == "POST",
                  request.value(forHTTPHeaderField: "Authorization") == "Bearer " + config.token,
                  let bytes = request.httpBody, bytes.range(of: Data(config.token.utf8)) == nil,
                  let body = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                  Set(body.keys) == ["requestId", "session", "method", "args"],
                  let method = body["method"] as? String, let args = body["args"] as? [Any],
                  body["session"] as? String == connection.uuidString.lowercased(),
                  let requestID = body["requestId"] as? String, UUID(uuidString: requestID) != nil,
                  requests.insert(requestID).inserted else { throw PersonalRAGError.invalid }
            calls.append(method)
            let value: Any
            switch method {
            case "settings:companions":
                value = ["profiles": [["id": "ming", "name": "明", "description": "核对资料"]],
                         "preferences": ["defaultId": "ming"]] as [String: Any]
            case "discussion:list":
                precondition(args as? [String] == [document])
                value = [["id": sessionID, "anchor": selection, "updatedAt": "2026-12-21T13:00:00Z", "turns": 1]]
            case "discussion:create":
                precondition(args.count == 2 && args[0] as? String == document)
                precondition((args[1] as? [String: Any])?["text"] as? String == passage?.quote)
                value = base
            case "discussion:get":
                precondition(args as? [String] == [sessionID])
                value = base
            case "discussion:ask":
                precondition(args.count == 4 && args[0] as? String == sessionID)
                let options = args[3] as? [String: Any]
                if args[2] is NSNull {
                    precondition(args[1] as? String == "只看选文")
                    precondition(options?["ids"] as? [String] == ["ming", "qiu"] && options?["mode"] as? String == "exchange")
                } else {
                    precondition(args[1] as? String == "请联网查证" && args[2] as? String == turnID)
                    precondition(options?["retrySpeech"] as? String == speechID && options?["retryWeb"] as? Bool == true)
                }
                value = base
            case "discussion:resolve-citation":
                precondition(args.prefix(3).compactMap { $0 as? String } == [sessionID, turnID, speechID] && args[3] as? Int == 1)
                value = ["number": 1, "kind": "library", "document": document, "text": "原文", "start": 4, "end": 6]
            default: throw PersonalRAGError.invalid
            }
            let response: [String: Any] = ["version": 1, "requestId": requestID, "value": value]
            return (200, try JSONSerialization.data(withJSONObject: response))
        }
        let client = SharedDiscussion(document: document, current: { permitted }, call: { method, args in
            try await WorkspaceClient.send(method, args, session: connection, settings: { config }, transport: transport)
        })
        let roster = try await client.companions()
        let summaries = try await client.history()
        precondition(summaries.first?.anchor.locate(flow: flow, pdf: nil) == passage)
        let created = try await client.create(selection)
        let session = try await client.open(created.id)
        precondition(roster.restoredPartner(session) == ["ming"])
        let result = try await client.ask(session.id, question: "只看选文", partners: ["ming", "qiu"], exchange: true)
        guard let row = result.turns.first, let part = row.speeches?.first else { throw PersonalRAGError.invalid }
        let source = try await client.citation(session.id, turn: row, speech: part, number: 1)
        precondition(source.start == 4 && source.document == document)
        do {
            _ = try await client.retry(result, turn: row, speech: part, allowWeb: false)
            preconditionFailure("联网重试必须重新确认")
        } catch is ReadingError {}
        _ = try await client.retry(result, turn: row, speech: part, allowWeb: true)
        precondition(calls == ["settings:companions", "discussion:list", "discussion:create", "discussion:get",
                               "discussion:ask", "discussion:resolve-citation", "discussion:ask"])
        try await checkUpdates(client, sessionID: sessionID, base: base)
        try await checkDecisions(document: document, sessionID: sessionID, turnID: turnID, anchor: selection)
        try await checkQuality(base: base, document: document, sessionID: sessionID, turnID: turnID, speechID: speechID)

        // Reject a wrong edition and a revocation between request and response.
        let other = SharedDiscussion(document: String(repeating: "b", count: 64), current: { true }, call: client.call)
        do {
            _ = try await other.open(sessionID)
            preconditionFailure("返回了其他版本")
        } catch PersonalRAGError.invalid {}
        let revoked = SharedDiscussion(document: document, current: { permitted }, call: { _, _ in
            permitted = false
            return try JSONSerialization.data(withJSONObject: base)
        })
        do {
            _ = try await revoked.open(sessionID)
            preconditionFailure("撤权后返回了旧结果")
        } catch PersonalRAGError.revoked {}
        let count = calls.count
        do {
            _ = try await client.history()
            preconditionFailure("撤权后继续请求")
        } catch PersonalRAGError.revoked {}
        permitted = true
        let cancelled = Task { @MainActor in try await client.open(sessionID) }
        cancelled.cancel()
        do {
            _ = try await cancelled.value
            preconditionFailure("取消后继续请求")
        } catch is CancellationError {}
        precondition(calls.count == count)
        try await checkFailures(config, connection: connection, sessionID: sessionID)
        print("PASS shared discussion anchors, Mac session and speaker payloads, citation lookup, explicit web retry, revoked and cancelled")
    }

    private static func checkQuality(base: [String: Any], document: String, sessionID: String, turnID: String,
                                     speechID: String) async throws {
        let old = UUID().uuidString.lowercased()
        let failed = turnID + "/" + speechID
        var fixture = base
        guard var turns = fixture["turns"] as? [[String: Any]] else { throw PersonalRAGError.invalid }
        turns.append(["id": old, "question": "私人提问", "reply": "私人回答", "state": "complete"])
        turns.append(["id": UUID().uuidString, "question": "中断", "reply": "部分", "state": "interrupted"])
        fixture["turns"] = turns
        let owner = try JSONDecoder().decode(SharedDiscussion.Session.self, from: JSONSerialization.data(withJSONObject: fixture))
        var requests = [String]()
        let service = SharedDiscussion(document: document, current: { true }, call: { method, args in
            requests.append(method)
            precondition(args[0] as? String == sessionID)
            let data: [String: Any] = ["revision": requests.count - 1, "ratings": ["有帮助", "部分有用", "没帮上"],
                "singleReasons": ["讲清了原文"], "overallReasons": ["有新思路"], "entries": []]
            return try JSONSerialization.data(withJSONObject: data)
        })
        let rows = owner.rateable
        precondition(requests.isEmpty && rows.map(\.id) == [failed, old] && rows[0].failed && rows[1].round == 2)
        let initial = try await service.quality(owner)
        let single = try initial.command(rows[0], rows: rows, rating: "没帮上", reasons: ["生成失败"], note: "", remove: false)
        precondition(single["target"] as? String == failed && single["range"] == nil)
        let updated = try await service.quality(owner, command: single)
        let whole = SharedQuality.Target(id: "all", label: "整场", excerpt: "私人回答", round: 2, failed: true)
        let summary = try updated.command(whole, rows: rows, rating: "部分有用", reasons: ["有新思路"], note: "需要例子", remove: false)
        precondition(summary["range"] as? [String] == [failed, old] && summary["revision"] as? Int == 1)
        precondition(Set(summary.keys) == ["revision", "type", "target", "range", "rating", "reasons", "note"])
        let rated = try await service.quality(owner, command: summary)
        let removed = try rated.command(whole, rows: rows, rating: "", reasons: [], note: "", remove: true)
        precondition(Set(removed.keys) == ["revision", "type", "target"] && removed["type"] as? String == "remove")
        _ = try await service.quality(owner, command: removed)
        do {
            _ = try rated.command(whole, rows: rows, rating: "有帮助", reasons: [], note: String(repeating: "字", count: 301), remove: false)
            preconditionFailure("标注补充不能超过 300 字")
        } catch is ReadingError {}
        precondition(requests == ["discussion:quality", "discussion:rate", "discussion:rate", "discussion:rate"])
        print("PASS opt-in discussion quality, eligible speech IDs, frozen range, revision, note bound and removal")
    }

    private static func checkDecisions(document: String, sessionID: String, turnID: String,
                                       anchor: [String: Any]) async throws {
        let proposalID = UUID().uuidString.lowercased()
        let later = UUID().uuidString.lowercased()
        let row = ["id": turnID, "question": "最初的问题", "reply": "当时的回答", "state": "complete"]
        let next = ["id": later, "question": "提议后的追问", "reply": "不在范围内", "state": "complete"]
        let base: [String: Any] = ["id": sessionID, "document": document, "anchor": anchor, "documentTitle": "测试书籍"]
        func record(_ state: String, enabled: Bool = true, through: String = "") throws -> Data {
            var body = base
            body["turns"] = [row, next]
            body["proposal"] = ["id": proposalID, "state": state, "through": through.isEmpty ? turnID : through,
                                "enabled": enabled, "folder": "20-Areas/观点"] as [String: Any]
            return try JSONSerialization.data(withJSONObject: body)
        }
        func suggested(_ item: [String: String]) throws -> SharedDiscussion.Session {
            var body = base
            var message: [String: Any] = row
            message["suggestion"] = item
            body["turns"] = [message]
            return try JSONDecoder().decode(SharedDiscussion.Session.self, from: JSONSerialization.data(withJSONObject: body))
        }
        var methods = [String]()
        let service = SharedDiscussion(document: document, current: { true }, call: { method, args in
            methods.append(method)
            precondition(args.first as? String == sessionID)
            switch method {
            case "discussion:propose":
                precondition(args.count == 1)
                return try record("offered")
            case "discussion:respond":
                guard args.count == 3, args[1] as? String == proposalID, let approved = args[2] as? Bool
                else { throw PersonalRAGError.invalid }
                return try record(approved ? "approved" : "declined")
            case "discussion:dismiss":
                precondition(args as? [String] == [sessionID, turnID])
                return Data("true".utf8)
            case "discussion:ask":
                precondition(args.count == 4 && args[1] as? String == "" && args[2] is NSNull)
                let expected = methods.filter { $0 == method }.count == 1
                    ? ["accept": turnID, "query": "修改过的公开搜索词"] : ["accept": turnID]
                precondition(args[3] as? [String: String] == expected)
                return try record("offered")
            default: throw PersonalRAGError.invalid
            }
        })
        let snapshot = try await service.propose(sessionID)
        precondition(methods == ["discussion:propose"])
        precondition(snapshot.reviewTurns?.map(\.id) == [turnID] && snapshot.documentTitle == "测试书籍")
        let disabled = try JSONDecoder().decode(SharedDiscussion.Session.self, from: record("offered", enabled: false))
        let invalid = try JSONDecoder().decode(SharedDiscussion.Session.self, from: record("offered", through: "失效轮次"))
        for blocked in [disabled, invalid] {
            do {
                _ = try await service.respond(blocked, approved: true)
                preconditionFailure("范围失效或未启用同步时不得提炼")
            } catch PersonalRAGError.invalid {}
        }
        let declined = try await service.respond(disabled, approved: false)
        let approved = try await service.respond(snapshot, approved: true)
        precondition(declined.proposal?.state == "declined" && approved.proposal?.state == "approved")
        let web = try suggested(["kind": "web", "reason": "核对", "query": "候选词"])
        let invite = try suggested(["kind": "invite", "reason": "请另一个人看看", "partnerId": "ming"])
        do {
            _ = try await service.accept(web, query: " ")
            preconditionFailure("空搜索词不得自动采纳原建议")
        } catch is ReadingError {}
        do {
            _ = try await service.accept(invite, query: "不得改为联网")
            preconditionFailure("点名不允许附加网络查询")
        } catch PersonalRAGError.invalid {}
        _ = try await service.accept(web, query: " 修改过的公开搜索词 ")
        _ = try await service.accept(invite, query: nil)
        try await service.dismiss(web)
        precondition(methods == ["discussion:propose", "discussion:respond", "discussion:respond",
                                 "discussion:ask", "discussion:ask", "discussion:dismiss"])
        print("PASS frozen archive scope, decline and approval, explicit one-off partner or edited web query")
    }

    private static func checkUpdates(_ client: SharedDiscussion, sessionID: String, base: [String: Any]) async throws {
        var reads = 0
        var generations = 0
        var revoked = false
        let partial = AsyncStream<String>.makeStream()
        let mock = SharedDiscussion(document: client.document, current: { true }, call: { method, args in
            if method == "discussion:get" {
                reads += 1
                if revoked { throw PersonalRAGError.revoked }
                if reads == 1 { throw PersonalRAGError.busy }
                var streaming = base
                streaming["turns"] = [["id": UUID().uuidString, "state": "streaming", "question": "只看选文", "reply": "正在保存"]]
                return try JSONSerialization.data(withJSONObject: streaming)
            }
            precondition(method == "discussion:ask" && args.first as? String == sessionID)
            generations += 1
            if revoked {
                try await Task.sleep(for: .seconds(10))
                preconditionFailure("撤权未中止生成")
            }
            for await reply in partial.stream {
                precondition(reply == "正在保存")
                return try JSONSerialization.data(withJSONObject: base)
            }
            throw CancellationError()
        })
        let result = try await mock.watch(sessionID, interval: .milliseconds(2), update: { snapshot in
            if let turn = snapshot.turns.last, turn.state == "streaming" { partial.continuation.yield(turn.reply) }
        }) {
            try await mock.ask(sessionID, question: "只看选文", partners: ["ming"], exchange: false)
        }
        precondition(generations == 1 && reads >= 2 && result.turns.last?.state == "failed")
        let total = reads
        try await Task.sleep(for: .milliseconds(8))
        precondition(reads == total)
        revoked = true
        do {
            _ = try await mock.watch(sessionID, interval: .milliseconds(2), update: { _ in
                preconditionFailure("撤权后刷新了会话")
            }) {
                try await mock.ask(sessionID, question: "只看选文", partners: ["ming"], exchange: false)
            }
            preconditionFailure("撤权后仍然完成了生成")
        } catch PersonalRAGError.revoked {}
        precondition(generations == 2 && reads == total + 1)
        print("PASS shared discussion refresh tolerates busy, delivers saved speech once and stops on completion or denial")
    }

    private static func checkFailures(_ config: PersonalRAG, connection: UUID, sessionID: String) async throws {
        let args: [Any] = [sessionID, "只看选文", NSNull(), ["ids": ["ming"], "mode": "independent"] as [String: Any]]
        var saved = config
        var sent = 0
        func attempt(_ transport: @escaping PersonalRAGClient.Transport) async throws {
            _ = try await WorkspaceClient.send("discussion:ask", args, session: connection, settings: { saved }) { request in
                sent += 1
                return try await transport(request)
            }
        }
        do {
            try await attempt { request in
                let body = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
                guard let id = body?["requestId"] as? String else { throw PersonalRAGError.invalid }
                saved.token = UUID().uuidString + "-mobile"
                return (200, try JSONSerialization.data(withJSONObject: ["version": 1, "requestId": id, "value": true]))
            }
            preconditionFailure("更换设备令牌后返回了旧数据")
        } catch PersonalRAGError.revoked {}
        saved = config
        do {
            try await attempt { _ in (403, Data("私有诊断".utf8)) }
            preconditionFailure("被拒绝的请求不得返回数据")
        } catch let error as ReadingError { precondition(!error.localizedDescription.contains("私有诊断")) }
        do {
            try await attempt { _ in throw URLError(.networkConnectionLost) }
            preconditionFailure("断网后不得重新发起生成")
        } catch is ReadingError {}
        do {
            try await attempt { _ in
                (200, try JSONSerialization.data(withJSONObject: ["version": 1, "requestId": "错配", "value": true]))
            }
            preconditionFailure("响应标识不匹配")
        } catch PersonalRAGError.invalid {}
        let inflight = Task { @MainActor in
            try await attempt { _ in
                withUnsafeCurrentTask { $0?.cancel() }
                return (200, Data())
            }
        }
        do {
            try await inflight.value
            preconditionFailure("已取消的请求不得返回数据")
        } catch is CancellationError {}
        precondition(sent == 5)
        print("PASS workspace HTTP replaced credential, denial, disconnection without replay, response mismatch and cancellation")
    }
}
