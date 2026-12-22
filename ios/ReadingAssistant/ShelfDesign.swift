import SwiftUI
import PDFKit
import ImageIO

enum ShelfScope: String, CaseIterable {
    case all = "全部", books = "书籍", articles = "网页", stars = "星标"

    var title: String {
        switch self {
        case .all: "我的书架"
        case .articles: "网页文章"
        default: rawValue
        }
    }

    var icon: String {
        switch self {
        case .all: "book"
        case .books: "folder"
        case .articles: "import-web"
        case .stars: "star"
        }
    }
}

enum ShelfSort: String, CaseIterable {
    case recent = "最近阅读", title = "按书名", progress = "阅读进度"
}

struct ShelfLayout {
    let width: CGFloat
    let height: CGFloat
    let textSize: DynamicTypeSize
    var sidebar: Bool { width >= 980 && width > height && !textSize.isAccessibilitySize }
    var compact: Bool { width < 650 || textSize.isAccessibilitySize }
    var margin: CGFloat { compact ? (width < 375 ? 15 : 22) : 40 }
    var gap: CGFloat { compact ? 16 : 27 }
    var columns: Int {
        if textSize.isAccessibilitySize { return width < 600 ? 1 : 2 }
        let normalColumns = sidebar ? 5 : width >= 650 ? 4 : width < 350 ? 2 : 3
        return textSize >= .xxLarge ? max(2, normalColumns - 1) : normalColumns
    }
}

struct ShelfMetadata {
    let byline: String
    let isArticle: Bool
    var isEpub = false

    static func read(_ id: UUID) -> Self {
        if EpubSnapshot.exists(id) {
            let data = try? Data(contentsOf: EpubSnapshot.metadataFile(id))
            let meta = data.flatMap { try? JSONDecoder().decode(EpubMetadata.self, from: $0) }
            return Self(byline: meta?.byline ?? "", isArticle: false, isEpub: true)
        }
        let exists = FileManager.default.fileExists(atPath: ArticleSnapshot.metadataFile(id).path)
        let author = exists ? (try? ArticleSnapshot.metadata(id).byline) : nil
        return Self(byline: author?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "", isArticle: exists)
    }
}

// Copy display values on the main actor. A recycled tile must not access a deleted Core Data object.
struct ShelfItem: Identifiable {
    let id: UUID
    let title: String
    let page: Int64
    let isPDF: Bool
    let metadata: ShelfMetadata
    let starred: Bool
    let progress: Int
    let recent: Int

    var format: String { isPDF ? "PDF" : metadata.isArticle ? "网页" : metadata.isEpub ? "EPUB" : "TXT" }
    var location: String {
        if metadata.isEpub { return metadata.byline.isEmpty ? "EPUB" : metadata.byline }
        if metadata.isArticle { return metadata.byline.isEmpty ? "网页文章" : metadata.byline }
        return "第 \(page + 1) \(isPDF ? "页" : "节")"
    }
    var progressLabel: String {
        progress > 0 ? "\(progress)%" : (recent == .max && page == 0 ? "未读" : "在读")
    }

    func inScope(_ scope: ShelfScope) -> Bool {
        switch scope {
        case .all: true
        case .books: !metadata.isArticle
        case .articles: metadata.isArticle
        case .stars: starred
        }
    }

    static func resumeItem(_ books: [Self], scope: ShelfScope, query: String, searching: Bool) -> Self? {
        guard scope == .all, query.isEmpty, !searching,
              let latest = books.min(by: { $0.recent < $1.recent }), latest.recent != .max else { return nil }
        return latest
    }

    static func matching(_ books: [Self], scope: ShelfScope, query: String, order: ShelfSort) -> [Self] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return books.filter { book in
            book.inScope(scope) && (needle.isEmpty || book.title.localizedCaseInsensitiveContains(needle)
                || book.metadata.byline.localizedCaseInsensitiveContains(needle))
        }.sorted { lhs, rhs in
            switch order {
            case .recent: lhs.recent < rhs.recent
            case .title: lhs.title.localizedStandardCompare(rhs.title) == .orderedAscending
            case .progress: lhs.progress > rhs.progress
            }
        }
    }
}

// Appearance comes solely from the local original or an image already embedded in the saved snapshot.
// Decode one at a time so scrolling a large library cannot start many PDF renderers in parallel.
actor ShelfArtwork {
    static let shared = ShelfArtwork()
    private let cache = NSCache<NSUUID, UIImage>()

    init() { cache.totalCostLimit = 24 * 1024 * 1024 }

    func thumbnail(_ item: ShelfItem) -> UIImage? {
        if let cached = cache.object(forKey: item.id as NSUUID) { return cached }
        guard !Task.isCancelled else { return nil }
        let image: UIImage?
        if item.isPDF {
            image = Self.pdfCover(at: Documents.original(item.id, pdf: true))
        } else if item.metadata.isArticle, let article = try? ArticleSnapshot.read(item.id) {
            image = Self.articleCover(html: article.html)
        } else {
            image = nil
        }
        if let image, let cg = image.cgImage {
            cache.setObject(image, forKey: item.id as NSUUID, cost: cg.bytesPerRow * cg.height)
        }
        return image
    }

    static func pdfCover(at url: URL) -> UIImage? {
        guard let pdf = PDFDocument(url: url), let first = pdf.page(at: 0) else { return nil }
        let box = first.bounds(for: .cropBox)
        guard box.width > 0, box.height > 0, box.width.isFinite, box.height.isFinite else { return nil }
        let ratio = box.width / box.height
        guard (0.08...12).contains(ratio) else { return nil }
        let scale = min(560 / box.width, 720 / box.height)
        let preview = first.thumbnail(of: CGSize(width: box.width * scale, height: box.height * scale), for: .cropBox)
        guard let cg = preview.cgImage, hasInk(cg) else { return nil }
        return preview
    }

    private static func hasInk(_ image: CGImage) -> Bool {
        let side = 64
        var samples = [UInt8](repeating: 255, count: side * side)
        return samples.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8,
                                          bytesPerRow: side, space: CGColorSpaceCreateDeviceGray(),
                                          bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            context.interpolationQuality = .high
            context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
            return bytes.filter { $0 < 245 }.count >= 12
        }
    }

    static func articleCover(html: String) -> UIImage? {
        // The Mac snapshotter writes <img src="data:image/…;base64,…">. Do not resolve URLs.
        let pattern = #"<img\b[^>]*?\ssrc\s*=\s*["']data:image/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)["']"#
        guard let images = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        var result: UIImage?
        images.enumerateMatches(in: html, range: NSRange(html.startIndex..., in: html)) { match, _, stop in
            if Task.isCancelled { stop.pointee = true; return }
            guard let raw = match?.range(at: 1), raw.length <= 16 * 1024 * 1024, let range = Range(raw, in: html),
                  let bytes = Data(base64Encoded: String(html[range])),
                  let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int,
                  let height = properties[kCGImagePropertyPixelHeight] as? Int,
                  width >= 100, height >= 60, width <= 32768, height <= 32768,
                  max(width, height) <= min(width, height) * 12 else { return }
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                             kCGImageSourceCreateThumbnailWithTransform: true,
                                             kCGImageSourceThumbnailMaxPixelSize: 720]
            if let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
                result = UIImage(cgImage: image)
                stop.pointee = true
            }
        }
        return result
    }
}

private struct ShelfCover: View {
    let item: ShelfItem
    @State private var original: UIImage?

    // Foregrounds correspond to the numbered assets in src/renderer/assets/covers/covers.json.
    private static let inks: [UInt32] = [
        0x284e3d, 0xf5e7ca, 0x234b3c, 0xfffbea, 0x3b3e55, 0xf3e4b9,
        0x7d332a, 0x263b52, 0xf6ddb1, 0x374a50, 0x1b4a3b, 0xf7ead0,
        0xfae7ba, 0x462d2d, 0x1c4050, 0x393d55, 0xf2cb72, 0x153e3b,
        0xebcbc0, 0xf6ebcd, 0x6b372d, 0xf1ecde, 0x244637, 0x303f51,
        0x253d43, 0x3f3336, 0x314851, 0xffedc4, 0x302e36, 0xffe3b7,
        0xf3dfb5, 0x2d4844, 0xf6e9c4, 0x42324a, 0xefded5, 0x243d54
    ]

    private var index: Int {
        item.id.uuidString.utf8.reduce(0) { ($0 * 31 + Int($1)) % Self.inks.count }
    }

    private var foreground: Color {
        let rgb = Self.inks[index]
        return Color(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
                     blue: Double(rgb & 255) / 255)
    }

    var body: some View {
        let cover = UnevenRoundedRectangle(topLeadingRadius: 3, bottomLeadingRadius: 3,
                                           bottomTrailingRadius: 7, topTrailingRadius: 7)
        Color.white.aspectRatio(200 / 257, contentMode: .fit)
            .overlay {
                GeometryReader { proxy in
                    let width = proxy.size.width
                    let height = proxy.size.height
                    if let original {
                        let image = Image(uiImage: original).resizable()
                        ZStack {
                            if item.metadata.isArticle {
                                image.scaledToFill().frame(width: width, height: height)
                                    .clipped().scaleEffect(1.4).blur(radius: width * 0.13)
                            }
                            image.scaledToFit().frame(width: width, height: height)
                        }
                    } else {
                        Image(String(format: "ShelfCover%02d", index + 1)).resizable()
                        VStack(spacing: width * 0.04) {
                            Text(item.title)
                                .font(ReadingStyle.printFont(width * 0.12, bold: true))
                                .tracking(width * 0.004)
                                .multilineTextAlignment(.center)
                                .lineLimit(2).minimumScaleFactor(0.65)
                            if !item.metadata.byline.isEmpty {
                                Text(item.metadata.byline).font(.system(size: width * 0.07))
                                    .tracking(width * 0.007).lineLimit(1)
                            }
                        }
                        .foregroundStyle(foreground)
                        .frame(width: width * 0.81, height: width * 0.36)
                        .position(x: width * 0.51, y: width * 0.28)
                    }
                    LinearGradient(stops: [
                        .init(color: .black.opacity(0.13), location: 0),
                        .init(color: .clear, location: 0.02),
                        .init(color: .black.opacity(0.07), location: 0.036),
                        .init(color: .white.opacity(0.13), location: 0.042),
                        .init(color: .clear, location: 0.07)
                    ], startPoint: .leading, endPoint: .trailing)
                    if item.starred {
                        Image(systemName: "bookmark.fill").resizable()
                            .foregroundStyle(Color(red: 0.89, green: 0.68, blue: 0.23))
                            .frame(width: width * 0.155, height: width * 0.218)
                            .overlay(alignment: .top) {
                                Image(systemName: "star.fill").font(.system(size: width * 0.088))
                                    .foregroundStyle(.white).padding(.top, width * 0.026)
                            }
                            .position(x: width * 0.86, y: width * 0.081)
                    }
                }
            }
            .clipShape(cover)
            .overlay { cover.strokeBorder(ReadingStyle.shadow.opacity(0.09)) }
            .shadow(color: ReadingStyle.shadow.opacity(0.10), radius: 2, y: 2)
            .shadow(color: ReadingStyle.shadow.opacity(0.06), radius: 5, y: 5)
            .accessibilityHidden(true)
            .task(id: item.format) {
                guard item.isPDF || item.metadata.isArticle else { return }
                let image = await ShelfArtwork.shared.thumbnail(item)
                if !Task.isCancelled { original = image }
            }
    }
}


private struct ReadingHero: View {
    let item: ShelfItem
    let compact: Bool
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        HStack(spacing: compact ? 8 : 24) {
            if !compact {
                ShelfCover(item: item).frame(width: 94)
            }
            VStack(alignment: .leading, spacing: compact ? 7 : 10) {
                HStack(spacing: 6) {
                    Text("继续阅读").font(.subheadline.weight(.medium))
                    ReadingStyle.icon("arrow", size: 16)
                }.foregroundStyle(ReadingStyle.accent)
                Text(item.title)
                    .font(ReadingStyle.heading(compact ? 22 : 28))
                    .lineLimit(textSize.isAccessibilitySize ? 3 : 2)
                    .multilineTextAlignment(.leading)
                HStack(spacing: 10) {
                    if item.progress > 0 {
                        ProgressView(value: Double(item.progress), total: 100)
                            .tint(ReadingStyle.accent).frame(maxWidth: compact ? 96 : 160)
                            .accessibilityHidden(true)
                        Text(item.progressLabel).monospacedDigit().fixedSize()
                    } else {
                        Text(item.location).lineLimit(1)
                    }
                }.font(.footnote).foregroundStyle(ReadingStyle.muted)
            }.layoutPriority(1)
            Spacer(minLength: 0)
            if !textSize.isAccessibilitySize {
                Image("ShelfBook").resizable().scaledToFit()
                    .frame(maxWidth: compact ? 144 : 222, maxHeight: compact ? 94 : 126)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(ReadingStyle.ink)
        .padding(.leading, compact ? 18 : 24)
        .padding(.trailing, compact ? 10 : 24)
        .padding(.vertical, compact ? 16 : 24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background { PaperStock(color: ReadingStyle.hero).clipShape(RoundedRectangle(cornerRadius: 14)) }
        .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(ReadingStyle.heroRule) }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

struct ShelfTile: View {
    let item: ShelfItem
    let compact: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 6 : 9) {
            ShelfCover(item: item)
            Text(item.title)
                .font(compact ? .subheadline.weight(.semibold) : .body.weight(.semibold))
                .lineLimit(1).foregroundStyle(ReadingStyle.ink)
            if item.progress > 0 {
                HStack(spacing: 6) {
                    ProgressView(value: Double(item.progress), total: 100)
                        .tint(ReadingStyle.accent)
                    Text(item.progressLabel).font(.caption.monospacedDigit())
                        .foregroundStyle(ReadingStyle.muted)
                }
            } else if !item.metadata.byline.isEmpty {
                Text(item.metadata.byline).font(.caption).foregroundStyle(ReadingStyle.muted).lineLimit(1)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([item.title, item.metadata.byline, item.format, item.progressLabel,
                             item.starred ? "已标星" : ""].filter { !$0.isEmpty }.joined(separator: "，"))
        .accessibilityHint("轻点阅读，长按查看详情与标星")
    }
}

struct ShelfDetail: View {
    let item: ShelfItem
    let toggleStar: () -> Void
    let open: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    ShelfCover(item: item).frame(width: 164)
                    Text(item.title).font(ReadingStyle.heading(24)).multilineTextAlignment(.center)
                        .textSelection(.enabled)
                    if !item.metadata.byline.isEmpty { Text(item.metadata.byline) }
                    Text([item.format, item.location, item.progressLabel]
                        .enumerated().compactMap { $0.offset == 1 && item.metadata.isArticle ? nil : $0.element }
                        .joined(separator: "  ·  "))
                        .font(.subheadline).foregroundStyle(ReadingStyle.muted)
                    Button(item.recent == .max ? "开始阅读" : "继续阅读", action: open)
                        .buttonStyle(ReadingAction())
                }.padding(20).frame(maxWidth: .infinity)
            }
            .background(ReadingStyle.paper)
            .navigationTitle("资料详情").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button(action: toggleStar) {
                        Label(item.starred ? "取消星标" : "加星标", systemImage: item.starred ? "star.fill" : "star")
                    }
                }
            }
        }
        .presentationDetents([.fraction(0.75), .large])
    }
}


struct ShelfBrowser: View {
    let items: [ShelfItem]
    let importing: Bool
    let connected: Bool
    let chooseFile: () -> Void
    let settings: () -> Void
    let knowledgeSearch: () -> Void
    let workspace: (WorkspaceScreen) -> Void
    let cloud: () -> Void
    let detail: (UUID) -> Void
    let star: (UUID) -> Void
    let remove: (UUID) -> Void
    let removeShared: (UUID) -> Void
    let showMarks: (String) -> Void
    let restore: () -> Void

    @State private var scope = ShelfScope.all
    @State private var order = ShelfSort.recent
    @State private var query = ""
    @State private var searching = false
    @FocusState private var focused: Bool
    @Environment(\.dynamicTypeSize) private var textSize

    private var matches: [ShelfItem] { ShelfItem.matching(items, scope: scope, query: query, order: order) }

    var body: some View {
        GeometryReader { proxy in
            let layout = ShelfLayout(width: proxy.size.width, height: proxy.size.height, textSize: textSize)
            HStack(spacing: 0) {
                if layout.sidebar { sidebar.frame(width: 224) }
                VStack(spacing: 0) {
                    titleBar(layout)
                    library(layout)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ReadingStyle.paper)
        .foregroundStyle(ReadingStyle.ink).buttonStyle(.plain)
        .onChange(of: items.isEmpty) { _, empty in
            if empty { scope = .all; query = ""; searching = false }
        }
    }

    private var destinations: some View {
        Group {
            Button("我的划线", systemImage: "highlighter") { showMarks("list") }
            if WorkspaceClient.enabled {
                Button("搜索全部划线", systemImage: "magnifyingglass") { showMarks("search") }
                Button("讨论草稿", systemImage: "square.and.pencil") { showMarks("drafts") }
                Button("本机划线", systemImage: "iphone") { showMarks("local") }
            }
            Button("我的创作", systemImage: "doc.text") { workspace(.writing) }
            Button("个人知识库", systemImage: "books.vertical") { workspace(.vault) }
            Button("知识检索", systemImage: "safari", action: knowledgeSearch)
        }
    }

    private var preferences: some View {
        Group {
            if !ShelfFiles.removedBooks().isEmpty {
                Button("重新加入本机", systemImage: "arrow.down.circle", action: restore)
            }
            Button("iCloud 书架", systemImage: "icloud", action: cloud)
            Button("设置", systemImage: "gearshape", action: settings)
        }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image("ShelfLogo").resizable().frame(width: 38, height: 38).accessibilityHidden(true)
                Text("阅读助理").font(ReadingStyle.heading(23))
            }.padding(.leading, 10).padding(.vertical, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(ShelfScope.allCases, id: \.self) { option in
                        let active = scope == option
                        Button {
                            scope = option
                        } label: {
                            HStack(spacing: 12) {
                                ReadingStyle.icon(option.icon, size: 21)
                                Text(option.title)
                                Spacer(minLength: 4)
                                Text(items.filter { $0.inScope(option) }.count, format: .number)
                                    .font(.footnote.monospacedDigit()).foregroundStyle(ReadingStyle.muted)
                            }
                            .fontWeight(active ? .semibold : .regular)
                            .foregroundStyle(active ? ReadingStyle.accent : ReadingStyle.ink)
                            .padding(.horizontal, 12).frame(minHeight: 46)
                            .background(active ? ReadingStyle.wash : .clear, in: RoundedRectangle(cornerRadius: 11))
                            .contentShape(Rectangle())
                        }.accessibilityAddTraits(active ? .isSelected : [])
                    }
                    Divider().padding(.vertical, 12)
                    destinations.buttonStyle(ShelfRailAction())
                }
            }
            Divider()
            VStack(alignment: .leading, spacing: 3) { preferences.buttonStyle(ShelfRailAction()) }
        }
        .padding(14)
        .background { PaperStock(color: ReadingStyle.rail).ignoresSafeArea() }
        .overlay(alignment: .trailing) { Divider() }
    }

    private struct ShelfRailAction: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label.labelStyle(.titleAndIcon)
                .foregroundStyle(ReadingStyle.ink)
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
                .background(configuration.isPressed ? ReadingStyle.wash : .clear, in: RoundedRectangle(cornerRadius: 11))
                .contentShape(Rectangle())
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            ReadingStyle.icon("search", size: 19)
            TextField("搜索书名或作者", text: $query)
                .focused($focused)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .submitLabel(.search)
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("清空搜索")
            }
        }
        .frame(minHeight: 44)
        .padding(.horizontal, 12)
        .background(ReadingStyle.rail, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(ReadingStyle.rule))
    }

    @ViewBuilder private func heading(_ layout: ShelfLayout) -> some View {
        let font = ReadingStyle.heading(layout.compact ? 29 : 34, relativeTo: .largeTitle)
        if layout.sidebar {
            Text(scope.title).font(font).accessibilityAddTraits(.isHeader)
        } else {
            Menu {
                Section { destinations }
                Section { preferences }
            } label: {
                HStack(spacing: 7) {
                    Text("书架").font(font).lineLimit(1).minimumScaleFactor(0.7)
                    Image(systemName: "chevron.down").font(.caption.bold())
                        .foregroundStyle(ReadingStyle.muted)
                }.frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("书架，切换工作区与设置")
            .accessibilityHint("我的创作、个人知识库、知识检索、iCloud 书架和设置")
        }
    }

    private func titleBar(_ layout: ShelfLayout) -> some View {
        HStack(spacing: layout.compact ? 2 : 12) {
            if layout.compact && searching {
                searchField
                Button {
                    query = ""
                    searching = false
                    focused = false
                } label: {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }.accessibilityLabel("取消搜索")
            } else {
                heading(layout)
                Spacer(minLength: 0)
                if !items.isEmpty {
                    if layout.compact {
                        Button {
                            searching = true
                            focused = true
                        } label: {
                            ReadingStyle.icon("search").frame(width: 44, height: 44).contentShape(Rectangle())
                        }.accessibilityLabel("搜索资料")
                    } else {
                        searchField.frame(maxWidth: 256)
                    }
                }
                Button { workspace(.start) } label: {
                    ReadingStyle.icon("start-writing").frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("开始写作")
                if !items.isEmpty {
                    Button(action: chooseFile) {
                        ReadingStyle.icon("plus", size: 21)
                            .foregroundStyle(ReadingStyle.onAccent).frame(width: 36, height: 36)
                            .background(ReadingStyle.accent, in: Circle())
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }.accessibilityLabel("导入资料").disabled(importing)
                }
            }
        }
        .padding(.horizontal, layout.margin)
        .padding(.top, layout.compact ? 8 : 20)
        .padding(.bottom, layout.compact ? 13 : 22)
        .onChange(of: layout.compact) { _, compact in
            searching = compact && (focused || !query.isEmpty)
        }
    }

    private func filters(_ layout: ShelfLayout, count: Int) -> some View {
        HStack(spacing: 6) {
            if layout.sidebar {
                Text("\(count) 份资料").font(.subheadline.monospacedDigit()).foregroundStyle(ReadingStyle.muted)
            } else {
                Menu {
                    Picker("分类", selection: $scope) {
                        ForEach(ShelfScope.allCases, id: \.self) { item in
                            Text(item.rawValue).tag(item)
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Text(scope.rawValue).font(.headline)
                        Text("\(count)").font(.subheadline.monospacedDigit()).foregroundStyle(ReadingStyle.muted)
                        Image(systemName: "chevron.down").font(.caption2.bold())
                    }.frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }.accessibilityLabel("分类，" + scope.rawValue).accessibilityValue("\(count) 份资料")
            }
            Spacer()
            Menu {
                Picker("排序", selection: $order) {
                    ForEach(ShelfSort.allCases, id: \.self) { item in Text(item.rawValue).tag(item) }
                }
            } label: {
                Image(systemName: "arrow.up.arrow.down")
                    .foregroundStyle(ReadingStyle.accent)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel("排序，" + order.rawValue)
        }
    }

    private var emptyShelf: some View {
        VStack(spacing: 12) {
            Image("ShelfBook").resizable().scaledToFit().frame(maxWidth: 220, maxHeight: 142)
                .accessibilityHidden(true)
            Button(action: chooseFile) {
                Label("导入 PDF 或 TXT", systemImage: "plus")
            }.buttonStyle(ReadingAction()).disabled(importing)
            if !connected {
                Button(action: cloud) {
                    Label("选择 iCloud 书架", systemImage: "icloud")
                        .foregroundStyle(ReadingStyle.accent).frame(minHeight: 44)
                }
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity)
    }

    private var noMatches: some View {
        ContentUnavailableView {
            if query.isEmpty, scope == .stars {
                Label("还没有星标", systemImage: "star")
            } else {
                Label("没有找到资料", systemImage: "magnifyingglass")
            }
        } description: {
            if query.isEmpty, scope == .stars { Text("长按封面可以加星标。") }
        } actions: {
            Button("查看全部") {
                scope = .all
                query = ""
                searching = false
                focused = false
            }.buttonStyle(ReadingAction())
        }
    }

    @ViewBuilder private func library(_ layout: ShelfLayout) -> some View {
        if items.isEmpty {
            GeometryReader { bounds in
                ScrollView {
                    emptyShelf.frame(minHeight: bounds.size.height * 0.88)
                }
            }
        } else {
            let filtered = matches
            let compact = layout.compact
            let columns = Array(repeating: GridItem(.flexible(minimum: 1), spacing: layout.gap, alignment: .top),
                                count: layout.columns)
            ScrollView {
                VStack(alignment: .leading, spacing: compact ? 10 : 16) {
                    if let item = ShelfItem.resumeItem(items, scope: scope, query: query, searching: searching) {
                        NavigationLink(value: item.id) { ReadingHero(item: item, compact: compact) }
                    }
                    filters(layout, count: filtered.count)
                    if filtered.isEmpty {
                        noMatches
                    } else {
                        LazyVGrid(columns: columns, spacing: compact ? 21 : 26) {
                            ForEach(filtered) { item in
                                NavigationLink(value: item.id) { ShelfTile(item: item, compact: compact) }
                                    .contextMenu {
                                        Button("资料详情", systemImage: "info.circle") { detail(item.id) }
                                        Button(item.starred ? "取消星标" : "加星标", systemImage: item.starred ? "star.slash" : "star") {
                                            star(item.id)
                                        }
                                        Button("从本机移除", systemImage: "book.closed") { remove(item.id) }
                                        Button("从本机移除并排除同步", systemImage: "trash", role: .destructive) {
                                            removeShared(item.id)
                                        }
                                    }
                            }
                        }
                    }
                }.padding(.horizontal, layout.margin).padding(.bottom, 32)
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }
}
