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

    static func read(_ id: UUID) -> Self {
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

    var format: String { isPDF ? "PDF" : metadata.isArticle ? "网页" : "TXT" }
    var location: String {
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
                                .font(.custom("SongtiSC-Bold", fixedSize: width * 0.12))
                                .fontWeight(.bold).tracking(width * 0.004)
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
                    LinearGradient(colors: [.black.opacity(0.12), .clear, .black.opacity(0.08), .clear],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(width: width * 0.06)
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
            .clipShape(UnevenRoundedRectangle(topLeadingRadius: 3, bottomLeadingRadius: 3,
                                              bottomTrailingRadius: 7, topTrailingRadius: 7))
            .shadow(color: .black.opacity(0.14), radius: 4, y: 3)
            .accessibilityHidden(true)
            .task(id: item.format) {
                guard item.isPDF || item.metadata.isArticle else { return }
                let image = await ShelfArtwork.shared.thumbnail(item)
                if !Task.isCancelled { original = image }
            }
    }
}


struct ReadingHero: View {
    let item: ShelfItem?
    let compact: Bool
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 7) {
                    ReadingStyle.icon("book", size: 16)
                    Text(item == nil ? "我的书架" : item?.recent == .max ? "最近导入" : "继续阅读")
                        .font(.subheadline.weight(.medium))
                    if compact { ReadingStyle.icon("arrow", size: 15) }
                }.foregroundStyle(ReadingStyle.accent)
                Text(item?.title ?? "导入第一本文档")
                    .font(ReadingStyle.heading(compact ? 23 : 29))
                    .lineLimit(textSize.isAccessibilitySize ? 3 : 2)
                    .minimumScaleFactor(0.75)
                HStack(spacing: 6) {
                    Text(item?.location ?? "支持 TXT 与 PDF").lineLimit(1)
                    if let item, item.progress > 0 {
                        Text("·  " + item.progressLabel).fixedSize()
                    }
                }.font(.footnote).foregroundStyle(ReadingStyle.muted)
                if !compact {
                    HStack(spacing: 7) {
                        Text(item == nil ? "选择文件" : item?.recent == .max ? "开始阅读" : "接着读")
                        ReadingStyle.icon("arrow", size: 16)
                    }
                    .foregroundStyle(ReadingStyle.onAccent).font(.subheadline.weight(.medium))
                    .padding(.vertical, 7).padding(.horizontal, 14)
                    .background(ReadingStyle.accent, in: RoundedRectangle(cornerRadius: 8))
                    .padding(.top, 7)
                }
            }
            Spacer(minLength: 0)
            if !textSize.isAccessibilitySize {
                Image("ShelfBook").resizable().scaledToFit()
                    .frame(maxWidth: compact ? 158 : 285, maxHeight: compact ? 99 : 164)
                    .padding(.trailing, compact ? 0 : 30)
                    .brightness(colorScheme == .dark ? 0.19 : 0)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(ReadingStyle.ink)
        .padding(.leading, compact ? 18 : 30)
        .padding(.trailing, compact ? 6 : 24)
        .padding(.vertical, compact ? 16 : 12)
        .frame(maxWidth: .infinity, minHeight: compact ? 132 : 182, alignment: .leading)
        .background(ReadingStyle.hero, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(ReadingStyle.rule))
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
            HStack(spacing: 5) {
                Text(item.format)
                    .font(.caption2.weight(.medium)).padding(.horizontal, 4).padding(.vertical, 1)
                    .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(ReadingStyle.rule))
                if !compact { Text(item.metadata.byline).lineLimit(1) }
                Spacer(minLength: 0)
                Text(item.progressLabel).monospacedDigit().fixedSize()
            }.font(.caption).foregroundStyle(ReadingStyle.muted)
            ProgressView(value: Double(item.progress), total: 100)
                .tint(ReadingStyle.accent.opacity(0.78)).scaleEffect(x: 1, y: compact ? 0.6 : 0.8)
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
                    Button(action: toggleStar) {
                        Label(item.starred ? "取消星标" : "加星标", systemImage: item.starred ? "star.fill" : "star")
                    }.frame(minHeight: 44)
                    Button(item.recent == .max ? "开始阅读" : "继续阅读", action: open)
                        .buttonStyle(ReadingAction())
                }.padding(20).frame(maxWidth: .infinity)
            }
            .background(ReadingStyle.paper)
            .navigationTitle("资料详情").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("关闭") { dismiss() } }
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

    @State private var scope = ShelfScope.all
    @State private var order = ShelfSort.recent
    @State private var query = ""
    @State private var searching = false
    @FocusState private var focused: Bool
    @Environment(\.dynamicTypeSize) private var textSize

    private var featured: ShelfItem? { items.min { $0.recent < $1.recent } }
    private var matches: [ShelfItem] { ShelfItem.matching(items, scope: scope, query: query, order: order) }

    var body: some View {
        GeometryReader { proxy in
            let layout = ShelfLayout(width: proxy.size.width, height: proxy.size.height, textSize: textSize)
            HStack(spacing: 0) {
                if layout.sidebar { sidebar }
                VStack(spacing: 0) {
                    titleBar(layout)
                    if !layout.sidebar { shortcuts(layout) }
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

    private func shortcut(_ screen: WorkspaceScreen, _ text: String, _ symbol: String) -> some View {
        Button { workspace(screen) } label: {
            Label(text, systemImage: symbol)
                .font(.subheadline.weight(.medium)).foregroundStyle(ReadingStyle.accent)
                .padding(.horizontal, 11).frame(minHeight: 44)
                .background(ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
        }
    }

    private func shortcuts(_ layout: ShelfLayout) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                shortcut(.start, "开始写作", "square.and.pencil")
                shortcut(.writing, "我的创作", "doc.text")
                shortcut(.vault, "个人知识库", "folder")
            }.padding(.horizontal, layout.margin)
        }.fixedSize(horizontal: false, vertical: true).padding(.bottom, 9)
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Image("ShelfLogo").resizable().frame(width: 45, height: 45).accessibilityHidden(true)
                Text("阅读助理").font(ReadingStyle.heading(24))
            }.padding(.bottom, 16)
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    tab(.all, sidebar: true)
                    tab(.stars, sidebar: true)
                    Button(action: knowledgeSearch) {
                        HStack(spacing: 12) {
                            ReadingStyle.icon("compass")
                            Text("知识检索")
                        }.padding(.horizontal, 14).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    shortcut(.vault, "个人知识库", "folder")
                    shortcut(.writing, "我的创作", "doc.text")
                    shortcut(.start, "开始写作", "square.and.pencil")
                    Text("分类").font(.footnote).foregroundStyle(ReadingStyle.muted)
                        .padding(.top, 20).padding(.leading, 14).padding(.bottom, 4)
                    tab(.books, sidebar: true)
                    tab(.articles, sidebar: true)
                }
            }
            Button(action: cloud) {
                HStack(spacing: 12) {
                    ReadingStyle.icon("cloud")
                    Text("iCloud 书架")
                }.padding(.horizontal, 14).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            Divider().padding(.vertical, 8)
            Button(action: settings) {
                HStack(spacing: 12) {
                    ReadingStyle.icon("settings")
                    Text("设置")
                }.padding(.horizontal, 14).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
        }
        .padding(16).padding(.vertical, 9).frame(width: 220)
        .background(ReadingStyle.rail.ignoresSafeArea())
        .overlay(alignment: .trailing) { Divider() }
    }

    private func tab(_ candidate: ShelfScope, sidebar: Bool) -> some View {
        let active = scope == candidate
        return Button { scope = candidate } label: {
            HStack(spacing: sidebar ? 12 : 4) {
                if sidebar || candidate == .stars { ReadingStyle.icon(candidate.icon, size: sidebar ? 21 : 16) }
                Text(sidebar ? candidate.title : candidate.rawValue)
                if sidebar {
                    Spacer()
                    Text(items.filter { $0.inScope(candidate) }.count, format: .number)
                        .font(.footnote.monospacedDigit())
                }
            }
            .font(sidebar ? .body : .subheadline).fontWeight(active ? .semibold : .regular)
            .foregroundStyle(active ? ReadingStyle.accent : ReadingStyle.ink)
            .padding(.horizontal, sidebar ? 14 : 9)
            .frame(minHeight: sidebar ? 44 : 34)
            .background(active ? ReadingStyle.wash : .clear, in: RoundedRectangle(cornerRadius: 9))
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }.accessibilityAddTraits(active ? .isSelected : [])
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
                    Image(systemName: "xmark.circle.fill").frame(width: 30, height: 44)
                }.accessibilityLabel("清空搜索")
            }
        }
        .frame(minHeight: 44)
        .padding(.horizontal, 12)
        .background(ReadingStyle.rail, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(ReadingStyle.rule))
    }

    private func titleBar(_ layout: ShelfLayout) -> some View {
        HStack(spacing: layout.compact ? 2 : 10) {
            if layout.compact && (searching || !query.isEmpty) {
                searchField
                Button("取消") { query = ""; searching = false; focused = false }
                    .foregroundStyle(ReadingStyle.accent).frame(minWidth: 54, minHeight: 44)
            } else {
                Text(layout.sidebar ? scope.title : ShelfScope.all.title)
                    .font(ReadingStyle.heading(layout.compact ? 30 : 34, relativeTo: .largeTitle))
                    .lineLimit(1).minimumScaleFactor(0.65)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if !layout.sidebar {
                    Button(action: knowledgeSearch) {
                        HStack(spacing: 5) {
                            if !layout.compact { ReadingStyle.icon("compass", size: 19) }
                            Text(layout.compact ? "检索" : "知识检索")
                                .font(.subheadline.weight(.semibold)).lineLimit(1)
                        }
                        .frame(minWidth: 44, minHeight: 44).foregroundStyle(ReadingStyle.accent)
                        .contentShape(Rectangle())
                    }.accessibilityLabel("知识检索")
                }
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
                if !layout.sidebar {
                    Button(action: settings) {
                        ReadingStyle.icon("settings").frame(width: 44, height: 44).contentShape(Rectangle())
                    }.accessibilityLabel("设置")
                }
                Button(action: chooseFile) {
                    HStack(spacing: 7) {
                        ReadingStyle.icon("plus", size: layout.compact ? 22 : 18)
                        if !layout.compact { Text("导入资料") }
                    }
                    .padding(.horizontal, layout.compact ? 0 : 15)
                    .frame(minWidth: 37, minHeight: layout.compact ? 37 : 44)
                    .foregroundStyle(ReadingStyle.onAccent)
                    .background(ReadingStyle.accent, in: RoundedRectangle(cornerRadius: layout.compact ? 20 : 10))
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }.accessibilityLabel("导入资料").disabled(importing)
            }
        }
        .padding(.horizontal, layout.margin)
        .padding(.top, layout.compact ? 7 : 20)
        .padding(.bottom, layout.compact ? 13 : 22)
    }

    private var sortMenu: some View {
        Menu {
            Picker("排序", selection: $order) {
                ForEach(ShelfSort.allCases, id: \.self) { item in Text(item.rawValue).tag(item) }
            }
        } label: {
            HStack(spacing: 4) {
                Text(order.rawValue)
                ReadingStyle.icon("chevron-down", size: 16)
            }
            .frame(minHeight: 44)
            .font(.footnote).foregroundStyle(ReadingStyle.muted)
        }
        .accessibilityLabel("排序，" + order.rawValue)
    }

    @ViewBuilder private func filters(_ layout: ShelfLayout, count: Int) -> some View {
        if layout.sidebar {
            HStack {
                Text("共 \(count) 份资料").font(.subheadline.weight(.semibold))
                Spacer()
                sortMenu
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 4) {
                    ForEach(ShelfScope.allCases, id: \.self) { tab($0, sidebar: false).fixedSize() }
                    Spacer(minLength: 3)
                    sortMenu.fixedSize()
                }
                VStack(alignment: .leading, spacing: 0) {
                    ScrollView(.horizontal) {
                        HStack(spacing: 4) {
                            ForEach(ShelfScope.allCases, id: \.self) { tab($0, sidebar: false) }
                        }
                    }.scrollIndicators(.hidden)
                    sortMenu
                }
            }
        }
    }

    private func library(_ layout: ShelfLayout) -> some View {
        let filtered = matches
        let compact = layout.compact
        let columns = Array(repeating: GridItem(.flexible(minimum: 1), spacing: layout.gap, alignment: .top),
                            count: layout.columns)
        return ScrollView {
            VStack(alignment: .leading, spacing: compact ? 14 : 20) {
                if items.isEmpty {
                    Button(action: chooseFile) { ReadingHero(item: nil, compact: compact) }.disabled(importing)
                    if !connected {
                        Button(action: cloud) {
                            HStack { ReadingStyle.icon("cloud"); Text("选择 iCloud 书架") }
                                .foregroundStyle(ReadingStyle.accent).frame(maxWidth: .infinity, minHeight: 44)
                        }
                    }
                } else {
                    if query.isEmpty && !searching, scope == .all, let item = featured {
                        NavigationLink(value: item.id) { ReadingHero(item: item, compact: compact) }
                    }
                    filters(layout, count: filtered.count)
                    if filtered.isEmpty {
                        ContentUnavailableView {
                            Label(scope == .stars && query.isEmpty ? "还没有星标" : "没有找到符合条件的资料",
                                  systemImage: "books.vertical")
                        } description: {
                            Text("长按封面可以标星、查看资料详情。")
                        } actions: {
                            Button("查看全部") { scope = .all; query = ""; searching = false }
                                .buttonStyle(ReadingAction())
                        }
                    } else {
                        LazyVGrid(columns: columns, spacing: compact ? 21 : 26) {
                            ForEach(filtered) { item in
                                NavigationLink(value: item.id) { ShelfTile(item: item, compact: compact) }
                                    .contextMenu {
                                        Button("资料详情", systemImage: "info.circle") { detail(item.id) }
                                        Button(item.starred ? "取消星标" : "加星标", systemImage: item.starred ? "star.slash" : "star") {
                                            star(item.id)
                                        }
                                        Button("从本机移除并排除同步", systemImage: "trash", role: .destructive) {
                                            remove(item.id)
                                        }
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

