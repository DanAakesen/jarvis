import Foundation

/// The personal backdrop of the shared Appearance profile: the dotted page of the design, one colour or a private
/// uploaded picture. The profile keeps `backdrop` (dots, color or image), `backdrop-color` and `backdrop-image`, so the
/// same choice shows on the iPhone and in the Windows app. A stored colour or picture stays when the choice goes back
/// to dots, so choosing it again needs no new upload.
public enum JarvisBackdropChoice: Equatable, Sendable {
    case dots
    case color(String)
    case image(String)

    /// A choice without what it needs to be drawn is the dotted page, the same as every other client does.
    public init(values: [String: JarvisSettingsValue]) {
        let colour = values["backdrop-color"]?.stringValue.flatMap { JarvisBackdropRules.isColor($0) ? $0.uppercased() : nil }
        let revision = values["backdrop-image"]?.stringValue.flatMap { JarvisBackdropRules.isRevision($0) ? $0 : nil }
        switch values["backdrop"]?.stringValue {
        case "color": self = colour.map(Self.color) ?? .dots
        case "image": self = revision.map(Self.image) ?? .dots
        default: self = .dots
        }
    }

    /// What is drawn behind everything in a display mode.
    public func look(mode: JarvisThemeMode) -> JarvisBackdropLook {
        switch self {
        case .dots: .dots
        case .color(let hex): JarvisBackdropRules.readableColor(hex, mode: mode).map(JarvisBackdropLook.color) ?? .dots
        case .image(let revision): .image(revision: revision, scrim: JarvisBackdropRules.scrimOpacity(mode: mode))
        }
    }

    /// The picture a choice or an edit needs on the phone.
    public var revision: String? {
        if case .image(let revision) = self { return revision }
        return nil
    }

    /// What the opening and the gate screens draw: the choice Home draws, except that the private picture waits for
    /// the unlocked owner, never reaches the app switcher and is nil until the phone has it. Nil is the plain page,
    /// so a picture is never preceded by the default dots.
    public func underOpening(isUnlocked: Bool, isCovered: Bool, hasPicture: Bool) -> JarvisBackdropChoice? {
        if case .image = self, !isUnlocked || isCovered || !hasPicture { return nil }
        return self
    }

    /// All this phone keeps of the choice through sign-out: the colour or the dots, and of a picture only that one was
    /// chosen.
    public var keptForGate: String {
        switch self {
        case .dots: "dots"
        case .color(let hex): hex
        case .image: "picture"
        }
    }

    /// The signed-out choice from what was kept; nil is the plain page, for a picture the phone no longer has.
    public static func signedOut(kept: String?) -> JarvisBackdropChoice? {
        guard let kept else { return .dots }
        if kept == "picture" { return nil }
        return JarvisBackdropRules.isColor(kept) ? .color(kept) : .dots
    }
}

/// The backdrop as drawn: the dotted page, a colour that keeps text readable, or a picture under a layer of the page
/// colour. `scrim` (0 to 1) is the strength of that layer when nothing is known about the picture; a measured picture
/// gets `JarvisBackdropRules.veil` instead, which only covers the parts that need it.
public enum JarvisBackdropLook: Equatable, Sendable {
    case dots
    case color(String)
    case image(revision: String, scrim: Double)
}

public enum JarvisBackdropImageType: Equatable, Sendable {
    case png, jpeg, webp

    public var mimeType: String {
        switch self {
        case .png: "image/png"
        case .jpeg: "image/jpeg"
        case .webp: "image/webp"
        }
    }

    public var fileExtension: String {
        switch self {
        case .png: "png"
        case .jpeg: "jpg"
        case .webp: "webp"
        }
    }
}

/// What a picture upload is answered with. The picture is stored privately; it is only used once `revision` is saved as
/// `backdrop-image`.
public struct JarvisBackdropUpload: Decodable, Equatable, Sendable {
    public let revision: String
    public let width: Int
    public let height: Int
    public let size: Int
}

/// What the readability layer needs to know about a picture, measured on a reduced copy of it: a grid over the whole
/// picture whose cells each hold the lightest and the darkest colour (by luminance) they cover, as r, g, b per cell,
/// row by row.
public struct JarvisBackdropToneGrid: Equatable, Sendable {
    public let columns: Int
    public let rows: Int
    public let lightest: [UInt8]
    public let darkest: [UInt8]
}

/// The page-coloured layer to draw over a measured picture: the opacity (0 to 255) of the page colour in each cell of
/// the grid, row by row. Stretched smoothly over the whole picture it keeps text readable wherever the picture is bright
/// (dark modes) or dark (light modes) and leaves the rest of the picture alone.
public struct JarvisBackdropVeil: Equatable, Sendable {
    public let columns: Int
    public let rows: Int
    public let alpha: [UInt8]
}

/// The server's own sentence for a picture it did not take (too large, not a picture, too many pixels), or this
/// device's check before sending.
public enum JarvisBackdropError: Error, Equatable, Sendable {
    case refused(String)
}

/// The shared rules of the backdrop. They mirror `packages/contracts/src/backdrop.js`, which is the one source of the
/// limits and of the readability maths, so a colour or picture reads the same on every device.
public enum JarvisBackdropRules {
    public static let uploadLimit = 10 * 1024 * 1024
    /// The server stores a JPEG of at most this size; a bigger answer is not a stored picture.
    public static let storedLimit = 5 * 1024 * 1024
    /// A picture is scaled to fit inside this box before it is sent.
    public static let longestEdge = 2880

    public static let notAPicture = "That file is not a PNG, JPEG or WebP picture."
    public static let tooLarge = "That picture is over 10 MB. Choose a smaller one."

    /// How solid an in-page surface (panel, card, row, field, sheet fill) is over a chosen colour or picture at the
    /// default Glass, and the least it may become. The dotted page keeps solid surfaces.
    public static let surfaceOpacity = 0.74
    public static let surfaceOpacityFloor = 0.62

    public static func surfaceOpacity(glass: Double) -> Double {
        JarvisMaterialSettings.floatingOpacity(surfaceOpacity, glass: glass, floor: surfaceOpacityFloor)
    }

    /// A 32-character lowercase hex name, the first half of the stored picture's SHA-256.
    public static func isRevision(_ value: String) -> Bool {
        value.utf8.count == 32 && value.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }

    /// `#RRGGBB`, either case.
    public static func isColor(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        return bytes.count == 7 && bytes[0] == 35 && bytes.dropFirst().allSatisfy {
            ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 70) || ($0 >= 97 && $0 <= 102)
        }
    }

    /// PNG, JPEG or WebP by the file's own first bytes, never by its name.
    public static func imageType(of data: Data) -> JarvisBackdropImageType? {
        let head = [UInt8](data.prefix(12))
        if head.count >= 8, head.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return .png }
        if head.count >= 3, head.starts(with: [0xFF, 0xD8, 0xFF]) { return .jpeg }
        if head.count >= 12, head.starts(with: [0x52, 0x49, 0x46, 0x46]), Array(head[8..<12]) == [0x57, 0x45, 0x42, 0x50] {
            return .webp
        }
        return nil
    }

    // MARK: Readability

    /// Contrast the weaker inks must keep on whatever sits behind them: 4.5 for muted text, 3 for faint text.
    static let mutedContrast = 4.5
    static let faintContrast = 3.0
    /// Added to the computed amount, so rounding a channel to a whole number never drops below the target.
    private static let margin = 0.02

    /// The page and the two weaker inks of a display mode (the weakest of the four designed themes), and the worst
    /// pixel a picture can hold: white in the dark modes and black in the light modes.
    private struct Palette {
        let page: [Double], muted: [Double], faint: [Double], worst: [Double]
    }

    private static func channels(_ hex: String) -> [Double]? {
        guard isColor(hex), let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        return [Double((value >> 16) & 0xFF), Double((value >> 8) & 0xFF), Double(value & 0xFF)]
    }

    private static func paletteOf(_ mode: JarvisThemeMode) -> Palette {
        switch mode {
        case .dark:
            Palette(page: channels("#141211")!, muted: channels("#b6afae")!, faint: channels("#918a89")!,
                    worst: channels("#FFFFFF")!)
        case .light:
            Palette(page: channels("#f7f5f4")!, muted: channels("#56524d")!, faint: channels("#666e6b")!,
                    worst: channels("#000000")!)
        }
    }

    private static func linear(_ value: Double) -> Double {
        let unit = value / 255
        return unit <= 0.04045 ? unit / 12.92 : pow((unit + 0.055) / 1.055, 2.4)
    }

    private static func luminance(_ rgb: [Double]) -> Double {
        0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
    }

    /// `linear` of every 8-bit channel value, for measuring a picture's pixels.
    private static let linearChannels: [Double] = (0...255).map { JarvisBackdropRules.linear(Double($0)) }

    private static func contrast(_ first: [Double], _ second: [Double]) -> Double {
        let high = max(luminance(first), luminance(second)), low = min(luminance(first), luminance(second))
        return (high + 0.05) / (low + 0.05)
    }

    /// WCAG contrast ratio of two `#RRGGBB` colours; nil when either is not one.
    public static func contrastRatio(_ first: String, _ second: String) -> Double? {
        guard let a = channels(first), let b = channels(second) else { return nil }
        return contrast(a, b)
    }

    private static func mix(_ page: [Double], _ other: [Double], _ amount: Double) -> [Double] {
        zip(page, other).map { ($0 * amount + $1 * (1 - amount)).rounded() }
    }

    private static func isReadable(_ rgb: [Double], _ palette: Palette) -> Bool {
        contrast(rgb, palette.muted) >= mutedContrast && contrast(rgb, palette.faint) >= faintContrast
    }

    /// How much of the page colour (0 to 1) must be mixed into `worst` so the weaker inks stay readable on the result.
    /// 0 when `worst` is readable as it is.
    public static func pageAmount(of worst: String, mode: JarvisThemeMode) -> Double? {
        channels(worst).map { amount(over: $0, mode: mode) }
    }

    private static func amount(over other: [Double], mode: JarvisThemeMode) -> Double {
        let palette = paletteOf(mode)
        if isReadable(other, palette) { return 0 }
        var low = 0.0, high = 1.0
        for _ in 0..<24 {
            let middle = (low + high) / 2
            if isReadable(mix(palette.page, other, middle), palette) { high = middle } else { low = middle }
        }
        return min(1, ((high + margin) * 1000).rounded(.up) / 1000)
    }

    /// The colour to show for a chosen backdrop colour: the colour itself, or the nearest shade of it with readable
    /// text. `#RRGGBB`, upper case; nil when `hex` is not a colour.
    public static func readableColor(_ hex: String, mode: JarvisThemeMode) -> String? {
        guard let amount = pageAmount(of: hex, mode: mode), let chosen = channels(hex) else { return nil }
        if amount == 0 { return hex.uppercased() }
        let shown = mix(paletteOf(mode).page, chosen, amount)
        return String(format: "#%02X%02X%02X", Int(shown[0]), Int(shown[1]), Int(shown[2]))
    }

    /// The opacity of the page-coloured layer over a picture. It is worked out for the worst pixel a picture can
    /// hold, so no photograph can make the text unreadable.
    public static func scrimOpacity(mode: JarvisThemeMode) -> Double {
        amount(over: paletteOf(mode).worst, mode: mode)
    }

    // MARK: Measured pictures

    /// A picture is measured after it is reduced to this many pixels on its longest side, in cells of about this many
    /// reduced pixels. A cell is then a few dozen screen pixels, the size of a word, so the layer follows the picture
    /// and not the single glyphs.
    public static let veilLongestEdge = 256
    public static let veilCell = 8

    /// The size a picture of `width` x `height` is reduced to before it is measured.
    public static func measureSize(width: Int, height: Int) -> (width: Int, height: Int)? {
        guard width > 0, height > 0 else { return nil }
        let scale = min(1, Double(veilLongestEdge) / Double(max(width, height)))
        return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
    }

    /// Measures a reduced picture: `rgba` holds `width` x `height` opaque 8-bit sRGB pixels, row by row. The same
    /// measurement as `backdropToneGrid` in the shared contract. Nil when the pixels are not that many.
    public static func toneGrid(rgba: [UInt8], width: Int, height: Int) -> JarvisBackdropToneGrid? {
        guard width > 0, height > 0, rgba.count >= width * height * 4 else { return nil }
        let columns = (width + veilCell - 1) / veilCell, rows = (height + veilCell - 1) / veilCell
        let cells = columns * rows
        var lightest = [UInt8](repeating: 0, count: cells * 3), darkest = lightest
        var high = [Double](repeating: -1, count: cells), low = [Double](repeating: 2, count: cells)
        for y in 0..<height {
            let rowStart = (y * rows / height) * columns
            for x in 0..<width {
                let at = (y * width + x) * 4
                let red = rgba[at], green = rgba[at + 1], blue = rgba[at + 2]
                let tone = 0.2126 * linearChannels[Int(red)] + 0.7152 * linearChannels[Int(green)] + 0.0722 * linearChannels[Int(blue)]
                let cell = rowStart + x * columns / width
                if tone > high[cell] {
                    high[cell] = tone
                    lightest[cell * 3] = red; lightest[cell * 3 + 1] = green; lightest[cell * 3 + 2] = blue
                }
                if tone < low[cell] {
                    low[cell] = tone
                    darkest[cell * 3] = red; darkest[cell * 3 + 1] = green; darkest[cell * 3 + 2] = blue
                }
            }
        }
        return JarvisBackdropToneGrid(columns: columns, rows: rows, lightest: lightest, darkest: darkest)
    }

    /// The layer to draw over a measured picture, the same as `backdropVeil` in the shared contract. Each cell is covered
    /// just enough that the weaker inks stay readable on the lightest (dark modes) or the darkest (light modes) colour in
    /// it, and also takes the strongest need of its neighbours, so a layer stretched smoothly over the picture is never
    /// weaker than the cell under a word asks for. A dark picture in a dark mode is left almost untouched.
    public static func veil(of grid: JarvisBackdropToneGrid, mode: JarvisThemeMode) -> JarvisBackdropVeil {
        let colours = mode == .dark ? grid.lightest : grid.darkest
        let columns = grid.columns, rows = grid.rows
        var known: [UInt32: Double] = [:]
        var need = [Double](repeating: 0, count: columns * rows)
        for cell in 0..<need.count {
            let red = colours[cell * 3], green = colours[cell * 3 + 1], blue = colours[cell * 3 + 2]
            let key = UInt32(red) << 16 | UInt32(green) << 8 | UInt32(blue)
            if let cached = known[key] {
                need[cell] = cached
            } else {
                let needed = amount(over: [Double(red), Double(green), Double(blue)], mode: mode)
                known[key] = needed
                need[cell] = needed
            }
        }
        var alpha = [UInt8](repeating: 0, count: need.count)
        for row in 0..<rows {
            for column in 0..<columns {
                var strongest = 0.0
                for y in max(0, row - 1)...min(rows - 1, row + 1) {
                    for x in max(0, column - 1)...min(columns - 1, column + 1) {
                        strongest = max(strongest, need[y * columns + x])
                    }
                }
                alpha[row * columns + column] = UInt8(min(255, (strongest * 255).rounded(.up)))
            }
        }
        return JarvisBackdropVeil(columns: columns, rows: rows, alpha: alpha)
    }
}
