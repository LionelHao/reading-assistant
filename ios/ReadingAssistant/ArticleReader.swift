import Foundation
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
        let header = "<header><h1>\(escaped(title))</h1><p>\(escaped(attribution))</p></header>"
        return Self.shell(header: header, body: html.isEmpty ? "<div class='plain'>" + escaped(text) + "</div>" : html)
    }

    // TXT sections are inserted as text nodes in the isolated script world. Parsing them as
    // markup would change CRLF offsets, which are significant in existing saved selections.
    static var plainDocument: String { shell(header: "", body: "") }

    private static func shell(header: String, body: String) -> String {
        """
        <!doctype html><html lang="zh"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <style>
        :root { color-scheme:light dark; --paper:#fffdf7; --ink:#25291f; --accent:#193e30; --subtle:#677267 }
        @media(prefers-color-scheme:dark) {
            :root { --paper:#20241f; --ink:#ecece5; --accent:#c1d9c3; --subtle:#b5c0b3 }
        }
        html,body { margin:0; width:100%; height:100%; overflow:clip; background:var(--paper); color:var(--ink) }
        body { touch-action:pan-y pinch-zoom; -webkit-text-size-adjust:100% }
        #spread { position:absolute; inset:0; overflow:clip; background:var(--paper); transform-origin:left center }
        #flow { position:absolute; column-count:1; column-fill:auto; text-align:justify; line-break:strict;
            font:19px/1.8 "Songti SC","STSong",Georgia,serif; letter-spacing:.016em; overflow-wrap:anywhere }
        #flow header { break-inside:avoid; text-align:center; -webkit-user-select:none }
        #flow header p { font:14px/1.45 -apple-system,sans-serif; color:var(--subtle) }
        .plain { white-space:pre-wrap }
        h1,h2,h3,h4 { color:var(--accent); line-height:1.4; margin:0 0 .5em; break-after:avoid }
        h1 { font-size:1.52em } h2 { font-size:1.32em }
        p { margin:0 0 .6em; widows:1; orphans:1 }
        ul,ol { padding-inline-start:1.4em }
        img,svg,video { display:block; margin:.6em auto; max-width:100%; max-height:var(--image-height);
            height:auto; object-fit:contain; break-inside:avoid }
        figure { margin:1em 0 } figcaption { color:var(--subtle); font-size:.8em; text-align:center }
        blockquote { margin:.8em .2em; padding:0 .8em; border-left:3px solid var(--subtle) }
        pre { font-size:.87em; white-space:pre-wrap; white-space:break-spaces }
        table { display:block; overflow:auto; max-height:var(--image-height); break-inside:avoid; touch-action:auto }
        #folios { position:absolute; inset:auto 0 12px 0; display:flex; pointer-events:none;
            color:var(--subtle); font:14px Georgia,serif; -webkit-user-select:none }
        #folios span { flex:1; text-align:center }
        ::highlight(discussion-marks),::highlight(reading-source) { background:#f7e4a3; color:#24251e }
        ::highlight(continuation),::selection { background:#cce4d4; color:#173622 }
        </style></head><body><div id="spread">
        <main id="flow">\(header)<article id="saved-article">\(body)</article></main>
        <div id="folios" aria-hidden="true"></div></div></body></html>
        """
    }
}
