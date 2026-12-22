import CoreText
import Foundation
import PDFKit
import UIKit

@MainActor enum UniversalReaderChecks {
    static func run() throws {
        try ShelfChecks.run()
        try checkPaper()
        try checkHighlights()
        func layout(_ width: CGFloat, _ page: Int, _ choice: String = "auto",
                    size: Int = 20, pdf: Bool = false, height: CGFloat = 800) -> ReaderLayout {
            ReaderLayout(width: width, height: height, size: size, layout: choice, pdf: pdf, page: page, count: 7)
        }
        precondition(layout(390, 1, "double").columns == 1)
        precondition(layout(834, 1).first == 1 && layout(834, 1, "double").first == 0)
        precondition(layout(1032, 1, height: 1340).columns == 1)
        precondition(layout(1032, 1, "double", height: 1340).columns == 2)
        precondition(layout(1194, 1).label == "1–2 / 7" && layout(1194, 1).adjacent(-1) == nil)
        precondition(layout(1194, 1).adjacent(1) == 2 && layout(1194, 20).first == 6)
        precondition(layout(1194, 6).progress == 100 && layout(1194, 6).adjacent(1) == nil)
        precondition(layout(1194, 3, "single").columns == 1 && layout(1194 - 400, 3).columns == 1)
        precondition(layout(1194, 3, size: 32).columns == 1 && layout(1194, 3, size: 32, pdf: true).columns == 2)

        let id = UUID()
        let text = String(repeating: "书", count: 2999) + "📖原文📖原文"
        let pages = Documents.sections(text), flow = FlowText(sections: pages)
        let defaults = UserDefaults.standard
        defaults.register(defaults: [ReaderPosition.key(id): 2999])
        precondition(ReaderPosition.restore(id, section: 1, sections: pages, defaults: defaults) == 2999)
        precondition(ReaderPosition.restore(UUID(), section: 1, sections: pages) == 3001)
        precondition(ReaderPosition.section(for: 3001, starts: [0, 3001]) == 1)
        guard let passage = flow.selection(start: 2999, quote: "📖原文", before: nil, after: nil) else {
            throw ReadingError.message("跨节选区丢失。")
        }
        precondition(passage.spans.count == 2 && flow.offset(for: passage) == 2999)
        precondition(ShelfFiles.range(of: passage, in: text) == NSRange(location: 2999, length: 4))
        precondition(flow.selection(start: 3000, quote: "📖原文", before: nil, after: nil) == nil)
        precondition(flow.selection(start: Int.max, quote: "错", before: nil, after: nil) == nil)
        let web = FlowText(sections: [])
        let link = web.selection(start: 3, quote: "原文", before: "上文", after: "下文")
        precondition(link?.kind == .web && link.flatMap(web.offset) == 3 && link?.following == "下文")
        print("PASS portrait, landscape, narrow panel, odd pages, large type, saved UTF-16 positions and selections")

        let data = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 390, height: 560)).pdfData { context in
            for line in ["begin end", "second line", ""] {
                context.beginPage()
                (line as NSString).draw(at: CGPoint(x: 32, y: 50), withAttributes: [.font: UIFont.systemFont(ofSize: 24)])
            }
        }
        guard let pdf = PDFDocument(data: data) else { throw ReadingError.message("缺少 PDF 样页。") }
        func excerpt(_ page: Int, _ quote: String) -> Passage {
            let source = pdf.page(at: page)?.string ?? ""
            return Passage(kind: .pdf, spans: [.init(page: page, range: (source as NSString).range(of: quote))], quote: quote)
        }
        let left = excerpt(0, "end"), right = excerpt(1, "cond")
        precondition(ReaderLayout.joinPDF(excerpt(0, "begin"), right, document: pdf) == nil)
        precondition(ReaderLayout.joinPDF(left, left, document: pdf) == nil)
        precondition(!ReaderLayout.pdfTail(excerpt(1, "line"), document: pdf))
        guard let joined = ReaderLayout.joinPDF(left, right, document: pdf) else {
            throw ReadingError.message("连续原页选区合并失败。")
        }
        precondition(joined.quote == "end\nsecond" && joined.spans.map(\.page) == [0, 1])
        precondition(joined.pdfSelection(in: pdf).pages.count == 2)
        let saved = try JSONDecoder().decode(Passage.self, from: JSONEncoder().encode(joined))
        precondition(saved == joined && saved.regions?.isEmpty == false)
        print("PASS PDF adjacent-page continuation, blank-page guard, geometry and saved highlight")
    }

    private static func checkHighlights() throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let flow = FlowText(sections: ["甲📚", "乙丙"])
        guard var selected = flow.selection(start: 1, quote: "📚乙", before: nil, after: nil)
        else { throw ReadingError.message("没有取得跨节划线。") }
        let parts = try ReaderHighlight.capture(selected, flow: flow, pdf: nil)
        precondition(parts.count == 1 && parts[0].start == 1 && parts[0].end == 4)
        precondition(parts[0].locate(flow: flow, pdf: nil)?.spans == selected.spans)
        precondition(parts[0].locate(flow: FlowText(sections: ["版本已变"]), pdf: nil) == nil)
        let mark = ReaderHighlight(id: UUID().uuidString.lowercased(), sourceId: "fixture", title: "测试书",
                                   parts: parts, color: "green", thought: "自己的想法")
        var copy = HighlightArchive()
        copy.upsert(mark)
        copy.upsert(mark)
        try copy.save(folder: root)
        var saved = try HighlightArchive.load(folder: root)
        precondition(saved.marks == [mark])
        saved.remove([mark.id], keepThought: true)
        precondition(saved.marks.first?.thoughtOnly == true && saved.marks.first?.thought == mark.thought)
        precondition(saved.marks.first?.parts.isEmpty == true && mark.parts.count == 1)
        selected.highlightID = mark.id
        selected.highlightHex = "#F5C852"
        let encoded = try JSONEncoder().encode(selected)
        precondition(!String(decoding: encoded, as: UTF8.self).contains(mark.id))

        var settings = PersonalRAG(mode: .workspace, address: "https://mac.local", token: String(repeating: "a", count: 43))
        let first = settings
        let a = ["id": "A", "question": "未发问题一"]
        let b = ["id": "B", "question": "未发问题二"]
        func drafts(_ args: [Any]) throws -> Any {
            try HighlightArchive.offline("highlight-offline", arguments: args, config: settings, folder: root)
        }
        _ = try drafts([a])
        _ = try drafts([b])
        _ = try drafts([a])
        let both = try drafts([]) as? [[String: String]]
        precondition(both == [b, a])
        settings.token = String(repeating: "b", count: 43)
        let other = try drafts([]) as? [[String: String]]
        precondition(other?.isEmpty == true)
        settings.mode = .remote
        precondition((try? drafts([])) == nil)
        settings = first
        _ = try HighlightArchive.offline("highlight-synced", arguments: ["A"], config: settings, folder: root)
        let left = try drafts([]) as? [[String: String]]
        precondition(left == [b])

        let pdfData = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 320, height: 450)).pdfData { ctx in
            for text in ["start", "second", "third", "", "last"] {
                ctx.beginPage()
                (text as NSString).draw(at: CGPoint(x: 12, y: 30), withAttributes: [.font: UIFont.systemFont(ofSize: 20)])
            }
        }
        guard let document = PDFDocument(data: pdfData) else { throw ReadingError.message("缺少 PDF。") }
        let from = Passage.Span(page: 0, range: NSRange(location: 2, length: 1))
        let through = Passage.Span(page: 2, range: NSRange(location: 1, length: 1))
        guard let extended = ReaderLayout.pdfRange(from: from, through: through, document: document) else {
            throw ReadingError.message("跨页划线无法保存。")
        }
        let pages = try ReaderHighlight.capture(extended, flow: flow, pdf: document)
        precondition(pages.map(\.page) == [1, 2, 3] && pages.map(\.text) == ["art", "second", "th"])
        precondition(pages.compactMap { $0.locate(flow: flow, pdf: document) }.count == 3)
        let blocked = Passage.Span(page: 4, range: NSRange(location: 1, length: 1))
        precondition(ReaderLayout.pdfRange(from: from, through: blocked, document: document) == nil)
        let clipped = ReaderHighlight.Part(page: 4, start: 17, end: 24, text: "前文📄1后文")
        let pieces = clipped.removing(NSRange(location: 2, length: 3))
        precondition(pieces == [
            .init(page: 4, start: 17, end: 19, text: "前文"),
            .init(page: 4, start: 22, end: 24, text: "后文")
        ])
        precondition(clipped.removing(NSRange(location: 2, length: 1)) == nil)
        precondition(clipped.removing(NSRange(location: 3, length: 1)) == nil)
        precondition(clipped.removing(NSRange(location: Int.max, length: 1)) == nil)
        let dock = HighlightDock(["fixture-draft", "合并讨论", 2, "fixture-thread"])
        let launch = HighlightLaunch(mode: "resume", dock: dock)
        precondition(launch.parameters["resumeId"] as? String == "fixture-draft")
        precondition(launch.parameters["resumeThreadId"] as? String == "fixture-thread")
        precondition(dock?.count == 2 && HighlightDock(["a", "b", -1]) == nil)
        print("PASS 101 collapsed discussion reopens by draft and thread, keeping excerpts in workspace")
        print("PASS 101 personal ink, source integrity, three-page PDF, blank guard and account-bound offline drafts")
    }

    private static func checkPaper() throws {
        let stock = BookPaper.css
        let article = ArticleSnapshot.plainDocument
        guard let html = Bundle.main.url(forResource: "workspace", withExtension: "html") else {
            throw ReadingError.message("缺少移动工作区。")
        }
        let workspace = try String(contentsOf: html, encoding: .utf8)
        precondition(!stock.isEmpty && BookPaper.texture != nil && BookPaper.file("OFL.txt") != nil)
        for appearance in [UIUserInterfaceStyle.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: appearance)
            let desk = ReadingStyle.desk.resolvedColor(with: traits)
            let paper = ReadingStyle.pageColor.resolvedColor(with: traits)
            precondition(desk.isEqual(UIColor(red: 239.0/255, green: 239.0/255, blue: 232.0/255, alpha: 1)))
            precondition(paper.isEqual(UIColor(red: 251.0/255, green: 250.0/255, blue: 245.0/255, alpha: 1)))
        }
        precondition(stock.contains("--book-sheet: #fffdf7") && stock.contains("--book-desk: #efefe8"))
        for document in [article, workspace] {
            precondition(document.contains("color-scheme: only light"))
            precondition(!document.contains("prefers-color-scheme") && !document.contains("light dark"))
            precondition(document.contains(stock) && document.contains("default-src 'none'"))
            precondition(document.contains("font-src book-paper://font;"))
            precondition(document.contains("img-src data: book-paper://texture;"))
        }
        for path in ["book-paper://font/serif.otf", "book-paper://texture/fibres.png"] {
            guard let url = URL(string: path), let resource = PaperAssets.resource(for: url),
                  let file = BookPaper.file(resource.file) else {
                throw ReadingError.message("缺少离线排版资源。")
            }
            precondition(stock.contains(path))
            if resource.mime == "font/otf" {
                let fonts = CTFontManagerCreateFontDescriptorsFromURL(file as CFURL) as? [CTFontDescriptor]
                let names = fonts?.map { CTFontCopyPostScriptName(CTFontCreateWithFontDescriptor($0, 18, nil)) as String }
                precondition(names?.contains("NotoSerifSC-Regular") == true && names?.contains("NotoSerifSC-Bold") == true)
            }
        }
        for path in ["book-paper://font/serif.otf?other", "book-paper://texture/serif.otf",
                     "book-paper://font/other", "file:///serif.otf", "https://font/serif.otf"] {
            guard let url = URL(string: path) else { throw ReadingError.message("无效的测试地址。") }
            precondition(PaperAssets.resource(for: url) == nil)
        }
        print("PASS shared offline stock, font faces, texture, CSP and exact local resource URLs")
    }
}
