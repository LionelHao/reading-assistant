import SwiftUI
import WebKit

// WKWebView runs in a separate process and cannot see UIAppFonts. Match two
// complete URLs only, so neither document needs read access to the bundle.
final class PaperAssets: NSObject, WKURLSchemeHandler {
    static func resource(for url: URL) -> (file: String, mime: String)? {
        switch url.absoluteString {
        case "book-paper://font/serif.otf": ("NotoSerifSC-VF.otf", "font/otf")
        case "book-paper://texture/fibres.png": ("fibres.png", "image/png")
        default: nil
        }
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, let resource = Self.resource(for: url),
              let file = BookPaper.file(resource.file),
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                  headerFields: ["Content-Type": resource.mime, "Access-Control-Allow-Origin": "*"]) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        do {
            let data = try Data(contentsOf: file, options: .mappedIfSafe)
            task.didReceive(response)
            task.didReceive(data)
            task.didFinish()
        } catch { task.didFailWithError(URLError(.cannotOpenFile)) }
    }

    // Synchronous delivery leaves no background work to cancel.
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

struct FlowLeaf: Equatable {
    let start: Int
    let preview: String
}

struct FlowRequest {
    let id = UUID()
    let action: Action
    enum Action { case page(Int), extend(Passage), cancel }
}

// DOM text ranges and the existing TXT section model both count UTF-16 units. A display
// page can start mid-section or include several sections, so never persist its page number.
struct FlowText {
    private let sections: [String]
    private let starts: [Int]
    private let length: Int
    var kind: Passage.Kind { sections.isEmpty ? .web : .text }

    init(sections: [String]) {
        self.sections = sections
        var offset = 0
        starts = sections.map { section in
            defer { offset += section.utf16.count }
            return offset
        }
        length = offset
    }

    func offset(for passage: Passage) -> Int? {
        guard passage.kind == kind, let first = passage.spans.first else { return nil }
        if kind == .web { return first.fits(Int.max) && first.page == 0 ? first.range.location : nil }
        guard sections.indices.contains(first.page), first.fits(sections[first.page].utf16.count) else { return nil }
        return starts[first.page] + first.range.location
    }

    func selection(start: Int, quote: String, before: String?, after: String?) -> Passage? {
        let range = NSRange(location: start, length: quote.utf16.count)
        guard start >= 0, !quote.isEmpty, range.length <= Int.max - start else { return nil }
        if kind == .web {
            return Passage(kind: .web, spans: [.init(page: 0, range: range)], quote: quote,
                           preceding: before, following: after)
        }
        guard NSMaxRange(range) <= length, let first = starts.lastIndex(where: { $0 <= start }) else { return nil }
        var spans: [Passage.Span] = []
        var selected = ""
        for page in first..<sections.count {
            if starts[page] >= NSMaxRange(range) { break }
            if sections[page].isEmpty { continue }
            let part = sections[page] as NSString
            let left = max(0, start - starts[page])
            let right = min(part.length, NSMaxRange(range) - starts[page])
            let span = NSRange(location: left, length: right - left)
            guard span.length > 0, Range(span, in: sections[page]) != nil else { return nil }
            spans.append(.init(page: page, range: span))
            selected += part.substring(with: span)
        }
        guard let last = spans.last, selected.utf16.elementsEqual(quote.utf16) else { return nil }
        var result = Passage(kind: .text, spans: spans, quote: selected)
        result.includeNeighbors(firstText: sections[first], lastText: sections[last.page])
        return result
    }
}

struct PagedArticle: UIViewRepresentable {
    let epub: EpubSnapshot?
    let html: String?
    let sections: [String]
    let fontSize: Int
    let columns: Int
    let motion: String
    let initialOffset: Int
    let request: FlowRequest?
    let jump: SourceJump?
    let passages: [Passage]
    let onLayout: ([FlowLeaf], Int, Int) -> Void
    let onTurn: (Int, Int) -> Void
    let onSelect: (Passage?, Bool) -> Void
    let onOpenMark: (Passage) -> Void
    let onError: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(PaperAssets(), forURLScheme: "book-paper")
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.dataDetectorTypes = []
        let controller = config.userContentController
        let coordinator = context.coordinator
        controller.add(coordinator, contentWorld: .defaultClient, name: "readingPage")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = coordinator
        view.isOpaque = false
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        do {
            let sources = try ["article-dom", "reader-pages"].map { name -> String in
                guard let file = Bundle.main.url(forResource: name, withExtension: "js") else {
                    throw ReadingError.message("缺少离线分页组件。")
                }
                return try String(contentsOf: file, encoding: .utf8)
            }
            controller.addUserScript(WKUserScript(source: sources.joined(separator: "\n"),
                injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
            view.loadHTMLString(html ?? ArticleSnapshot.plainDocument, baseURL: nil)
        } catch {
            DispatchQueue.main.async { onError("无法加载离线分页组件。") }
        }
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update(view)
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "readingPage", contentWorld: .defaultClient)
        view.navigationDelegate = nil
        view.stopLoading()
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var parent: PagedArticle
        private let text: FlowText
        private var ready = false
        private var loaded = false
        private var lastFont = 0
        private var lastColumns = 0
        private var lastMotion = ""
        private var lastRequest: UUID?
        private var lastJump: UUID?
        private var marks: [Passage] = []
        private var leafCount = 0

        init(_ parent: PagedArticle) {
            self.parent = parent
            text = FlowText(sections: parent.sections)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            // Only the initial local document may load. Source links belong in the native menu.
            let local = action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
            decisionHandler(!ready && local ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            update(webView)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            ready = false
            parent.onError("排版进程已中断，请返回书架重新打开。")
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            parent.onError("无法打开本机正文。")
        }

        private func reference(_ passage: Passage) -> [String: Any] {
            var ref: [String: Any] = ["text": passage.quote, "sourcePrefix": passage.preceding ?? "",
                                      "sourceSuffix": passage.following ?? ""]
            if let offset = text.offset(for: passage) { ref["start"] = offset }
            if let hex = passage.highlightHex { ref["color"] = hex }
            return ref
        }

        func update(_ view: WKWebView) {
            guard ready else { return }
            var input: [String: Any] = [:]
            if !loaded {
                input["offset"] = max(0, parent.initialOffset)
                if let epub = parent.epub { input["epub"] = epub.layout }
                if parent.html == nil { input["sections"] = parent.sections }
            }
            if lastColumns != parent.columns || lastFont != parent.fontSize {
                lastColumns = parent.columns
                lastFont = parent.fontSize
                input["columns"] = lastColumns
                input["font"] = lastFont
            }
            if lastMotion != parent.motion {
                lastMotion = parent.motion
                input["motion"] = lastMotion
            }
            let passages = parent.passages.filter { $0.kind == text.kind }
            if passages != marks {
                marks = passages
                input["marks"] = marks.map(reference)
            }
            if let request = parent.request, lastRequest != request.id {
                lastRequest = request.id
                switch request.action {
                case .page(let page): input["page"] = page
                case .extend(let previous):
                    input["resume"] = reference(previous)
                    input["extend"] = true
                case .cancel: input["cancel"] = true
                }
            }
            if parent.jump?.id != lastJump {
                lastJump = parent.jump?.id
                if let jump = parent.jump { input["jump"] = reference(jump.passage) }
                else { input["jump"] = NSNull() }
            }
            guard !input.isEmpty else { return }
            loaded = true
            view.callAsyncJavaScript("ReadingPages.update(input)", arguments: ["input": input],
                                     in: nil, in: .defaultClient) { [weak self] result in
                if case .failure = result { self?.parent.onError("无法完成正文排版。") }
            }
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let input = message.body as? [String: Any],
                  let action = input["action"] as? String else { return }
            switch action {
            case "layout":
                guard let starts = input["starts"] as? [Int], let labels = input["labels"] as? [String],
                      starts.count == labels.count, starts.first == 0, zip(starts, starts.dropFirst()).allSatisfy(<=),
                      let page = input["page"] as? Int, starts.indices.contains(page),
                      let anchor = input["anchor"] as? Int, anchor >= 0 else {
                    parent.onError("无法读取排版页码。")
                    return
                }
                leafCount = starts.count
                parent.onLayout(zip(starts, labels).map { FlowLeaf(start: $0, preview: $1) }, page, anchor)
            case "turn":
                if let page = input["page"] as? Int, page >= 0, page < leafCount,
                   let anchor = input["anchor"] as? Int, anchor >= 0 { parent.onTurn(page, anchor) }
            case "save":
                guard let quote = input["text"] as? String, let start = input["start"] as? Int,
                      let passage = text.selection(start: start, quote: quote, before: input["sourcePrefix"] as? String,
                                                   after: input["sourceSuffix"] as? String)
                else { parent.onSelect(nil, false); return }
                parent.onSelect(passage, input["canExtend"] as? Bool == true)
            case "open":
                if let index = input["index"] as? Int, marks.indices.contains(index) { parent.onOpenMark(marks[index]) }
            case "missing": parent.onError("已打开资料，未能唯一定位这段引用。")
            default: break
            }
        }
    }
}
