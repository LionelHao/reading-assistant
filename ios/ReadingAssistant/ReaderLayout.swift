import Foundation
import PDFKit

/// Stored PDF numbers and TXT sections are not indices into a newly typeset spread.
struct ReaderLayout: Equatable {
    let columns: Int
    let count: Int
    let first: Int
    var last: Int { min(first + columns, count) - 1 }
    var label: String { first == last ? "\(first + 1) / \(count)" : "\(first + 1)–\(last + 1) / \(count)" }
    var progress: Int { count > 0 ? Int((100 * Double(last + 1) / Double(count)).rounded()) : 0 }

    init(width: CGFloat, height: CGFloat, size: Int, layout: String, pdf: Bool, page: Int, count: Int) {
        let minimum = layout == "double" ? 724 : 870
        let canPair = (layout == "double" || width > height) && width >= CGFloat(max(minimum, pdf ? 0 : size * 39))
        self.columns = layout != "single" && canPair ? 2 : 1
        self.count = max(0, count)
        first = max(0, min(page, count - 1)) / columns * columns
    }

    func adjacent(_ delta: Int) -> Int? {
        let target = first + columns * delta
        return (0..<count).contains(target) ? target : nil
    }

    // Only let continued selections consume adjacent verified text layers.
    static func pdfTail(_ passage: Passage, document: PDFDocument) -> Bool {
        guard passage.kind == .pdf, let first = passage.spans.first, let last = passage.spans.last,
              first.page == last.page, last.page >= 0, last.page < document.pageCount - 1,
              let body = document.page(at: last.page)?.string as NSString?,
              last.fits(body.length),
              let next = document.page(at: last.page + 1)?.string,
              !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return body.substring(from: NSMaxRange(last.range)).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    static func joinPDF(_ start: Passage, _ end: Passage, document: PDFDocument) -> Passage? {
        guard pdfTail(start, document: document), end.kind == .pdf,
              let last = end.spans.last, end.page == start.page + 1, last.page == end.page,
              let a = document.page(at: start.page), let b = document.page(at: end.page),
              let left = a.string, let right = b.string, last.fits(min(right.utf16.count, b.numberOfCharacters)),
              start.spans.allSatisfy({ $0.page == start.page && $0.fits(a.numberOfCharacters) }) else { return nil }
        let prefix = NSRange(location: 0, length: NSMaxRange(last.range))
        guard let range = Range(prefix, in: right),
              !right[range].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        var joined = Passage(kind: .pdf, spans: start.spans + [.init(page: end.page, range: prefix)],
                             quote: start.quote + "\n" + right[range])
        joined.regions = Passage.regions(of: joined.pdfSelection(in: document), in: document)
        joined.includeNeighbors(firstText: left, lastText: right)
        return joined
    }
}

enum ReaderPosition {
    static func key(_ id: UUID) -> String { "reader.offset." + id.uuidString }

    static func restore(_ id: UUID, section: Int, sections: [String], defaults: UserDefaults = .standard) -> Int {
        if let saved = defaults.object(forKey: key(id)) as? Int, saved >= 0 {
            if sections.isEmpty || saved < sections.reduce(0, { $0 + $1.utf16.count }) { return saved }
        }
        guard sections.indices.contains(section) else { return 0 }
        return sections.prefix(section).reduce(0) { $0 + $1.utf16.count }
    }

    static func section(for offset: Int, starts: [Int]) -> Int {
        starts.lastIndex(where: { $0 <= offset }) ?? 0
    }
}
