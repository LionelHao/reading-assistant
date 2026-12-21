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
    static let pageColor = color(0xFBFAF5, 0x191E1B)
    static let paper = Color(uiColor: pageColor)
    static let surface = Color(uiColor: color(0xFFFDF7, 0x262D27))
    static let ink = Color(uiColor: color(0x242D28, 0xF0EFE2))
    static let muted = Color(uiColor: color(0x626C63, 0xB5C0B3))
    static let accent = Color(uiColor: color(0x20604B, 0xB4D9B8))
    static let onAccent = Color(uiColor: color(0xFFFDF3, 0x162C1F))
    static let wash = Color(uiColor: color(0xE7EEE7, 0x303C31))
    static let rail = Color(uiColor: color(0xF0F1E9, 0x202721))
    static let hero = Color(uiColor: color(0xEDF1E6, 0x303C31))
    static let rule = Color(uiColor: color(0xDFDFD5, 0x434D44))

    static func heading(_ size: CGFloat, relativeTo style: Font.TextStyle = .title) -> Font {
        .custom("SongtiSC-Bold", size: size, relativeTo: style).weight(.bold)
    }

    static func icon(_ name: String, size: CGFloat = 22) -> some View {
        Image("ra-" + name).renderingMode(.template).resizable().scaledToFit()
            .frame(width: size, height: size).accessibilityHidden(true)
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
