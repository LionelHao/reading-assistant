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
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: book-paper://texture; font-src book-paper://font; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <style>
        \(BookPaper.css)
        :root { color-scheme:only light; --paper:var(--book-sheet,#fffdf7); --ink:var(--book-ink,#27281f);
            --accent:#1d3127; --subtle:#626c63 }
        html,body { margin:0; width:100%; height:100%; overflow:clip; background:var(--paper); color:var(--ink) }
        body { touch-action:pan-y pinch-zoom; -webkit-text-size-adjust:100% }
        #spread { position:absolute; inset:0; overflow:clip; transform-origin:left center;
            background-color:var(--paper); background-image:var(--page-edge,none),var(--fibres,none);
            background-size:100% 100%,192px 192px }
        #spread[data-columns="2"][data-motion="curl"]::before {
            content:""; position:absolute; inset:0; pointer-events:none;
            background:var(--book-fold) center / clamp(44px,5.2%,76px) 100% no-repeat }
        #flow { position:absolute; column-count:1; column-fill:auto; text-align:justify; line-break:strict;
            font:19px/1.83 var(--song,"Songti SC",STSong,Georgia,serif); letter-spacing:.018em; overflow-wrap:anywhere }
        #flow header { break-inside:avoid; text-align:center; -webkit-user-select:none }
        #flow header p { font:14px/1.45 -apple-system,sans-serif; color:var(--subtle) }
        .plain { white-space:pre-wrap }
        h1,h2,h3,h4 { color:var(--accent); line-height:1.4; margin:0 0 .5em; break-after:avoid; letter-spacing:.07em }
        h1 { font-size:1.52em } h2 { font-size:1.32em }
        #saved-article.epub > h2 { text-align:center; margin:.75em 0 .65em }
        #saved-article.epub > h2:first-child { margin-top:0; font-size:1.48em }
        p { margin:0 0 .6em; widows:1; orphans:1 }
        ul,ol { padding-inline-start:1.4em }
        img,svg,video { display:block; margin:.6em auto; max-width:100%; max-height:var(--image-height);
            height:auto; object-fit:contain; break-inside:avoid }
        figure { margin:1em 0 } figcaption { color:var(--subtle); font-size:.8em; text-align:center }
        blockquote { margin:.8em .2em; padding:0 .8em; border-left:3px solid var(--subtle) }
        pre { font-size:.87em; white-space:pre-wrap; white-space:break-spaces }
        .epub pre.epub-code {
            font:.84em/1.55 ui-monospace,Menlo,monospace; letter-spacing:0; color:var(--accent);
            text-align:left; text-indent:0; margin:.7em 0 .95em; padding:.7em .85em;
            border-inline-start:3px solid #719483; border-radius:0 .35em .35em 0;
            background:rgba(91,143,120,.1); white-space:pre-wrap; overflow-wrap:anywhere;
            tab-size:4; -webkit-box-decoration-break:clone; box-decoration-break:clone }
        .epub-code code { font:inherit }
        .epub-code [data-space]::before { content:attr(data-space) }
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

// The archive is kept as an original. Only Mac-extracted text and embedded
// bitmaps reach WebKit. Offsets count UTF-16 units, including paragraph breaks.
struct EpubMetadata: Codable {
    let digest: String
    let size: Int64
    let byline: String
}

struct EpubSnapshot: Decodable {
    struct Code: Decodable {
        struct Gap: Decodable {
            let at: Int
            let space: String
        }
        let continued: Bool
        let gaps: [Gap]
    }
    struct Block: Decodable {
        let end, image: Int?
        let heading: Bool?
        let label, alt: String?
        let code: Code?

        func hasSameContent(as other: Block) -> Bool {
            end == other.end && image == other.image && heading == other.heading &&
                label == other.label && alt == other.alt
        }
    }
    struct Chapter {
        let offset: Int
        let title: String
    }

    let text: String
    let blocks: [Block]
    let images: [String]

    var chapters: [Chapter] {
        var offset = 0
        return blocks.compactMap { block in
            defer { if let end = block.end { offset = end } }
            guard let name = block.label, !name.isEmpty else { return nil }
            return Chapter(offset: offset + (offset > 0 && block.end != nil ? 2 : 0), title: name)
        }
    }

    var layout: [String: Any] {
        let parts: [[String: Any]] = blocks.map { block in
            guard let end = block.end else { return ["image": block.image ?? -1, "alt": block.alt ?? ""] }
            var part: [String: Any] = ["end": end, "heading": block.heading == true]
            if let code = block.code {
                let gaps: [[String: Any]] = code.gaps.map { ["at": $0.at, "space": $0.space] }
                part["code"] = ["continued": code.continued, "gaps": gaps] as [String: Any]
            }
            return part
        }
        return ["blocks": parts, "images": images]
    }

    static func metadataFile(_ id: UUID) -> URL { Documents.directory(id).appending(path: "epub-meta.json") }
    static func exists(_ id: UUID) -> Bool { FileManager.default.fileExists(atPath: metadataFile(id).path) }

    static func decode(_ bytes: Data) throws -> Self {
        let book = try JSONDecoder().decode(Self.self, from: bytes)
        let invalid = ReadingError.message("EPUB 图文数据不完整。")
        let text = book.text as NSString
        guard text.length > 0, book.blocks.count <= 100_000,
              book.images.allSatisfy({ image in
                  ["jpeg", "png", "webp", "gif"].contains { image.hasPrefix("data:image/" + $0 + ";base64,") }
              }) else { throw invalid }
        var offset = 0
        var previousWasCode = false
        var remainingGaps = 100_000
        for part in book.blocks {
            defer { previousWasCode = part.code != nil }
            if let end = part.end {
                guard part.image == nil, end > offset, end <= text.length,
                      offset == 0 || (end > offset + 2 && text.substring(with: NSRange(location: offset, length: 2)) == "\n\n")
                else { throw invalid }
                if let code = part.code {
                    guard !code.continued || previousWasCode, code.gaps.count <= remainingGaps else { throw invalid }
                    remainingGaps -= code.gaps.count
                    let start = offset == 0 ? 0 : offset + 2
                    var last = -1
                    for gap in code.gaps {
                        guard gap.at > last, gap.at < end - start,
                              gap.at == 0 || text.character(at: start + gap.at) == 32,
                              !gap.space.isEmpty, gap.space.utf8.allSatisfy({ $0 == 32 || $0 == 9 || $0 == 10 })
                        else { throw invalid }
                        last = gap.at
                    }
                }
                offset = end
            } else if part.code == nil, let image = part.image, book.images.indices.contains(image) { continue }
            else { throw invalid }
        }
        guard offset == text.length else { throw invalid }
        return book
    }

    static func read(_ id: UUID) throws -> Self {
        try decode(Data(contentsOf: Documents.directory(id).appending(path: "epub-v1.json")))
    }

    private static func verifiedSnapshot(_ meta: EpubMetadata, from dir: URL) throws -> Data {
        let bytes = try PilotFiles.read(dir.appending(path: "epub-v1.json"), limit: 256 * 1024 * 1024)
        guard bytes.count == meta.size, SHA256.hash(data: bytes).map({ String(format: "%02x", $0) }).joined() == meta.digest
        else { throw ReadingError.message("等待 iCloud 下载完整 EPUB。") }
        return bytes
    }

    // A layout-only update must not change any saved range, chapter or image.
    static func refreshLayout(_ book: CloudBook, from dir: URL, id: UUID) throws {
        guard let meta = book.epub, exists(id) else { return }
        let previous = try JSONDecoder().decode(EpubMetadata.self, from: Data(contentsOf: metadataFile(id)))
        guard previous.digest != meta.digest else { return }
        let bytes = try verifiedSnapshot(meta, from: dir)
        let next = try decode(bytes)
        guard next.blocks.contains(where: { $0.code != nil }) else { return }
        let current = try read(id)
        guard current.text.utf8.elementsEqual(next.text.utf8), current.images == next.images,
              current.blocks.elementsEqual(next.blocks, by: { $0.hasSameContent(as: $1) })
        else { throw ReadingError.message("EPUB 正文有变化，保留本机排版。") }
        try bytes.write(to: Documents.directory(id).appending(path: "epub-v1.json"), options: .atomic)
        try JSONEncoder().encode(meta).write(to: metadataFile(id), options: .atomic)
    }

    static func install(_ book: CloudBook, from dir: URL, id: UUID) throws {
        let invalid = ReadingError.message("等待 iCloud 下载完整 EPUB。")
        guard let meta = book.epub else { throw invalid }
        let original = try PilotFiles.read(dir.appending(path: "original.epub"), limit: 128 * 1024 * 1024)
        var hash = SHA256()
        hash.update(data: Data("epub\0".utf8))
        hash.update(data: original)
        guard original.count == book.size, hash.finalize().map({ String(format: "%02x", $0) }).joined() == book.id
        else { throw invalid }
        let bytes = try verifiedSnapshot(meta, from: dir)
        let snapshot = try decode(bytes)
        let local = Documents.directory(id)
        try FileManager.default.createDirectory(at: local, withIntermediateDirectories: true)
        try original.write(to: local.appending(path: "original.epub"), options: .atomic)
        try bytes.write(to: local.appending(path: "epub-v1.json"), options: .atomic)
        try snapshot.text.write(to: local.appending(path: "reader.txt"), atomically: true, encoding: .utf8)
        try JSONEncoder().encode(meta).write(to: metadataFile(id), options: .atomic)
        try book.id.write(to: ShelfFiles.stamp(id), atomically: true, encoding: .utf8)
    }
}
