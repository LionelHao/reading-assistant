import Foundation
import PDFKit

/// The Mac owns these records. They never enter the phone's outgoing Core Data queue.
struct SharedDiscussion {
    struct Roster: Decodable {
        struct Profile: Decodable, Identifiable {
            let id, name, description: String
        }
        struct Preferences: Decodable { let defaultId: String }
        let profiles: [Profile]
        let preferences: Preferences

        func restoredPartner(_ session: Session?) -> [String] {
            let last = session?.turns.last { $0.state == "complete" && $0.speeches?.count == 1 }
            let id = last?.speeches?.first?.partnerId ?? preferences.defaultId
            return profiles.contains { $0.id == id } ? [id] : []
        }
    }

    struct Summary: Decodable, Identifiable {
        let id, updatedAt: String
        let anchor: Anchor
        let turns: Int
    }

    struct Anchor: Decodable {
        struct Part: Decodable { let page, start, end: Int }
        let scope: String?
        let text: String
        let page, start: Int?
        let pdfRanges: [Part]?
        let sourcePrefix, sourceSuffix: String?

        func locate(flow: FlowText, pdf: PDFDocument?) -> Passage? {
            guard scope != "document", !text.isEmpty else { return nil }
            if let pdf {
                guard let page, page > 0, page <= pdf.pageCount else { return nil }
                if let parts = pdfRanges {
                    guard parts.count == 2, parts[0].page == page, parts[1].page == page + 1,
                          parts[0].start >= 0, parts[0].end > parts[0].start else { return nil }
                    let split = parts[0].end - parts[0].start
                    let raw = text as NSString
                    guard split < raw.length, raw.character(at: split) == 10,
                          let first = try? PilotFiles.resolve(pageNumber: page, quote: raw.substring(to: split), in: pdf),
                          let second = try? PilotFiles.resolve(pageNumber: page + 1, quote: raw.substring(from: split + 1), in: pdf)
                    else { return nil }
                    return Passage(kind: .pdf, spans: first.spans + second.spans, quote: text)
                }
                return try? PilotFiles.resolve(pageNumber: page, quote: text, in: pdf)
            }
            guard let start else { return nil }
            return flow.selection(start: start, quote: text, before: sourcePrefix, after: sourceSuffix)
        }
    }

    struct Speech: Decodable, Identifiable {
        let id, name, partnerId, phase, state, text: String
        let sourceNumbers: [Int]?
    }

    struct Suggestion: Decodable {
        let kind, reason: String
        let partnerId, query: String?
    }

    struct Proposal: Decodable {
        let id, through, state, folder: String
        let enabled: Bool
    }

    struct Turn: Decodable, Identifiable {
        let id, question, reply, state: String
        let agentVersion: Int?
        let speeches: [Speech]?
        let sources: [CloudReference]?
        let retryOf, retrySpeech, action: String?
        let webRequested, truncated: Bool?
        let suggestion: Suggestion?
    }

    struct Session: Decodable, Identifiable {
        let id, document: String
        let anchor: Anchor
        let turns: [Turn]
        let documentTitle: String?
        let proposal: Proposal?

        // A later question may have arrived after the original proposal. Never
        // extend the approval to the current end of the conversation.
        var reviewTurns: ArraySlice<Turn>? {
            guard let proposal, proposal.state == "offered", UUID(uuidString: proposal.id) != nil,
                  documentTitle?.isEmpty == false, !proposal.folder.isEmpty,
                  let end = turns.firstIndex(where: { $0.id == proposal.through }),
                  turns[...end].allSatisfy({ $0.state != "streaming" }) else { return nil }
            return turns[...end]
        }

        func canRetry(_ turn: Turn, _ speech: Speech?) -> Bool {
            let failures = ["failed", "cancelled", "interrupted"]
            guard failures.contains(turn.state), failures.contains(speech?.state ?? turn.state),
                  turn.action != "web", turn.action != "recall",
                  (turn.speeches?.isEmpty != false) == (speech == nil) else { return false }
            return !turns.contains { $0.retryOf == turn.id && ($0.retrySpeech == nil || $0.retrySpeech == speech?.id) }
        }
    }

    // Local imports also have content hashes. Only a live, non-excluded catalog entry
    // establishes that this edition is on both shelves.
    let document: String
    let current: @MainActor () throws -> Bool
    let call: @MainActor (String, [Any]) async throws -> Data

    @MainActor static func connected(to book: Book) throws -> Self? {
        guard WorkspaceClient.enabled, let id = ShelfFiles.cachedID(book.id),
              PersonalRAGClient.Evidence.digest(id) else { return nil }
        let format = book.isPDF ? "pdf" : book.isWeb ? "web" : book.isEpub ? "epub" : "txt"
        let catalog = try MobileCatalog.load()
        guard catalog.permitsLocal(id) else { throw PersonalRAGError.revoked }
        guard catalog.formats[id] == format else {
            if catalog.formats[id] != nil || book.id == ShelfFiles.syncUUID(id) {
                throw ReadingError.message("请先检查 iCloud 书架，确认本书版本。")
            }
            return nil
        }
        let page = UUID()
        return Self(document: id, current: {
            guard !book.isDeleted, book.managedObjectContext != nil, WorkspaceClient.enabled,
                  ShelfFiles.cachedID(book.id) == id else { return false }
            return try MobileCatalog.load().formats[id] == format
        }, call: { try await WorkspaceClient.send($0, $1, session: page) })
    }

    /// Send only the chosen words and their position. In particular, a selection-only
    /// question must not transport adjacent paragraphs or a local conversation.
    static func selection(_ passage: Passage?, flow: FlowText, pdf: PDFDocument?) throws -> [String: Any] {
        guard let passage else { return ["scope": "document"] }
        let invalid = ReadingError.message("无法核对选段位置，请重新选择原文。")
        let text = passage.quote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let first = passage.spans.first, let last = passage.spans.last else { throw invalid }
        guard text.utf16.count <= 4000 else { throw ReadingError.message("选段超过 4000 个字符，请缩短后再试。") }
        var anchor: [String: Any] = ["scope": "selection", "text": text, "highlighted": true]
        if passage.kind == .text || passage.kind == .web {
            guard let offset = flow.offset(for: passage),
                  flow.selection(start: offset, quote: passage.quote, before: nil, after: nil)?.spans == passage.spans
            else { throw invalid }
            let leading = (passage.quote as NSString).range(of: text).location
            anchor["start"] = offset + leading
            anchor["end"] = offset + leading + text.utf16.count
        } else {
            guard let pdf, first.page >= 0, first.page < pdf.pageCount,
                  last.page == first.page || last.page == first.page + 1 else { throw invalid }
            anchor["page"] = first.page + 1
            // PDF.js excludes line-break nodes from native text offsets. Never send
            // PDFKit geometry or treat the second half as text from the first page.
            if passage.kind == .pdf {
                var parts: [[String: Int]] = []
                var lines: [String] = []
                for number in first.page...last.page {
                    let spans = passage.spans.filter { $0.page == number }
                    guard number < pdf.pageCount, let page = pdf.page(at: number)?.string,
                          let left = spans.first, let right = spans.last,
                          left.fits(page.utf16.count), right.fits(page.utf16.count),
                          NSMaxRange(right.range) > left.range.location,
                          let range = Range(NSRange(location: left.range.location,
                              length: NSMaxRange(right.range) - left.range.location), in: page) else { throw invalid }
                    let before = page[..<range.lowerBound].replacingOccurrences(of: "\n", with: "")
                    let raw = page[range].replacingOccurrences(of: "\n", with: "")
                    let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !line.isEmpty else { throw invalid }
                    let start = before.utf16.count + (raw as NSString).range(of: line).location
                    parts.append(["page": number + 1, "start": start, "end": start + line.utf16.count])
                    lines.append(line)
                }
                let joined = lines.joined(separator: "\n")
                guard joined.filter({ !$0.isWhitespace }) == text.filter({ !$0.isWhitespace }) else { throw invalid }
                anchor["text"] = joined
                if parts.count == 2 { anchor["pdfRanges"] = parts }
                else {
                    anchor["start"] = parts.first?["start"]
                    anchor["end"] = parts.first?["end"]
                }
            }
        }
        return anchor
    }

    @MainActor private func request<T: Decodable>(_ method: String, _ args: [Any]) async throws -> T {
        try Task.checkCancellation()
        guard try current() else { throw PersonalRAGError.revoked }
        let data = try await call(method, args)
        try Task.checkCancellation()
        guard try current() else { throw PersonalRAGError.revoked }
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw PersonalRAGError.invalid }
    }

    @MainActor func companions() async throws -> Roster {
        let roster: Roster = try await request("settings:companions", [])
        guard Set(roster.profiles.map(\.id)).count == roster.profiles.count else { throw PersonalRAGError.invalid }
        return roster
    }

    @MainActor func quality(_ owner: Session, command: [String: Any]? = nil) async throws -> SharedQuality {
        guard owner.document == document, !owner.rateable.isEmpty else { throw PersonalRAGError.invalid }
        let value: SharedQuality
        if let command {
            value = try await request("discussion:rate", [owner.id, command])
        } else {
            value = try await request("discussion:quality", [owner.id])
        }
        let targets = Set(owner.rateable.map(\.id) + ["all"])
        guard value.revision >= 0, Set(value.entries.map(\.target)).count == value.entries.count,
              value.entries.allSatisfy({ targets.contains($0.target) }) else {
            throw ReadingError.message("标注范围已变化，请先刷新讨论。")
        }
        return value
    }

    @MainActor func history() async throws -> [Summary] {
        let rows: [Summary] = try await request("discussion:list", [document])
        guard Set(rows.map(\.id)).count == rows.count,
              rows.allSatisfy({ UUID(uuidString: $0.id) != nil && $0.turns >= 0 })
        else { throw PersonalRAGError.invalid }
        return rows
    }

    @MainActor private func session(_ method: String, _ args: [Any], expected: String?) async throws -> Session {
        let result: Session = try await request(method, args)
        guard result.document == document, UUID(uuidString: result.id) != nil,
              expected == nil || expected == result.id, Set(result.turns.map(\.id)).count == result.turns.count
        else { throw PersonalRAGError.invalid }
        for row in result.turns {
            let speeches = row.speeches ?? []
            guard UUID(uuidString: row.id) != nil, Set(speeches.map(\.id)).count == speeches.count,
                  speeches.allSatisfy({ UUID(uuidString: $0.id) != nil }) else { throw PersonalRAGError.invalid }
        }
        return result
    }

    @MainActor func open(_ id: String) async throws -> Session {
        try await session("discussion:get", [id], expected: id)
    }

    /// Only the generating child may submit a question. Every interim snapshot
    /// comes from the Mac's saved session. A denial cancels both children.
    @MainActor func watch(_ id: String, interval: Duration = .milliseconds(2500),
                          update: @escaping @MainActor (Session) -> Void,
                          generate: @escaping @MainActor () async throws -> Session) async throws -> Session {
        try await withThrowingTaskGroup(of: Session.self) { tasks in
            tasks.addTask { try await generate() }
            tasks.addTask { @MainActor in
                while true {
                    try await Task.sleep(for: interval)
                    do {
                        let snapshot = try await open(id)
                        try Task.checkCancellation()
                        update(snapshot)
                    } catch PersonalRAGError.busy { continue }
                }
            }
            defer { tasks.cancelAll() }
            guard let result = try await tasks.next() else { throw CancellationError() }
            try Task.checkCancellation()
            return result
        }
    }

    @MainActor func create(_ anchor: [String: Any]) async throws -> Session {
        let result = try await session("discussion:create", [document, anchor], expected: nil)
        guard result.anchor.scope == anchor["scope"] as? String,
              result.anchor.text == (anchor["text"] as? String ?? ""),
              result.anchor.page == anchor["page"] as? Int else { throw PersonalRAGError.invalid }
        return result
    }

    @MainActor func ask(_ id: String, question: String, partners: [String], exchange: Bool) async throws -> Session {
        let trimmed = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...12000).contains(trimmed.utf16.count), !partners.isEmpty,
              Set(partners).count == partners.count, !exchange || partners.count == 2 else {
            throw ReadingError.message("请选择阅读伙伴，输入 1 至 12000 个字符的问题。")
        }
        let options: [String: Any] = ["ids": partners, "mode": exchange ? "exchange" : "independent"]
        return try await session("discussion:ask", [id, trimmed, NSNull(), options], expected: id)
    }

    @MainActor func retry(_ original: Session, turn: Turn, speech: Speech?, allowWeb: Bool) async throws -> Session {
        guard original.canRetry(turn, speech), (turn.webRequested == true) == allowWeb else {
            throw ReadingError.message("请核对重试的发言与联网选择。")
        }
        var options: [String: Any] = [:]
        if let speech { options["retrySpeech"] = speech.id }
        if allowWeb { options["retryWeb"] = true }
        let opt: Any = options.isEmpty ? NSNull() : options
        return try await session("discussion:ask", [original.id, turn.question, turn.id, opt], expected: original.id)
    }

    @MainActor func accept(_ original: Session, query: String?) async throws -> Session {
        guard let turn = original.turns.last, turn.state == "complete", let suggestion = turn.suggestion
        else { throw PersonalRAGError.invalid }
        var options = ["accept": turn.id]
        if suggestion.kind == "web" {
            guard let words = query?.trimmingCharacters(in: .whitespacesAndNewlines),
                  (1...128).contains(words.utf16.count) else { throw ReadingError.message("请核对公开搜索词。") }
            options["query"] = words
        } else if suggestion.kind != "invite" || suggestion.partnerId?.isEmpty != false || query != nil {
            throw PersonalRAGError.invalid
        }
        return try await session("discussion:ask", [original.id, "", NSNull(), options], expected: original.id)
    }

    @MainActor func dismiss(_ original: Session) async throws {
        guard let turn = original.turns.last, turn.suggestion != nil else { throw PersonalRAGError.invalid }
        let dismissed: Bool = try await request("discussion:dismiss", [original.id, turn.id])
        guard dismissed else { throw ReadingError.message("这项建议已失效，请刷新讨论。") }
    }

    @MainActor func propose(_ id: String) async throws -> Session {
        let result = try await session("discussion:propose", [id], expected: id)
        guard result.reviewTurns != nil else { throw ReadingError.message("无法核对提炼范围，请刷新讨论。") }
        return result
    }

    @MainActor func respond(_ original: Session, approved: Bool) async throws -> Session {
        guard let proposal = original.proposal, original.reviewTurns != nil,
              !approved || proposal.enabled else { throw PersonalRAGError.invalid }
        let saved = try await session("discussion:respond", [original.id, proposal.id, approved], expected: original.id)
        guard saved.proposal?.id == proposal.id, saved.proposal?.through == proposal.through,
              saved.proposal?.state == (approved ? "approved" : "declined") else {
            throw ReadingError.message("提炼状态已变化，请刷新讨论后核对。")
        }
        return saved
    }

    @MainActor func citation(_ id: String, turn: Turn, speech: Speech, number: Int) async throws -> CloudReference {
        let source: CloudReference? = try await request("discussion:resolve-citation", [id, turn.id, speech.id, number])
        guard var source, source.number == number, ["library", "project", "web"].contains(source.kind),
              let text = source.text, !text.isEmpty else { throw ReadingError.message("该引用已无法核实。") }
        if let start = source.start, start < 0 || start > Int.max - text.utf16.count { throw PersonalRAGError.invalid }
        if source.kind == "library" {
            guard let id = source.document, PersonalRAGClient.Evidence.digest(id),
                  source.version == nil || source.version == id else { throw PersonalRAGError.invalid }
            source.version = id
        }
        return source
    }
}
