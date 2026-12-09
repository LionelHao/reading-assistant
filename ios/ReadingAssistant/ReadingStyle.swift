import SwiftUI

enum ReadingStyle {
    private static func color(_ light: UInt32, _ dark: UInt32) -> UIColor {
        UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        }
    }
    static let discussionHighlight = UIColor.systemYellow.withAlphaComponent(0.45)
    static let pageColor = color(0xF7F5ED, 0x191E1B)
    static let paper = Color(uiColor: pageColor)
    static let surface = Color(uiColor: color(0xFFFDF7, 0x262D27))
    static let ink = Color(uiColor: color(0x202F28, 0xF0EFE2))
    static let muted = Color(uiColor: color(0x576559, 0xB5C0B3))
    static let accent = Color(uiColor: color(0x285440, 0xB4D9B8))
    static let onAccent = Color(uiColor: color(0xFFFDF3, 0x162C1F))
    static let wash = Color(uiColor: color(0xE7EBDD, 0x303C31))
    static let rule = Color(uiColor: color(0xD5D9CB, 0x434D44))
}

struct ReadingAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.subheadline.weight(.semibold))
            .padding(.horizontal, 17).frame(minHeight: 44)
            .foregroundStyle(enabled ? ReadingStyle.onAccent : ReadingStyle.muted)
            .background(enabled ? ReadingStyle.accent : ReadingStyle.wash, in: Capsule())
            .opacity(configuration.isPressed ? 0.78 : 1)
    }
}

struct ReadingHero: View {
    let book: Book?
    let returning: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if book != nil {
                Label(returning ? "继续阅读" : "最近导入", systemImage: "bookmark.fill")
                    .font(.caption.weight(.semibold))
            }
            Text(book?.title ?? "导入第一本文档")
                .font(.system(.title, design: .serif, weight: .semibold))
                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
            HStack {
                Text(book.map { "\($0.formatLabel)\($0.isWeb ? "" : "  ·  第 \($0.page + 1) \($0.isPDF ? "页" : "节")")" }
                     ?? "支持 TXT 与 PDF")
                    .font(.callout)
                Spacer()
                Image(systemName: book == nil ? "plus" : "arrow.up.right")
                    .font(.system(size: 17, weight: .medium)).padding(10)
                    .overlay(Circle().strokeBorder(.white.opacity(0.55)))
            }
        }
        .foregroundStyle(.white)
        .padding(22)
        .frame(maxWidth: .infinity, minHeight: book == nil ? 308 : 208, alignment: .bottomLeading)
        .background {
            GeometryReader { geo in
                ZStack {
                    Color(red: 0.16, green: 0.26, blue: 0.19)
                    if let art = CoverArt.landscape {
                        Image(uiImage: art).resizable().scaledToFill()
                            .frame(width: geo.size.width, height: geo.size.height).clipped()
                    }
                    LinearGradient(colors: [.black.opacity(0.04), .black.opacity(0.16), .black.opacity(0.76)],
                                   startPoint: .topTrailing, endPoint: .bottomLeading)
                    LinearGradient(colors: [.clear, .black.opacity(0.30)], startPoint: .top, endPoint: .bottom)
                }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .accessibilityElement(children: .combine)
    }
}

private enum CoverArt {
    static func image(_ name: String) -> UIImage? {
        Bundle.main.path(forResource: name, ofType: "jpg").flatMap(UIImage.init(contentsOfFile:))
    }
    static let landscape = image("reading-hero")
    static let tiles: [UIImage] = {
        guard let source = image("reading-covers")?.cgImage else { return [] }
        let width = source.width / 3, height = source.height / 2
        return (0..<6).compactMap { i in
            source.cropping(to: CGRect(x: (i % 3) * width, y: (i / 3) * height,
                                        width: width, height: height)).map { UIImage(cgImage: $0) }
        }
    }()
}

struct BookRow: View {
    @ObservedObject var book: Book
    var body: some View {
        HStack(spacing: 15) {
            ZStack(alignment: .leading) {
                ReadingStyle.wash
                if !CoverArt.tiles.isEmpty {
                    Image(uiImage: CoverArt.tiles[Int(book.id.uuid.0) % CoverArt.tiles.count])
                        .resizable().scaledToFill().frame(width: 49, height: 65).clipped()
                }
                Rectangle().fill(.black.opacity(0.19)).frame(width: 4)
            }
            .frame(width: 49, height: 65).clipShape(RoundedRectangle(cornerRadius: 4))
            .shadow(color: .black.opacity(0.12), radius: 2, x: 1, y: 2).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 7) {
                Text(book.title).font(.headline).lineLimit(3).foregroundStyle(ReadingStyle.ink)
                Text("\(book.formatLabel)\(book.isWeb ? "" : "  ·  第 \(book.page + 1) \(book.isPDF ? "页" : "节")")")
                    .font(.caption).foregroundStyle(ReadingStyle.muted)
            }
            Spacer(minLength: 2)
            Image(systemName: "chevron.right").font(.caption.weight(.medium)).foregroundStyle(ReadingStyle.muted)
        }.padding(.vertical, 12).contentShape(Rectangle())
    }
}
