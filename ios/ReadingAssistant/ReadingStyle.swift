import SwiftUI

// Only the display layer reads the stock. If an asset is absent the underlying
// colors and system faces still render, including in standalone test targets.
enum BookPaper {
    static func file(_ name: String) -> URL? {
        Bundle.main.url(forResource: name, withExtension: nil, subdirectory: "BookPaper")
    }

    static let css: String = {
        guard let url = file("stock.css") else { return "" }
        do { return try String(contentsOf: url, encoding: .utf8) }
        catch { return "" }
    }()

    static let texture = file("fibres.png").flatMap { UIImage(contentsOfFile: $0.path) }
    static let regular = face("Regular")
    static let bold = face("Bold")

    private static func face(_ weight: String) -> String? {
        ["SongtiSC-", "NotoSerifSC-"].map { $0 + weight }.first { UIFont(name: $0, size: 18) != nil }
    }
}

struct PaperStock: View {
    let color: Color
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        color.overlay {
            if contrast != .increased, let image = BookPaper.texture {
                Rectangle().fill(ImagePaint(image: Image(uiImage: image), scale: 0.5))
                    .allowsHitTesting(false).accessibilityHidden(true)
            }
        }
    }
}

enum ReadingStyle {
    private static func color(_ rgb: UInt32) -> UIColor {
        UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }

    static let discussionHighlight = UIColor.systemYellow.withAlphaComponent(0.45)
    static let pageColor = color(0xFBFAF5)
    static var paper: some View { PaperStock(color: Color(uiColor: pageColor)).ignoresSafeArea() }
    static let surface = Color(uiColor: color(0xFFFEFA))
    static let sheet = Color(uiColor: color(0xFFFDF7))
    static let underleaf = Color(uiColor: color(0xF8F5ED))
    static let desk = color(0xEFEFE8)
    static let typeColor = color(0x27281F)
    static let toolbar = Color(uiColor: color(0xF6F6F1))
    static let shadow = Color(uiColor: color(0x3F3729))
    static let gold = Color(uiColor: color(0xC29036))
    static let ochre = Color(uiColor: color(0x825719))
    static let excerpt = LinearGradient(
        colors: [Color(uiColor: color(0xFAF2D9)), Color(uiColor: color(0xFCF8EB))],
        startPoint: .topLeading, endPoint: .bottomTrailing)
    static let ink = Color(uiColor: color(0x242D28))
    static let muted = Color(uiColor: color(0x626C63))
    static let accent = Color(uiColor: color(0x20604B))
    static let onAccent = Color(uiColor: color(0xFFFDF3))
    static let wash = Color(uiColor: color(0xE7EEE7))
    static let rail = Color(uiColor: color(0xF0F1E9))
    static let hero = Color(uiColor: color(0xEEF1E7))
    static let heroRule = Color(uiColor: color(0xDCE3D4))
    static let rule = Color(uiColor: color(0xDFDFD5))

    static func heading(_ size: CGFloat, relativeTo style: Font.TextStyle = .title) -> Font {
        if let name = BookPaper.bold { return .custom(name, size: size, relativeTo: style) }
        return .system(style, design: .serif, weight: .bold)
    }

    static func prose(_ size: CGFloat = 17) -> Font {
        if let name = BookPaper.regular { return .custom(name, size: size, relativeTo: .body) }
        return .system(.body, design: .serif)
    }

    static func printFont(_ size: CGFloat, bold: Bool = false) -> Font {
        if let name = bold ? BookPaper.bold : BookPaper.regular { return .custom(name, fixedSize: size) }
        return .system(size: size, weight: bold ? .bold : .regular, design: .serif)
    }

    static func icon(_ name: String, size: CGFloat = 22) -> some View {
        Image("ra-" + name).renderingMode(.template).resizable().scaledToFit()
            .frame(width: size, height: size).accessibilityHidden(true)
    }
}

extension View {
    func excerptPaper() -> some View {
        let shape = UnevenRoundedRectangle(topLeadingRadius: 3, bottomLeadingRadius: 3,
                                           bottomTrailingRadius: 9, topTrailingRadius: 9)
        return background(ReadingStyle.excerpt)
            .overlay { shape.strokeBorder(ReadingStyle.gold.opacity(0.32)) }
            .overlay(alignment: .leading) { ReadingStyle.gold.frame(width: 4) }
            .clipShape(shape)
    }

    func bookPage() -> some View {
        let shape = RoundedRectangle(cornerRadius: 5)
        return background(PaperStock(color: ReadingStyle.sheet))
            .clipShape(shape)
            .overlay { shape.strokeBorder(ReadingStyle.shadow.opacity(0.10)).allowsHitTesting(false) }
            .background {
                shape.fill(ReadingStyle.underleaf)
                    .padding(.horizontal, 3).offset(y: 3)
                    .shadow(color: ReadingStyle.shadow.opacity(0.26), radius: 1, y: 1)
            }
            .shadow(color: ReadingStyle.shadow.opacity(0.13), radius: 1, y: 1)
            .shadow(color: ReadingStyle.shadow.opacity(0.09), radius: 7, y: 5)
    }
}

struct ReadingAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.subheadline.weight(.semibold))
            .padding(.horizontal, 17).frame(minHeight: 44)
            .foregroundStyle(enabled ? ReadingStyle.onAccent : ReadingStyle.muted)
            .background(enabled ? ReadingStyle.accent : ReadingStyle.wash, in: RoundedRectangle(cornerRadius: 10))
            .opacity(configuration.isPressed ? 0.78 : 1)
    }
}

extension View {
    func readingAlert(_ message: Binding<String?>) -> some View {
        alert("阅读助理", isPresented: Binding(get: { message.wrappedValue != nil },
                                          set: { if !$0 { message.wrappedValue = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(message.wrappedValue ?? "") }
    }
}
