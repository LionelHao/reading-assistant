import SwiftUI

/// Foundation exposes one presentation intent per paragraph or table cell.
/// SwiftUI.Text handles inline emphasis but needs separate views for these blocks.
struct ReplyBlock {
    enum Kind: Equatable {
        case paragraph, heading(Int), code, divider, table([PresentationIntent.TableColumn])
    }

    struct Row {
        let id: Int
        let header: Bool
        var cells: [Int: AttributedString] = [:]
    }

    var kind: Kind = .paragraph
    var text = AttributedString()
    var marker: String?
    var depth = 0
    var quoted = false
    var rows: [Row] = []

    // In **提醒：**后文 or 读**《论语》** punctuation can reverse which
    // delimiter opens emphasis. Give the parser a neutral boundary on both
    // sides, then remove it from rendered text, including literal code.
    private static let joiner = "\u{2060}"
    private static func prepare(_ source: String) -> String {
        guard source.contains("**"), !source.contains(joiner) else { return source }
        return source.replacing(#/\*\*([^\s*](?:[^*\n]*[^\s*])?)\*\*/#) { match in
            let inner = match.1
            guard inner.first?.isPunctuation == true || inner.last?.isPunctuation == true,
                  inner.contains(#/\p{Han}/#) else { return String(match.0) }
            return "**" + joiner + inner + joiner + "**"
        }
    }

    static func parse(_ source: String, citations: Bool) -> [Self] {
        guard !source.isEmpty else { return [] }
        let markdown = prepare(source)
        let parsed: AttributedString
        do {
            parsed = try AttributedString(markdown: markdown, options: .init(failurePolicy: .throwError))
        } catch {
            return [Self(text: literal(source, citations: citations))]
        }
        var blocks: [Self] = []
        var numberedItems = Set<Int>()
        var lastTable: Int?
        let stripJoiners = markdown != source
        for (intent, range) in parsed.runs[\.presentationIntent] {
            let path = intent?.components ?? []
            var block = Self()
            for (index, component) in path.enumerated() {
                switch component.kind {
                case .header(let level): block.kind = .heading(level)
                case .thematicBreak: block.kind = .divider
                case .blockQuote: block.quoted = true
                case .codeBlock: block.kind = .code
                case .listItem(let ordinal):
                    // Only the first paragraph in a list item owns the marker.
                    if block.depth == 0, numberedItems.insert(component.identity).inserted {
                        let ordered = path.dropFirst(index + 1).first?.kind == .orderedList
                        block.marker = ordered ? "\(ordinal)." : "•"
                    }
                    block.depth += 1
                default: break
                }
            }
            if block.kind == .code {
                var code = String(parsed[range].characters)
                if stripJoiners { code = code.replacingOccurrences(of: joiner, with: "") }
                if code.last == "\n" { code.removeLast() }
                block.text = AttributedString(code)
            } else {
                block.text = inline(parsed[range], citations: citations, stripJoiners: stripJoiners)
            }
            // Foundation omits empty cells, so use the column index from the
            // intent instead of assuming that cells are contiguous.
            if case .tableCell(let column) = path.first?.kind, path.count >= 3,
               case .table(let columns) = path[2].kind {
                let cell = block.text
                if lastTable != path[2].identity {
                    lastTable = path[2].identity
                    block.kind = .table(columns)
                    block.text = AttributedString()
                    blocks.append(block)
                }
                let index = blocks.count - 1
                if blocks[index].rows.last?.id != path[1].identity {
                    blocks[index].rows.append(Row(id: path[1].identity, header: path[1].kind == .tableHeaderRow))
                }
                let row = blocks[index].rows.count - 1
                blocks[index].rows[row].cells[column] = cell
            } else {
                blocks.append(block)
            }
        }
        return blocks.isEmpty ? [Self(text: literal(source, citations: citations))] : blocks
    }

    private static func inline(_ attributed: AttributedSubstring, citations: Bool,
                               stripJoiners: Bool) -> AttributedString {
        var result = AttributedString()
        for run in attributed.runs {
            let style = run.inlinePresentationIntent ?? []
            var raw = String(attributed[run.range].characters)
            if stripJoiners { raw = raw.replacingOccurrences(of: joiner, with: "") }
            if run.imageURL != nil, raw == "\u{fffc}" { raw = "图片" }
            if style.contains(.softBreak) {
                result.append(AttributedString("\n"))
                continue
            }
            // Rebuild from text and typography only. A supplied URL, image or
            // HTML tag must never acquire the app's citation action.
            let prose = run.link == nil && run.imageURL == nil &&
                style.isDisjoint(with: [.code, .inlineHTML, .blockHTML])
            var span = literal(raw, citations: citations && prose)
            span.inlinePresentationIntent = style.intersection([.emphasized, .stronglyEmphasized, .strikethrough, .code])
            if style.contains(.code) {
                span.font = Font.system(.callout, design: .monospaced)
                span.backgroundColor = ReadingStyle.rail
            }
            result.append(span)
        }
        return result
    }

    private static func literal(_ raw: String, citations: Bool) -> AttributedString {
        guard citations, raw.contains(where: { "[［【".contains($0) }) else { return AttributedString(raw) }
        var result = AttributedString()
        var start = raw.startIndex
        for match in raw.matches(of: #/[\[［【]([1-9１-９][0-9０-９]*)[\]］】]/#) {
            guard let number = Int(String(match.1).precomposedStringWithCompatibilityMapping) else { continue }
            result.append(AttributedString(raw[start..<match.range.lowerBound]))
            var token = AttributedString(match.0)
            token.link = URL(string: "reading-source://selection/\(number)")
            result.append(token)
            start = match.range.upperBound
        }
        result.append(AttributedString(raw[start...]))
        return result
    }
}

struct ReplyMarkdown: View {
    let source: String
    var openCitation: ((Int) -> Void)? = nil

    var body: some View {
        ReplyContent(source: source, citations: openCitation != nil)
            .equatable()
            .foregroundStyle(ReadingStyle.ink)
            .tint(ReadingStyle.accent)
            .textSelection(.enabled)
            .environment(\.openURL, OpenURLAction { url in
                guard url.scheme == "reading-source", url.host == "selection",
                      let number = Int(url.lastPathComponent), let openCitation else { return .discarded }
                openCitation(number)
                return .handled
            })
    }
}

private struct ReplyContent: View, Equatable {
    let source: String
    let citations: Bool
    @Environment(\.speechHighlight) private var ink

    static func == (left: Self, right: Self) -> Bool { left.source == right.source && left.citations == right.citations }

    var body: some View {
        let blocks = ReplyBlock.parse(source, citations: citations)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(blocks.indices, id: \.self) { index in
                let block = blocks[index]
                let consecutiveItems = index > 0 && block.depth > 0 && blocks[index - 1].depth > 0
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if block.depth > 0 {
                        Text(block.marker ?? "").fontWeight(.medium).foregroundStyle(ReadingStyle.accent)
                            .frame(minWidth: 16, alignment: .trailing)
                    }
                    if let ink, case .paragraph = block.kind {
                        let base = blocks.prefix(index).reduce(0) { $0 + String($1.text.characters).utf16.count + 1 }
                        InkText(block.text, base: base, ink: ink, muted: block.quoted)
                    } else { content(block) }
                }
                .padding(.leading, CGFloat(min(4, max(0, block.depth - 1))) * 18)
                .padding(.leading, block.quoted ? 13 : 0)
                .overlay(alignment: .leading) {
                    if block.quoted { Capsule().fill(ReadingStyle.accent.opacity(0.5)).frame(width: 3) }
                }
                .padding(.top, index == 0 ? 0 : consecutiveItems ? 6 : 13)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func content(_ block: ReplyBlock) -> some View {
        switch block.kind {
        case .paragraph:
            Text(block.text).lineSpacing(5)
                .foregroundStyle(block.quoted ? ReadingStyle.muted : ReadingStyle.ink)
        case .heading(let level):
            Text(block.text).font(ReadingStyle.heading(level == 1 ? 24 : level == 2 ? 21 : 18, relativeTo: .headline))
                .lineSpacing(3).accessibilityAddTraits(.isHeader)
        case .code:
            Text(block.text).font(.system(.footnote, design: .monospaced)).lineSpacing(3)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(ReadingStyle.rail, in: RoundedRectangle(cornerRadius: 8))
        case .divider:
            Divider()
        case .table(let columns):
            ScrollView(.horizontal) {
                Grid(horizontalSpacing: 0, verticalSpacing: 0) {
                    ForEach(block.rows, id: \.id) { row in
                        GridRow {
                            ForEach(columns.indices, id: \.self) { column in
                                Text(row.cells[column] ?? AttributedString())
                                    .font(row.header ? .subheadline.bold() : .subheadline)
                                    .frame(maxWidth: 230)
                                    .padding(9)
                                    .gridColumnAlignment(alignment(columns[column]))
                            }
                        }
                        .background(row.header ? ReadingStyle.wash : ReadingStyle.surface)
                        Divider().gridCellUnsizedAxes(.horizontal)
                    }
                }
            }
        }
    }

    private func alignment(_ column: PresentationIntent.TableColumn) -> HorizontalAlignment {
        switch column.alignment {
        case .right: return .trailing
        case .center: return .center
        default: return .leading
        }
    }
}
