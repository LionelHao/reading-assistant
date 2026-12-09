import Foundation
import SwiftUI
import WebKit
import CryptoKit

struct ArticleMetadata: Codable {
    let digest, url, byline: String
    var sourceURL: URL? {
        guard let link = URL(string:url), ["http","https"].contains(link.scheme?.lowercased()),
              link.host != nil else { return nil }
        return link
    }
}

struct ArticleSnapshot: Codable {
    let html, text: String

    static func bodyFile(_ id: UUID) -> URL { Documents.directory(id).appending(path:"article-v1.json") }
    static func metadataFile(_ id: UUID) -> URL { Documents.directory(id).appending(path:"article-meta.json") }

    static func install(_ book: CloudBook, from dir: URL, id: UUID) throws {
        guard let meta = book.article else { throw ReadingError.message("缺少文章信息。") }
        let bytes = try PilotFiles.read(dir.appending(path:"article-v1.json"), limit:128 * 1024 * 1024)
        guard bytes.count == book.size, SHA256.hash(data:bytes).map({String(format:"%02x",$0)}).joined() == meta.digest else {
            throw ReadingError.message("等待 iCloud 下载完整文章。")
        }
        let article = try JSONDecoder().decode(Self.self,from:bytes)
        guard !article.html.isEmpty || !article.text.isEmpty else { throw ReadingError.message("文章快照为空。") }
        let local = Documents.directory(id)
        try FileManager.default.createDirectory(at:local,withIntermediateDirectories:true)
        try bytes.write(to:bodyFile(id),options:.atomic)
        try article.text.write(to:local.appending(path:"reader.txt"),atomically:true,encoding:.utf8)
        try JSONEncoder().encode(meta).write(to:metadataFile(id),options:.atomic)
        try book.id.write(to:ShelfFiles.stamp(id),atomically:true,encoding:.utf8)
    }

    static func read(_ id: UUID) throws -> Self { try JSONDecoder().decode(Self.self,from:Data(contentsOf:bodyFile(id))) }
    static func metadata(_ id: UUID) throws -> ArticleMetadata {
        try JSONDecoder().decode(ArticleMetadata.self,from:Data(contentsOf:metadataFile(id)))
    }

    func document(title: String, meta: ArticleMetadata) -> String {
        func escaped(_ text: String) -> String {
            text.replacingOccurrences(of:"&",with:"&amp;").replacingOccurrences(of:"<",with:"&lt;").replacingOccurrences(of:">",with:"&gt;")
        }
        let attribution = [meta.byline,meta.sourceURL?.host ?? ""].filter { !$0.isEmpty }.joined(separator:" · ")
        return """
        <!doctype html><html lang="zh"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <style>:root{color-scheme:light dark}body{margin:22px;color:#232822;background:#f8f6ee;font:18px/1.7 Georgia,serif;overflow-wrap:anywhere}
        @media(prefers-color-scheme:dark){body{color:#ecece5;background:#20241f}}h1{font-size:1.52em;line-height:1.35}header p{font:14px -apple-system;color:#727970}
        img,svg,video{max-width:100%;height:auto}figure{margin:1em 0}pre,table{display:block;overflow:auto}
        ::highlight(discussion-marks){background:#ffdb70;color:#24251e}
        ::highlight(reading-source){background:#ffdb70;color:#24251e}</style></head><body>
        <header><h1>\(escaped(title))</h1><p>\(escaped(attribution))</p></header>
        <article id="saved-article">\(html.isEmpty ? "<pre>" + escaped(text) + "</pre>" : html)</article></body></html>
        """
    }
}

struct ArticleReader: UIViewRepresentable {
    let html: String
    let jump: SourceJump?
    var passages: [Passage] = []
    let onSelect: (Passage?) -> Void
    let onMissingQuote: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let controller = config.userContentController
        let coordinator = context.coordinator
        controller.add(coordinator, contentWorld:.defaultClient, name:"articleSelection")
        if let file = Bundle.main.url(forResource:"article-dom",withExtension:"js"),
           let library = try? String(contentsOf:file,encoding:.utf8) {
            controller.addUserScript(WKUserScript(source:library + Self.observeSelection,
                injectionTime:.atDocumentEnd,forMainFrameOnly:true,in:.defaultClient))
        }
        let view = WKWebView(frame:.zero,configuration:config)
        view.navigationDelegate = coordinator
        view.isOpaque = false
        view.loadHTMLString(html,baseURL:nil)
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.reveal(view)
    }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName:"articleSelection",contentWorld:.defaultClient)
        view.navigationDelegate = nil
    }

    private static let observeSelection = """
    const article = document.getElementById('saved-article');
    const heading = article.querySelector('h1,h2');
    if (heading && heading.textContent.trim() === document.querySelector('header h1').textContent) heading.remove();
    document.addEventListener('selectionchange', () => {
      const s = getSelection();
      const hit = s.rangeCount ? ReadingArticle.selection(article,s.getRangeAt(0)) : null;
      window.webkit.messageHandlers.articleSelection.postMessage(hit || {});
    });
    """
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var parent: ArticleReader
        private var ready = false
        private var lastJump: UUID?
        private var drawn: [Passage] = []
        init(_ parent: ArticleReader) { self.parent = parent }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let hit = message.body as? [String:Any],
                  let quote = hit["text"] as? String, !quote.isEmpty,
                  let start = hit["start"] as? Int, start >= 0 else { parent.onSelect(nil); return }
            parent.onSelect(Passage(kind:.web,spans:[.init(page:0,range:NSRange(location:start,length:quote.utf16.count))],
                quote:quote,preceding:hit["sourcePrefix"] as? String,following:hit["sourceSuffix"] as? String))
        }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            reveal(webView)
        }
        private func reference(_ passage: Passage) -> [String: Any] {
            var ref: [String: Any] = ["text": passage.quote, "sourcePrefix": passage.preceding ?? "",
                                      "sourceSuffix": passage.following ?? ""]
            if let span = passage.spans.first, span.fits(Int.max) {
                ref["start"] = span.range.location
                ref["end"] = NSMaxRange(span.range)
            }
            return ref
        }
        func reveal(_ view: WKWebView) {
            guard ready else { return }
            let passages = parent.passages.filter { $0.kind == .web }
            if passages != drawn {
                drawn = passages
                view.callAsyncJavaScript("""
                const article = document.getElementById('saved-article');
                const ranges = refs.map(ref => ReadingArticle.locate(article, ref)).filter(Boolean);
                CSS.highlights.set('discussion-marks', new Highlight(...ranges));
                """, arguments: ["refs": passages.map(reference)], in: nil, in: .defaultClient, completionHandler: nil)
            }
            guard let jump = parent.jump else {
                if lastJump != nil {
                    lastJump = nil
                    view.evaluateJavaScript("if (globalThis.CSS?.highlights) CSS.highlights.delete('reading-source'); else getSelection().removeAllRanges();",
                                            in: nil, in: .defaultClient, completionHandler: nil)
                }
                return
            }
            guard jump.id != lastJump else { return }
            lastJump = jump.id
            view.callAsyncJavaScript("""
            const range = ReadingArticle.locate(document.getElementById('saved-article'),ref);
            if (!range) return false;
            if (globalThis.Highlight && CSS.highlights) CSS.highlights.set('reading-source',new Highlight(range));
            else { const s=getSelection(); s.removeAllRanges(); s.addRange(range); }
            const rect = range.getBoundingClientRect(); window.scrollBy(0,rect.top-window.innerHeight*0.28);
            return true;
            """, arguments:["ref":reference(jump.passage)], in:nil, in:.defaultClient) { [weak self] result in
                guard let self, self.lastJump == jump.id else { return }
                if (try? result.get() as? Bool) != true { self.parent.onMissingQuote() }
            }
        }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            // Opening the source site is a separate explicit action in the reader menu.
            let url = action.request.url
            decisionHandler(action.targetFrame?.isMainFrame == true && url?.absoluteString == "about:blank" ? .allow : .cancel)
        }
    }
}
