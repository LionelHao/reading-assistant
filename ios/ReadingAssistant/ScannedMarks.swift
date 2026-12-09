import PDFKit
import Vision

// Older Live Text selections have a quote and offsets, but no coordinates in the scan.
enum ScannedMarks {
    private struct Line {
        let candidate: VNRecognizedText
        let page: Int
        let displayBounds: CGRect
        let displayToPage: CGAffineTransform
    }

    private struct Glyph {
        let value: Character
        let line: Int
        let index: String.Index
    }

    private static func folded(_ text: String) -> [Character] {
        Array(text.precomposedStringWithCompatibilityMapping.filter { !$0.isWhitespace })
    }

    static func recover(_ passage: Passage, in document: PDFDocument) throws -> [Passage.Region]? {
        guard passage.kind == .pdf, passage.regions?.isEmpty != false,
              passage.spans.contains(where: { $0.range.length > 0 }) else { return nil }
        let pages = Set(passage.spans.map(\.page)).sorted()
        let existing = passage.pdfSelection(in: document)
        if let text = existing.string, folded(text) == folded(passage.quote) {
            return Passage.regions(of: existing, in: document)
        }
        var lines: [Line] = []
        var glyphs: [Glyph] = []
        for index in pages {
            guard index >= 0, index < document.pageCount, let page = document.page(at: index),
                  page.pageRef != nil else { return nil }
            let box = page.bounds(for: .cropBox)
            guard !box.isEmpty else { return nil }
            let transform = page.transform(for: .cropBox)
            let display = box.applying(transform)
            let scale = 2000 / max(display.width, display.height)
            let size = CGSize(width: display.width * scale, height: display.height * scale)
            guard let image = page.thumbnail(of: size, for: .cropBox).cgImage else { return nil }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
            try VNImageRequestHandler(cgImage: image).perform([request])
            for observation in request.results ?? [] {
                guard let candidate = observation.topCandidates(1).first else { continue }
                let line = lines.count
                lines.append(Line(candidate: candidate, page: index, displayBounds: display, displayToPage: transform.inverted()))
                for i in candidate.string.indices {
                    for value in folded(String(candidate.string[i])) {
                        glyphs.append(Glyph(value: value, line: line, index: i))
                    }
                }
            }
        }
        let needle = folded(passage.quote)
        guard !needle.isEmpty, needle.count <= glyphs.count else { return nil }
        let before = folded(passage.preceding ?? "").reversed()
        let after = folded(passage.following ?? "")
        var best = -1
        var match: Range<Int>?
        for start in 0...(glyphs.count - needle.count) where glyphs[start].value == needle[0] {
            let end = start + needle.count
            guard glyphs[start..<end].map(\.value) == needle else { continue }
            // Adjacent context disambiguates repeated phrases despite OCR whitespace differences.
            let left = zip(before, glyphs[..<start].reversed()).prefix { $0.0 == $0.1.value }.count
            let right = zip(after, glyphs[end...]).prefix { $0.0 == $0.1.value }.count
            if left + right > best { best = left + right; match = start..<end }
            else if left + right == best { match = nil }
        }
        guard let match else { return nil }
        var result: [Passage.Region] = []
        var i = match.lowerBound
        while i < match.upperBound {
            let first = glyphs[i]
            let line = lines[first.line]
            repeat { i += 1 } while i < match.upperBound && glyphs[i].line == first.line
            let end = line.candidate.string.index(after: glyphs[i - 1].index)
            guard let box = try line.candidate.boundingBox(for: first.index..<end)?.boundingBox else { return nil }
            let display = line.displayBounds
            let rect = CGRect(x: display.minX + box.minX * display.width, y: display.minY + box.minY * display.height,
                              width: box.width * display.width, height: box.height * display.height)
            result.append(.init(page: line.page, bounds: rect.applying(line.displayToPage)))
        }
        return result
    }
}
