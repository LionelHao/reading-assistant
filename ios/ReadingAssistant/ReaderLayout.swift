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

    // A drag is measured from the original endpoint, even when the
    // displayed spread has advanced repeatedly or has just turned back.
    static func pdfRange(from start: Passage.Span, through end: Passage.Span,
                         document: PDFDocument) -> Passage? {
        guard start.page >= 0, end.page >= start.page, end.page < document.pageCount else { return nil }
        var spans: [Passage.Span] = []
        var lines: [String] = []
        for page in start.page...end.page {
            guard let leaf = document.page(at: page), let raw = leaf.string else { return nil }
            let length = min(raw.utf16.count, leaf.numberOfCharacters)
            let left = page == start.page ? start.range.location : 0
            guard left >= 0, left < length, page != end.page || end.fits(length) else { return nil }
            let right = page == end.page ? NSMaxRange(end.range) : length
            guard right > left else { return nil }
            let range = NSRange(location: left, length: right - left)
            guard let text = Range(range, in: raw),
                  text.lowerBound.samePosition(in: raw) != nil, text.upperBound.samePosition(in: raw) != nil,
                  !raw[text].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            spans.append(.init(page: page, range: range))
            lines.append(String(raw[text]))
        }
        var joined = Passage(kind: .pdf, spans: spans, quote: lines.joined(separator: "\n"))
        joined.regions = Passage.regions(of: joined.pdfSelection(in: document), in: document)
        return joined
    }

    // Only let continued selections consume adjacent verified text layers.
    static func pdfTail(_ passage: Passage, document: PDFDocument) -> Bool {
        guard passage.kind == .pdf, let first = passage.spans.first, let last = passage.spans.last,
              first.page <= last.page, last.page >= 0, last.page < document.pageCount - 1,
              let body = document.page(at: last.page)?.string as NSString?,
              last.fits(body.length),
              let next = document.page(at: last.page + 1)?.string,
              !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return body.substring(from: NSMaxRange(last.range)).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    static func joinPDF(_ start: Passage, _ end: Passage, document: PDFDocument) -> Passage? {
        guard pdfTail(start, document: document), end.kind == .pdf,
              let left = start.spans.first, let tail = start.spans.last,
              let right = end.spans.last, end.page == tail.page + 1, right.page == end.page else { return nil }
        return pdfRange(from: left, through: right, document: document)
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
