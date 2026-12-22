import SwiftUI
import UIKit

@MainActor enum ShelfChecks {
    static func run() throws {
        try checkCovers()
        checkLibrary()
        for (width, columns) in [(320, 2), (393, 3), (507, 3), (834, 4), (1194, 5)] {
            let layout = ShelfLayout(width: CGFloat(width), height: 800, textSize: .large)
            precondition(layout.columns == columns && layout.sidebar == (columns == 5))
        }
        precondition(ShelfLayout(width: 393, height: 820, textSize: .accessibility2).columns == 1)
        precondition(ShelfLayout(width: 1032, height: 1340, textSize: .large).columns == 4)
        let enlarged = ShelfLayout(width: 1194, height: 834, textSize: .accessibility2)
        precondition(enlarged.compact && !enlarged.sidebar && enlarged.columns == 2)
        precondition(ShelfLayout(width: 507, height: 834, textSize: .large).compact)
        print("PASS adaptive shelf columns at 320 / 393 / 507 / 834 / 1194 and accessibility size")
    }

    private static func checkCovers() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appending(path: UUID().uuidString)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let textPDF = dir.appending(path: "text.pdf")
        let blankPDF = dir.appending(path: "blank.pdf")
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 600)
        for file in [textPDF, blankPDF] {
            try UIGraphicsPDFRenderer(bounds: bounds).writePDF(to: file) { ctx in
                ctx.beginPage()
                if file == blankPDF { ctx.beginPage() }
                ("水边  ·  小园记" as NSString).draw(at: CGPoint(x: 24, y: 60),
                                              withAttributes: [.font: UIFont.systemFont(ofSize: 30)])
            }
        }
        precondition(ShelfArtwork.pdfCover(at: textPDF) != nil)
        precondition(ShelfArtwork.pdfCover(at: blankPDF) == nil)
        print("PASS local nonempty PDF first page and fallback on a blank first page")

        let invalid = "<img src='https://example.invalid/no.png'><img src='data:image/png;base64,dGVzdA=='>"
        precondition(ShelfArtwork.articleCover(html: invalid) == nil)
        let image = UIGraphicsImageRenderer(size: CGSize(width: 400, height: 200)).pngData { ctx in
            UIColor.red.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 400, height: 200))
        }
        let html = invalid + "<IMG alt='汉字' src='data:image/png;base64,\(image.base64EncodedString())'>"
        guard let preview = ShelfArtwork.articleCover(html: html) else {
            throw ReadingError.message("未读取本地网页封面。")
        }
        precondition(preview.size.width == 2 * preview.size.height)
        print("PASS skip remote and corrupt article covers and use embedded image at aspect 2:1")
    }

    private static func checkLibrary() {
        let article = ShelfItem(id: UUID(), title: "A草木", page: 0, isPDF: false,
                                metadata: ShelfMetadata(byline: "阿文", isArticle: true),
                                starred: true, progress: 64, recent: 1)
        let book = ShelfItem(id: UUID(), title: "B长风", page: 11, isPDF: true,
                             metadata: ShelfMetadata(byline: "", isArticle: false),
                             starred: false, progress: 33, recent: 0)
        func results(_ scope: ShelfScope, _ query: String = "", order: ShelfSort = .recent) -> [UUID] {
            ShelfItem.matching([article, book], scope: scope, query: query, order: order).map(\.id)
        }
        precondition(results(.all) == [book.id, article.id])
        precondition(results(.all, order: .progress) == [article.id, book.id])
        precondition(results(.all, order: .title) == [article.id, book.id])
        precondition(results(.books) == [book.id])
        precondition(results(.stars) == [article.id])
        precondition(results(.stars, "阿文") == [article.id])
        precondition(results(.articles, "长风").isEmpty)
        precondition(results(.all, " a") == [article.id])
        let unread = ShelfItem(id: UUID(), title: "刚刚导入", page: 0, isPDF: false,
                               metadata: ShelfMetadata(byline: "", isArticle: false),
                               starred: false, progress: 0, recent: .max)
        func resume(_ items: [ShelfItem], _ scope: ShelfScope = .all, query: String = "", searching: Bool = false) -> UUID? {
            ShelfItem.resumeItem(items, scope: scope, query: query, searching: searching)?.id
        }
        precondition(resume([]) == nil && resume([unread]) == nil)
        precondition(resume([unread, article, book]) == book.id)
        precondition(resume([unread, article]) == article.id)
        precondition(resume([article], .stars) == nil)
        precondition(resume([book], query: "长风") == nil && resume([book], searching: true) == nil)
        print("PASS resume a previously opened book only outside filters and search")
        print("PASS sorting, title/byline search, star/article/book filters and empty results")
    }
}
