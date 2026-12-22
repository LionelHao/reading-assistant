import SwiftUI
import WebKit

enum WorkspaceScreen: String, Identifiable {
    case start, writing, vault, highlights
    var id: String { rawValue }
}

struct WorkspaceView: View {
    let screen: WorkspaceScreen
    var launch = HighlightLaunch()
    var onClose: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var failed = false
    @State private var destination: ReaderHighlight?
    @State private var connected = WorkspaceClient.enabled

    private func close() { if let onClose { onClose() } else { dismiss() } }

    var body: some View {
        Group {
            if !connected {
                NavigationStack {
                    PersonalRAGSettings(preferWorkspace: true, onConnected: { connected = true })
                        .toolbar { ToolbarItem(placement: .cancellationAction) {
                            Button { close() } label: {
                                Label("返回书架", systemImage: "books.vertical")
                            }
                        } }
                }
            } else if !failed, let page = Bundle.main.url(forResource: "workspace", withExtension: "html") {
                WorkspacePage(screen: screen, launch: launch, page: page,
                              open: { destination = $0 }, close: close, failed: { failed = true })
            } else {
                ContentUnavailableView {
                    Label("个人工作区暂不可用", systemImage: "doc.badge.ellipsis")
                } description: {
                    Text("请重新打开，核对 Mac 上最后保存的内容。")
                } actions: { Button("返回书架") { close() }.buttonStyle(ReadingAction()) }
            }
        }
        .fullScreenCover(item: $destination) { mark in
            if mark.kind == "work" || mark.kind == "note" {
                WorkspaceView(screen: mark.kind == "work" ? .writing : .vault,
                              launch: HighlightLaunch(reveal: mark))
            } else {
                #if !READER_CHECKS
                HighlightSourceView(item: mark)
                #endif
            }
        }
        .interactiveDismissDisabled()
        .tint(ReadingStyle.accent)
        .background(ReadingStyle.paper)
    }
}

private struct WorkspacePage: UIViewRepresentable {
    let screen: WorkspaceScreen
    let launch: HighlightLaunch
    let page: URL
    let open: (ReaderHighlight) -> Void
    let close: () -> Void
    let failed: () -> Void

    func makeCoordinator() -> Bridge { Bridge(self) }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(PaperAssets(), forURLScheme: "book-paper")
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "workspace")
        let view = WKWebView(frame: .zero, configuration: config)
        view.underPageBackgroundColor = ReadingStyle.pageColor
        view.navigationDelegate = context.coordinator
        view.allowsLinkPreview = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        if screen == .highlights {
            launch.dismissal.request = { [weak view] in
                guard let view else { return }
                view.evaluateJavaScript("document.dispatchEvent(new Event('reader-close'))")
            }
        }
        view.loadFileURL(page, allowingReadAccessTo: page)
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Bridge) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "workspace", contentWorld: .page)
        coordinator.host.launch.dismissal.request = nil
        coordinator.stop()
    }

    @MainActor final class Bridge: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
        let host: WorkspacePage
        let session = UUID()
        var pending: [UUID: Task<Void, Never>] = [:]
        private let configuration = try? PersonalRAG.load()
        init(_ host: WorkspacePage) { self.host = host }

        private func highlightCall(_ method: String, _ args: [Any]) throws -> Any {
            guard let configuration, configuration.mode == .workspace, try PersonalRAG.load() == configuration
            else { throw PersonalRAGError.revoked }
            switch method {
            case "highlights": return host.launch.parameters
            case "highlight-color":
                guard let id = args.first as? String, !id.isEmpty, id.utf8.count < 128 else { throw PersonalRAGError.invalid }
                UserDefaults.standard.set(id, forKey: HighlightLaunch.colorKey)
                return true
            case "highlight-locate":
                guard let value = args.first as? [String: Any], JSONSerialization.isValidJSONObject(value)
                else { throw PersonalRAGError.invalid }
                let mark = try JSONDecoder().decode(ReaderHighlight.self, from: JSONSerialization.data(withJSONObject: value))
                guard mark.active, mark.id != host.launch.reveal?.id, ["book", "work", "note"].contains(mark.kind) else { return false }
                host.open(mark)
                return true
            default: return try HighlightArchive.offline(method, arguments: args, config: configuration)
            }
        }

        func stop() { for task in pending.values { task.cancel() } }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            let allowed = action.targetFrame?.isMainFrame == true && action.request.url == host.page
            decisionHandler(allowed ? .allow : .cancel)
        }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { stop(); host.failed() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { host.failed() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                     withError error: Error) { host.failed() }

        func userContentController(_ userContentController: WKUserContentController,
                                   didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            guard message.frameInfo.isMainFrame, message.frameInfo.request.url == host.page,
                  message.webView?.url == host.page,
                  let body = message.body as? [String: Any], let method = body["method"] as? String,
                  let args = body["args"] as? [Any] else { replyHandler(nil, "页面无效。"); return }
            if method == "screen" { replyHandler(host.screen.rawValue, nil); return }
            if method == "close" {
                if host.screen == .highlights, let configuration, (try? PersonalRAG.load()) == configuration {
                    host.launch.dismissal.dock = HighlightDock(args)
                }
                replyHandler(true, nil)
                host.close()
                return
            }
            if ["highlights", "highlight-color", "highlight-locate", "highlight-offline", "highlight-synced"].contains(method) {
                do { replyHandler(try highlightCall(method, args), nil) }
                catch { replyHandler(nil, "无法访问此工作区的划线或草稿，请核对连接。") }
                return
            }
            let highlights = ["highlights:read", "highlights:change", "highlights:ask", "settings:companions", "quality:read", "quality:change"]
            let vault = ["vault:open", "vault:draft", "vault:preview", "vault:publish"]
            let writing = ["settings:companions", "sync:viewpoints", "quality:read", "quality:change",
                           "writing:list", "writing:get", "writing:create", "writing:project", "writing:idea",
                           "writing:sources", "writing:start-from-viewpoint", "writing:edit", "writing:change",
                           "writing:ask", "writing:progress", "writing:cancel", "writing:preview", "writing:publish", "writing:cancel-preview"]
            let allowed = host.screen == .highlights ? [] : (host.screen == .vault ? vault : writing)
            guard allowed.contains(method) || highlights.contains(method) else {
                replyHandler(nil, "此页面不能执行该操作。"); return
            }
            let id = UUID()
            pending[id] = Task {
                defer { pending[id] = nil }
                do {
                    guard let configuration, try PersonalRAG.load() == configuration else { throw PersonalRAGError.revoked }
                    let data = try await WorkspaceClient.send(method, args, session: session)
                    try Task.checkCancellation()
                    replyHandler(String(decoding: data, as: UTF8.self), nil)
                } catch { replyHandler(nil, error.localizedDescription) }
            }
        }
    }
}
