import Foundation

/// This transport never stores responses, follows redirects or replays a request.
final class WorkspaceTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    // All mutation after resume happens on one serial delegate queue.
    private var buffer = Data()
    private var status = 0
    private var failure: Error?
    private let result = AsyncThrowingStream<(Int, Data), Error>.makeStream()
    private let limit = 128 * 1024 * 1024

    func fetch(_ request: URLRequest) async throws -> (Int, Data) {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = request.timeoutInterval
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let task = session.dataTask(with: request)
        defer { session.invalidateAndCancel() }
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            task.resume()
            for try await value in result.stream { return value }
            throw CancellationError()
        } onCancel: { task.cancel() }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse, http.url == dataTask.originalRequest?.url,
              http.mimeType == "application/json", http.expectedContentLength <= limit else {
            failure = PersonalRAGError.invalid
            completionHandler(.cancel)
            return
        }
        status = http.statusCode
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard buffer.count + data.count <= limit else {
            failure = PersonalRAGError.invalid
            dataTask.cancel()
            return
        }
        buffer.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error = failure ?? error { result.continuation.finish(throwing: error) }
        else {
            result.continuation.yield((status, buffer))
            result.continuation.finish()
        }
    }
}

@MainActor enum WorkspaceClient {
    static var enabled: Bool { (try? PersonalRAG.load().mode) == .workspace }

    static func send(_ method: String, _ args: [Any], session: UUID,
                     settings: () throws -> PersonalRAG = PersonalRAG.load,
                     transport: PersonalRAGClient.Transport = { try await WorkspaceTransfer().fetch($0) }) async throws -> Data {
        try Task.checkCancellation()
        let config = try settings()
        guard config.mode == .workspace else { throw PersonalRAGError.revoked }
        let server = try config.validated()
        guard let url = URL(string: server.address + "/v1/workspace") else { throw PersonalRAGError.invalid }
        let requestID = UUID().uuidString.lowercased()
        let input: [String: Any] = ["method": method, "args": args, "requestId": requestID,
                                    "session": session.uuidString.lowercased()]
        guard JSONSerialization.isValidJSONObject(input) else { throw PersonalRAGError.invalid }
        let body = try JSONSerialization.data(withJSONObject: input)
        guard body.count <= 8 * 1024 * 1024 else { throw ReadingError.message("本次内容过大，未发送。") }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData,
                                 timeoutInterval: method == "workspace:status" ? 8 : 265)
        request.httpMethod = "POST"
        request.setValue("Bearer " + server.token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let response: (Int, Data)
        do { response = try await transport(request) }
        catch is URLError {
            try Task.checkCancellation()
            throw ReadingError.message("与 Mac 的连接中断，请重新打开核对保存状态。")
        }
        try Task.checkCancellation()
        guard try settings() == config else { throw PersonalRAGError.revoked }
        switch response.0 {
        case 200: break
        case 401, 403: throw ReadingError.message("请检查 Mac 上的个人设备连接。旧检索令牌仅支持查阅原文。")
        case 409: throw ReadingError.message("请求已处理或仍在进行，请重新打开核对。")
        case 413: throw ReadingError.message("内容超过个人工作区的传输上限，请在 Mac 上查看。")
        case 429: throw PersonalRAGError.busy
        case 499: throw CancellationError()
        case 404, 503, 504: throw ReadingError.message("请保持 Mac 阅读助理和个人检索服务运行，重新打开核对结果。")
        default: throw PersonalRAGError.invalid
        }
        return try await decode(response.1, id: requestID)
    }

    nonisolated private static func decode(_ data: Data, id: String) async throws -> Data {
        guard data.count <= 128 * 1024 * 1024,
              let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              reply["requestId"] as? String == id, reply["version"] as? Int == 1 else {
            throw PersonalRAGError.invalid
        }
        if let message = reply["message"] as? String, message.utf16.count <= 200 {
            throw ReadingError.message(message)
        }
        guard let value = reply["value"] else { throw PersonalRAGError.invalid }
        return try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
    }
}
