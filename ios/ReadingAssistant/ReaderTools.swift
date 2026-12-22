import SwiftUI
import PDFKit

struct ReaderControls: View {
    let spread: ReaderLayout
    let chapter: String
    let jump: (Int) -> Void
    let contents: () -> Void
    let pages: () -> Void
    @State private var scrubbing: Double?
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { directory; previous; slider.frame(minWidth: 65); next; folio }
            VStack(spacing: 0) {
                slider
                ViewThatFits(in: .horizontal) {
                    HStack { directory; Spacer(); previous; folio; next }
                    VStack(spacing: 0) {
                        folio
                        HStack { directory; Spacer(); previous; next }
                    }
                }
            }
        }
        .font(.subheadline).foregroundStyle(ReadingStyle.muted)
        .padding(.horizontal, 12).padding(.vertical, 6)
    }

    private var directory: some View {
        Button(action: contents) {
            HStack {
                ReadingStyle.icon("contents")
                if !chapter.isEmpty && !type.isAccessibilitySize {
                    Text(chapter).lineLimit(1).frame(maxWidth: 150, alignment: .leading)
                }
            }.frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }.accessibilityLabel("目录").accessibilityValue(chapter)
    }

    private var previous: some View { turn(-1, icon: "previous-page", name: "上一页") }
    private var next: some View { turn(1, icon: "next-page", name: "下一页") }

    private func turn(_ direction: Int, icon: String, name: String) -> some View {
        Button {
            if let index = spread.adjacent(direction) { jump(index) }
        } label: {
            ReadingStyle.icon(icon, size: 19).frame(width: 44, height: 44)
        }.disabled(spread.adjacent(direction) == nil).accessibilityLabel(name)
    }

    private var slider: some View {
        let last = max(0, (spread.count - 1) / spread.columns)
        let position = Binding<Double>(get: { scrubbing ?? Double(spread.first / spread.columns) },
                                       set: { scrubbing = $0 })
        return Slider(value: position, in: 0...Double(max(1, last)), step: 1) { editing in
            if !editing, let value = scrubbing {
                scrubbing = nil
                jump(Int(value) * spread.columns)
            }
        }
        .disabled(last == 0)
        .accessibilityLabel("阅读进度")
        .accessibilityValue(spread.label)
        .accessibilityAdjustableAction { direction in
            if let index = spread.adjacent(direction == .increment ? 1 : -1) { jump(index) }
        }
    }

    private var folio: some View {
        Button(action: pages) {
            HStack(spacing: 4) {
                Text(scrubbing.map { "第 \(Int($0) * spread.columns + 1) 页" } ?? spread.label)
                    .monospacedDigit().lineLimit(1).minimumScaleFactor(0.65)
                ReadingStyle.icon("chevron-down", size: 15)
            }.frame(minHeight: 44)
        }.accessibilityLabel("多页浏览，\(spread.label)")
    }
}

struct ReaderSettings: View {
    @Binding var layout: String
    @Binding var motion: String
    @Binding var size: Int
    @Binding var zoom: Double
    let pdf: Bool
    let columns: Int
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        Form {
            Section {
                if pdf {
                    Picker(selection: $zoom) {
                        Text("适合页面").tag(1.0)
                        Text("125%").tag(1.25)
                        Text("150%").tag(1.5)
                    } label: { Label("缩放", systemImage: "plus.magnifyingglass") }
                } else {
                    Stepper(value: $size, in: 15...32) {
                        Label("字号 \(size)", systemImage: "textformat.size")
                    }
                }
                Picker(selection: $layout) {
                    Text("自动").tag("auto")
                    Text("单页").tag("single")
                    Text("双页").tag("double")
                } label: { Label("版式", systemImage: "book") }
                Picker(selection: $motion) {
                    Text("滑动").tag("slide")
                    Text("翻纸").tag("curl")
                    Text("无动效").tag("none")
                } label: { Label("翻页", systemImage: "rectangle.portrait.on.rectangle.portrait") }
                    .disabled(reduced)
            } footer: {
                if layout == "double" && columns == 1 {
                    Text("当前宽度只能显示单页。")
                }
                if reduced { Text("系统已开启减弱动态效果。") }
            }
            .listRowBackground(ReadingStyle.surface)
        }
        .pickerStyle(.menu)
        .scrollContentBackground(.hidden)
        .foregroundStyle(ReadingStyle.ink)
        .tint(ReadingStyle.accent)
    }
}

struct ReaderIndex: View {
    let pdf: PDFDocument?
    let chapters: [EpubSnapshot.Chapter]
    let leaves: [FlowLeaf]
    let spread: ReaderLayout
    let jump: (Int) -> Void
    @State var grid: Bool

    @State private var headings: [Int: String] = [:]

    private func readOutline() {
        guard let pdf, let root = pdf.outlineRoot else { return }
        var stack = [root], seen = Set<ObjectIdentifier>(), labels = [Int: String]()
        while let item = stack.popLast(), seen.count < 5_000 {
            guard seen.insert(ObjectIdentifier(item)).inserted else { continue }
            if let name = item.label, !name.isEmpty, let target = item.destination?.page {
                let index = pdf.index(for: target)
                if index < pdf.pageCount, labels[index] == nil { labels[index] = name }
            }
            let limit = min(item.numberOfChildren, 5_000 - seen.count - stack.count)
            for child in (0..<max(0, limit)).reversed() {
                if let node = item.child(at: child) { stack.append(node) }
            }
        }
        headings = labels
    }

    private func title(_ page: Int) -> String {
        if pdf != nil { return headings[page] ?? "第 \(page + 1) 页" }
        guard leaves.indices.contains(page) else { return "" }
        return String(leaves[page].preview.prefix(30))
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if grid {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 90, maximum: 164), spacing: 14)], spacing: 18) {
                        ForEach(0..<spread.count, id: \.self) { page in
                            tile(page).id(page)
                        }
                    }.padding()
                } else if !chapters.isEmpty {
                    LazyVStack(spacing: 0) {
                        ForEach(chapters.indices, id: \.self) { index in
                            let chapter = chapters[index]
                            let page = leaves.lastIndex { $0.start <= chapter.offset } ?? 0
                            Button { jump(page) } label: {
                                HStack {
                                    Text(chapter.title).multilineTextAlignment(.leading)
                                    Spacer()
                                    Text(String(page + 1)).monospacedDigit()
                                }.padding().contentShape(Rectangle())
                            }
                            .foregroundStyle(selected(page) ? ReadingStyle.accent : ReadingStyle.ink)
                            .id(index)
                            Divider()
                        }
                    }
                } else {
                    LazyVStack(spacing: 0) {
                        ForEach(0..<spread.count, id: \.self) { page in
                            Button { jump(page) } label: {
                                HStack {
                                    Text(title(page)).lineLimit(2).multilineTextAlignment(.leading)
                                    Spacer()
                                    if pdf == nil || headings[page] != nil {
                                        Text(String(page + 1)).monospacedDigit().font(.callout)
                                            .foregroundStyle(ReadingStyle.muted)
                                    }
                                }.padding().contentShape(Rectangle())
                            }
                            .foregroundStyle(selected(page) ? ReadingStyle.accent : ReadingStyle.ink)
                            .background(selected(page) ? ReadingStyle.wash : .clear)
                            .accessibilityAddTraits(selected(page) ? .isSelected : [])
                            .id(page)
                            Divider()
                        }
                    }
                }
            }
            .task(id: grid) {
                await Task.yield()
                if !grid, !chapters.isEmpty, leaves.indices.contains(spread.first) {
                    let offset = leaves[spread.first].start
                    proxy.scrollTo(chapters.lastIndex { $0.offset <= offset } ?? 0, anchor: .center)
                } else { proxy.scrollTo(spread.first, anchor: .center) }
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(grid ? "目录" : "多页浏览", systemImage: grid ? "list.bullet" : "square.grid.2x2") {
                    grid.toggle()
                }.labelStyle(.iconOnly)
            }
        }
        .onAppear(perform: readOutline)
    }

    private func selected(_ page: Int) -> Bool { page >= spread.first && page <= spread.last }

    private func tile(_ page: Int) -> some View {
        Button { jump(page) } label: {
            VStack(spacing: 8) {
                Color.clear.aspectRatio(0.72, contentMode: .fit)
                    .overlay {
                        if let source = pdf?.page(at: page) {
                            PDFPreview(page: source).id(page)
                        } else if leaves.indices.contains(page) {
                            Text(leaves[page].preview)
                                .font(ReadingStyle.printFont(5)).lineSpacing(2)
                                .multilineTextAlignment(.leading).foregroundStyle(ReadingStyle.ink)
                                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                                .padding(9)
                        }
                    }
                    .bookPage()
                    .overlay(RoundedRectangle(cornerRadius: 4)
                        .strokeBorder(selected(page) ? ReadingStyle.accent : ReadingStyle.rule, lineWidth: selected(page) ? 2 : 1))
                Text(String(page + 1)).monospacedDigit().font(.caption)
            }
        }.accessibilityLabel("第 \(page + 1) 页")
            .accessibilityAddTraits(selected(page) ? .isSelected : [])
    }
}

private struct PDFPreview: View {
    let page: PDFPage
    @State private var image: UIImage?
    var body: some View {
        Group {
            if let image { Image(uiImage: image).resizable().scaledToFit() }
            else { ProgressView() }
        }.task {
            await Task.yield()
            guard !Task.isCancelled else { return }
            image = page.thumbnail(of: CGSize(width: 280, height: 385), for: .cropBox)
        }
    }
}
