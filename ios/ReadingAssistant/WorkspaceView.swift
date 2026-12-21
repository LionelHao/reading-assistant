import SwiftUI
import WebKit

enum WorkspaceScreen: String, Identifiable {
    case start, writing, vault
    var id: String { rawValue }
}

struct WorkspaceView: View {
    let screen: WorkspaceScreen
    @Environment(\.dismiss) private var dismiss
    @State private var failed = false
    @State private var connected = WorkspaceClient.enabled

    var body: some View {
        Group {
            if !connected {
                NavigationStack {
                    PersonalRAGSettings(preferWorkspace: true, onConnected: { connected = true })
                        .toolbar { ToolbarItem(placement: .cancellationAction) {
                            Button("返回书架") { dismiss() }
                        } }
                }
            } else if !failed, let page = Bundle.main.url(forResource: "workspace", withExtension: "html") {
                WorkspacePage(screen: screen, page: page, close: { dismiss() }, failed: { failed = true })
            } else {
                ContentUnavailableView {
                    Label("个人工作区暂不可用", systemImage: "doc.badge.ellipsis")
                } description: {
                    Text("请重新打开，核对 Mac 上最后保存的内容。")
                } actions: { Button("返回书架") { dismiss() } }
            }
        }
        .interactiveDismissDisabled()
        .background(ReadingStyle.paper)
    }
}

private struct WorkspacePage: UIViewRepresentable {
    let screen: WorkspaceScreen
    let page: URL
    let close: () -> Void
    let failed: () -> Void

    func makeCoordinator() -> Bridge { Bridge(self) }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "workspace")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.allowsLinkPreview = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.loadFileURL(page, allowingReadAccessTo: page)
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Bridge) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "workspace", contentWorld: .page)
        coordinator.stop()
    }

    @MainActor final class Bridge: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
        let host: WorkspacePage
        let session = UUID()
        var pending: [UUID: Task<Void, Never>] = [:]
        init(_ host: WorkspacePage) { self.host = host }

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
            if method == "close" { replyHandler(true, nil); host.close(); return }
            let vault = ["vault:open", "vault:draft", "vault:preview", "vault:publish"]
            let writing = ["settings:companions", "sync:viewpoints", "quality:read", "quality:change",
                           "writing:list", "writing:get", "writing:create", "writing:project", "writing:idea",
                           "writing:sources", "writing:start-from-viewpoint", "writing:edit", "writing:change",
                           "writing:ask", "writing:progress", "writing:cancel", "writing:preview", "writing:publish", "writing:cancel-preview"]
            guard (host.screen == .vault ? vault : writing).contains(method) else {
                replyHandler(nil, "此页面不能执行该操作。"); return
            }
            let id = UUID()
            pending[id] = Task {
                defer { pending[id] = nil }
                do {
                    let data = try await WorkspaceClient.send(method, args, session: session)
                    try Task.checkCancellation()
                    replyHandler(String(decoding: data, as: UTF8.self), nil)
                } catch { replyHandler(nil, error.localizedDescription) }
            }
        }
    }
}
