import Foundation
import Security

struct ModelSettings: Codable {
    var baseURL = "https://api.deepseek.com"
    var model = "deepseek-flash"
    var key = ""

    func validated() throws -> ModelSettings {
        let base = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URLComponents(string: base), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, url.url != nil else {
            throw ReadingError.message("请输入 HTTPS 模型服务根地址，可包含 /v1。")
        }
        let name = model.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !secret.isEmpty else { throw ReadingError.message("请填写模型名和 API 密钥。") }
        var normalized = base
        while normalized.hasSuffix("/") { normalized.removeLast() }
        return ModelSettings(baseURL: normalized, model: name, key: secret)
    }
}

enum Credentials {
    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: Bundle.main.bundleIdentifier ?? "ReadingAssistant",
         kSecAttrAccount as String: account]
    }

    static func load() throws -> ModelSettings {
        try loadItem("model-settings") ?? ModelSettings()
    }

    static func loadItem<T: Decodable>(_ account: String) throws -> T? {
        var lookup = query(account)
        lookup[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else {
            throw ReadingError.message("无法读取本机钥匙串，请解锁后重试。")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    static func save(_ settings: ModelSettings) throws {
        try saveItem("model-settings", settings.validated())
    }

    static func saveItem<T: Encodable>(_ account: String, _ item: T) throws {
        let query = query(account)
        let data = try JSONEncoder().encode(item)
        let attributes: [String: Any] = [kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw ReadingError.message("无法保存到本机钥匙串。") }
    }
}

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum ModelClient {
    struct Chunk: Decodable {
        struct Choice: Decodable {
            struct Delta: Decodable { var content: String? }
            var delta: Delta?
            var finish_reason: String?
        }
        var choices: [Choice]?
        var error: ProviderError?
        struct ProviderError: Decodable { var code: String? }
    }

    static func fallbackMessages(question: String, passage: Passage?) throws -> [[String: String]] {
        var input = question
        if let passage {
            input = try PromptCatalog.render("portable.passage", [
                "label": passage.label, "quote": passage.quote, "question": question
            ])
            if let preceding = passage.preceding, !preceding.isEmpty {
                input += "\n\n" + (try PromptCatalog.render("portable.preceding", ["text": preceding]))
            }
            if let following = passage.following, !following.isEmpty {
                input += "\n\n" + (try PromptCatalog.render("portable.following", ["text": following]))
            }
        }
        return [
            ["role": "system", "content": try PromptCatalog.render("portable.fallback")],
            ["role": "user", "content": input]
        ]
    }

    static func stream(settings: ModelSettings, question: String, passage: Passage?, messages supplied: [[String:String]]? = nil,
                       configuration: URLSessionConfiguration = .ephemeral,
                       onText: @MainActor (String) throws -> Void) async throws {
        let config = try settings.validated()
        guard let url = URL(string: config.baseURL)?.appendingPathComponent("chat/completions")
        else { throw ReadingError.message("模型地址无效。") }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("Bearer " + config.key, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let messages = try supplied ?? fallbackMessages(question: question, passage: passage)
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "model": config.model, "messages": messages, "stream": true
        ])
        let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        try Task.checkCancellation()
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw ReadingError.message("模型请求失败（HTTP \(status)），请检查服务地址、密钥、模型名和额度。")
        }
        var finished = false
        var received = false
        for try await line in bytes.lines where line.hasPrefix("data:") {
            try Task.checkCancellation()
            let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
            if payload == "[DONE]" { finished = true; break }
            let event = try JSONDecoder().decode(Chunk.self, from: Data(payload.utf8))
            guard event.error == nil else { throw ReadingError.message("模型服务报告生成失败。") }
            if let choice = event.choices?.first {
                if let piece = choice.delta?.content, !piece.isEmpty {
                    received = true
                    try await onText(piece)
                }
                if let reason = choice.finish_reason {
                    guard reason == "stop" else { throw ReadingError.message("回复提前结束（\(reason)）。") }
                    finished = true
                }
            }
        }
        guard received, finished else { throw ReadingError.message("没有收到完整的流式回复，请检查连接或重试。") }
    }
}
