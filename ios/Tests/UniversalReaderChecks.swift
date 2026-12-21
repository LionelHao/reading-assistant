import Foundation
import PDFKit
import UIKit

@MainActor enum UniversalReaderChecks {
    static func run() throws {
        try ShelfChecks.run()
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
}
