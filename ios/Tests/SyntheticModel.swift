import Foundation

// In-memory model transport shared only by the Mac and iPhone acceptance tests.
class SyntheticModel: URLProtocol {
    static var calls = 0
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    func answer(for body: Data) throws -> String {
        Self.calls += 1
        let json = String(decoding: body, as: UTF8.self)
        precondition(json.contains("REMOTE-CITATION") && json.contains("第一段原文"))
        precondition(!json.contains("POISON") && !json.contains(String(repeating: "x", count: 43)))
        return "合成回答 [2]"
    }
    override func startLoading() {
        precondition(request.url?.absoluteString == "https://model.invalid/chat/completions")
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer local-fixture-model")
        var body = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let length = stream.read(&buffer, maxLength: buffer.count)
                if length <= 0 { break }
                body.append(contentsOf: buffer.prefix(length))
            }
        }
        let reply: String
        do {
            let content = try answer(for: body)
            let event = try JSONSerialization.data(withJSONObject: [
                "choices": [["delta": ["content": content], "finish_reason": "stop"]]
            ])
            reply = "data: " + String(decoding: event, as: UTF8.self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
            return
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200,
                            httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((reply + "\n\ndata: [DONE]\n\n").utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

// Derive the simulated answer from the model's actual POST body. Each fixture
// has one remote hit, preceded by the local selection only in the TXT case.
final class LoopbackModel: SyntheticModel {
    static var generations = 0
    override func answer(for body: Data) throws -> String {
        struct Completion: Decodable { let messages: [[String: String]]; let stream: Bool }
        struct Input: Decodable { let evidence: [CloudReference] }
        Self.generations += 1
        let call = try JSONDecoder().decode(Completion.self, from: body)
        guard call.stream, let last = call.messages.last, last["role"] == "user",
              let content = last["content"],
              let hit = try JSONDecoder().decode(Input.self, from: Data(content.utf8)).evidence.last,
              let quote = hit.text, !quote.isEmpty, let number = hit.number else {
            throw ReadingError.message("模拟模型没有收到本轮检索证据。")
        }
        return "\(quote) [\(number)]"
    }
}
