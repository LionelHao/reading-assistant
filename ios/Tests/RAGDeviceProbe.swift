// Standalone acceptance entry. Never compile into the reader's target.
// Use Tests/SyntheticModel.swift and omit only the production @main annotation.
import SwiftUI
import Security

private enum Probe {
    static let id = "uk.leoblog.ReadingAssistant.RAGCheck"
    static let target = Bundle.main.object(forInfoDictionaryKey: "ProbeTarget") as? String
    static let endpoint = URL.documentsDirectory.appending(path: "connection.json")
    static let issuer = URL.documentsDirectory.appending(path: "issuer.der")
    static let report = URL.documentsDirectory.appending(path: "report.json")

    struct Input: Decodable {
        let address, token: String
        let book: CloudBook
        let text: String
    }
    struct Sample: Codable {
        let serviceMS, roundtripMS, modelMS, totalMS: Double
    }
    struct Report: Codable {
        let state: String
        let samples: [Sample]
        let generations: Int
    }
}

// Only the disposable app can trust this ephemeral issuer, provisioned over USB.
// Retain normal SSL policy, including the IP subject alternative name and validity.
extension NoRedirect {
    // This extension is in a different file from the delegate's conformance.
    @objc(URLSession:task:didReceiveChallenge:completionHandler:)
    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard Bundle.main.bundleIdentifier == Probe.id,
              task.originalRequest?.url?.scheme == "https",
              task.originalRequest?.url?.host == space.host,
              Probe.target == nil || (Probe.target == space.host && space.port == 8443),
              space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = space.serverTrust,
              let data = try? Data(contentsOf: Probe.issuer),
              let ca = SecCertificateCreateWithData(nil, data as CFData),
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [ca] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}

@main
struct IsolatedProbeApp: App {
    var body: some Scene { WindowGroup { ProbeScreen() } }
}

private struct ProbeScreen: View {
    @State private var status = "正在核对合成书架"
    @State private var detail = "请保持屏幕解锁，并允许访问本地网络。"
    @State private var samples: [Probe.Sample] = []
    @State private var started = false

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            Label("阅读助理 · 独立联调", systemImage: "book.closed").font(.headline)
            Text(status).font(.largeTitle.bold())
            Text(detail).font(.body)
            ProgressView(value: Double(samples.count), total: 10)
            if let last = samples.last {
                Text("第 \(samples.count) 轮 · 服务 \(Int(last.serviceMS)) ms · 总计 \(Int(last.totalMS)) ms")
                    .font(.subheadline.monospacedDigit())
            }
            Text("仅合成书架与模拟回答。不会访问个人书架。").font(.footnote).foregroundStyle(.secondary)
        }
        .padding(28)
        .task {
            guard !started, Bundle.main.bundleIdentifier == Probe.id else { return }
            started = true
            var phase = "input"
            do {
                let input = try JSONDecoder().decode(Probe.Input.self, from: Data(contentsOf: Probe.endpoint))
                try FileManager.default.removeItem(at: Probe.endpoint)
                try await run(input, phase: &phase)
                phase = "passed"
                status = "10 轮检索已通过"
                detail = "检索、引用定位和模拟回答均已核对。"
            } catch {
                status = "联调未完成"
                detail = "请检查本地网络和测试服务。"
                if let reason = error as? PersonalRAGError {
                    phase += "-" + String(describing: reason)
                }
            }
            let report = Probe.Report(state: phase, samples: samples, generations: LoopbackModel.generations)
            do { try JSONEncoder().encode(report).write(to: Probe.report, options: .atomic) }
            catch { detail = "联调报告无法保存。" }
        }
    }

    @MainActor private func run(_ input: Probe.Input, phase: inout String) async throws {
        // An isolated cellular build must match its single approved endpoint.
        if let target = Probe.target, input.address != "https://" + target + ":8443" {
            throw PersonalRAGError.invalid
        }
        let book = input.book
        guard book.valid, book.kind == "txt", input.text.hasPrefix("夜航"), input.text.contains("航标灯") else {
            throw PersonalRAGError.invalid
        }
        let id = ShelfFiles.syncUUID(book.id)
        let file = URL.temporaryDirectory.appending(path: "夜航.txt")
        try input.text.write(to: file, atomically: true, encoding: .utf8)
        if !FileManager.default.fileExists(atPath: Documents.original(id, pdf: false).path) {
            _ = try Documents.importFile(file, id: id)
        }
        guard try ShelfFiles.contentID(.init(id: id, pdf: false)) == book.id else { throw PersonalRAGError.invalid }
        let manifest = ShelfFiles.Catalog(version: 1, books: [book])
        try MobileCatalog(manifest: manifest, blocked: []).save()
        let origin = OfflineRAG.LocalBook(id: id, title: book.title, pdf: false)
        let selection = Passage(kind: .text, spans: [.init(page: 0, range: NSRange(location: 0, length: 2))], quote: "夜航")
        let mock = ModelSettings(baseURL: "https://model.invalid", key: "local-fixture-model")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LoopbackModel.self]
        let settings = try PersonalRAG(mode: .remote, ranking: .keyword, address: input.address,
                                       token: input.token, approvedModelURL: mock.baseURL).validated()
        phase = "status"
        status = "正在连接 Mac"
        let client = try PersonalRAGClient(settings)
        let state = try await client.status()
        guard state.state == .ready, state.capabilities.contains("keyword") else { throw PersonalRAGError.invalid }
        let mobile = MobileRetrieval(settings: settings, modelURL: mock.baseURL)
        let question = "只看当前文档，航标灯如何指示航道？"
        status = "正在核对原文和引用"
        for i in 1...10 {
            phase = "search"
            let start = ProcessInfo.processInfo.systemUptime
            let outcome = try await mobile.prepare(question: question, origin: origin, passage: selection, books: [origin])
            phase = "generation"
            let generation = ProcessInfo.processInfo.systemUptime
            var answer = ""
            try await ModelClient.stream(settings: mock, question: question, passage: selection,
                                         messages: outcome.context.messages, configuration: config) { answer += $0 }
            let finish = ProcessInfo.processInfo.systemUptime
            phase = "citation"
            guard LoopbackModel.generations == i, outcome.localOnly, outcome.route == .remote,
                  let hit = outcome.context.sources.first(where: { $0.evidenceID != nil }),
                  hit.method == "keyword", hit.version == book.id, hit.document == book.id, hit.number == 2,
                  let quote = hit.text, quote.contains("航标灯"), answer == "\(quote) [2]",
                  let located = ShelfFiles.locate(hit, local: id, pdf: false), located.quote == quote,
                  let service = outcome.serviceMS, let roundtrip = outcome.roundtripMS,
                  !outcome.context.messages.flatMap(\.values).contains(where: { $0.contains(input.token) })
            else { throw PersonalRAGError.invalid }
            samples.append(Probe.Sample(serviceMS: service, roundtripMS: roundtrip,
                                        modelMS: (finish - generation) * 1000, totalMS: (finish - start) * 1000))
        }
    }
}
