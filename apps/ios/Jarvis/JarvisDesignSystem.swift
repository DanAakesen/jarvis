import JarvisCore
import SwiftUI
import UIKit

// The shared design layer of the approved design (`.agents/skills/jarvis-design`): the theme and appearance in the
// environment, the Geist type scale, the motion curve and the flat page with its drifting dot grid. Screens take
// colours, type and motion from here and from the shared components; they never draw their own background.

// MARK: - Design environment

/// The approved design for the user's theme and appearance settings. `jarvisDesignRoot()` sets it at the root of
/// every window; components read it with `@Environment(\.jarvisDesign)`.
struct JarvisDesign: Equatable, Sendable {
    var palette: JarvisDesignPalette
    /// Appearance > Gradient (0–1): how strongly the accent glows and fades. 0 is flat.
    var gradient: Double
    /// Appearance > Glass (0–1): how much a floating surface lets the page through.
    var glass: Double
    /// Appearance > Frost (0–1): how much the page behind a floating surface is blurred.
    var frost: Double
    var cardGlow: JarvisCardGlow
    var cardGlowHex: String
    /// Appearance > Glow (0–1): scales the corner glow of every panel. 1 is as designed, 0 removes it.
    var glowStrength: Double
    /// Appearance > Background: the drifting dot grid (living) or the even page (studio).
    var background: JarvisBackgroundStyle

    static let standard = JarvisDesign(palette: JarvisDesignPalette(.standard), material: JarvisMaterialSettings())

    init(palette: JarvisDesignPalette, material: JarvisMaterialSettings) {
        self.palette = palette
        gradient = material[.gradient]
        glass = material[.glass]
        frost = material[.frost]
        cardGlow = material.glow
        cardGlowHex = material.customHex
        glowStrength = material.glowStrength
        background = material.background
    }

    /// The colour of a panel's corner glow: the accent, the second accent or the custom colour the user picked.
    var glowColor: Color {
        switch cardGlow {
        case .primary: palette.accent
        case .secondary: palette.accent2
        case .custom: JarvisRGBA(hex: cardGlowHex)?.color ?? palette.accent
        }
    }

    /// A floating surface (the More menu, the floating bar, the dock, sheets): its tint at `opacity` when Glass is at
    /// its default (48 %). More Glass lets more of the page through, less Glass makes the tint solid.
    func floating(_ color: Color, opacity: Double) -> Color {
        color.opacity(floatingOpacity(opacity))
    }

    func floatingOpacity(_ opacity: Double) -> Double {
        JarvisMaterialSettings.floatingOpacity(opacity, glass: glass, floor: 0.3)
    }

    /// A floating tint that must keep what floats over the page readable (the bottom backdrop, the floating bars, the
    /// More wheel's backing, #2455): Glass tunes it as `floatingOpacity` does, never under `floor`.
    func legibleOpacity(_ opacity: Double, floor: Double) -> Double {
        JarvisMaterialSettings.floatingOpacity(opacity, glass: glass, floor: floor)
    }

    /// The blur behind a floating surface, scaled by Frost: none at 0, `radius` at 100 %.
    func frostRadius(_ radius: CGFloat) -> CGFloat { radius * CGFloat(frost) }

    /// The system material nearest to the Frost blur and how much of it shows. SwiftUI offers four fixed blur
    /// strengths, so Frost fades the thinnest one in up to the default (60 %, the look as drawn) and then steps
    /// through the thicker ones. Nil at 0: the page shows sharp behind the tint.
    var frostMaterial: (material: Material, opacity: Double)? {
        let blur = frostRadius(CGFloat(JarvisDesignTokens.blurFrost))
        let thinnest = CGFloat(JarvisDesignTokens.blurFrost * JarvisDesignTokens.AppearanceDefault.frost)
        guard blur > 0 else { return nil }
        if blur <= thinnest + 0.001 { return (Material.ultraThinMaterial, Double(blur / thinnest)) }
        let rest = (blur - thinnest) / (CGFloat(JarvisDesignTokens.blurFrost) - thinnest)
        if rest <= 1.0 / 3 { return (Material.thinMaterial, 1) }
        if rest <= 2.0 / 3 { return (Material.regularMaterial, 1) }
        return (Material.thickMaterial, 1)
    }

    /// The Frost blur behind a surface whose text must never collide with the page behind it (the More wheel, #2455):
    /// at least the thin material, thicker when Frost asks for more.
    var legibleFrostMaterial: Material {
        guard frost > JarvisDesignTokens.AppearanceDefault.frost, let blur = frostMaterial else { return .thinMaterial }
        return blur.material
    }
}

/// The Frost blur behind a floating surface in `shape`, from `JarvisDesign.frostMaterial`.
struct JarvisFrostFill<S: Shape>: View {
    let shape: S
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        if let frost = design.frostMaterial {
            shape.fill(frost.material).opacity(frost.opacity)
        } else {
            shape.fill(Color.clear)
        }
    }
}

private struct JarvisDesignKey: EnvironmentKey {
    static let defaultValue = JarvisDesign.standard
}

extension EnvironmentValues {
    var jarvisDesign: JarvisDesign {
        get { self[JarvisDesignKey.self] }
        set { self[JarvisDesignKey.self] = newValue }
    }
}

/// The personal backdrop the page draws: the owner's choice from the shared Appearance and, for a picture, the picture
/// as it is on this phone. The app root sets it (`jarvisBackdropRoot()`); every other target draws the dotted page.
struct JarvisBackdropState: Equatable {
    var choice = JarvisBackdropChoice.dots
    var picture: JarvisBackdropPicture?
    /// The window's size, so every surface that draws the picture crops it the same way. Zero until measured.
    var window = CGSize.zero
    /// The page alone: the gate's stand-in for a picture it may not show.
    var isPlain = false

    /// A chosen colour or a picture that is on this phone is drawn, so in-page surfaces let it through.
    var isPersonal: Bool {
        switch choice {
        case .dots: false
        case .color: true
        case .image: picture != nil
        }
    }
}

/// A picture of the personal backdrop with the readability layer measured from it. Text on a picture is kept readable
/// by a layer of the page colour; the layer is only as strong as the part of the picture under it needs (see
/// `JarvisBackdropRules.veil`), so a dark photo in a dark mode is shown nearly as it is. The layer is a small mask
/// made off the main thread, once per display mode, and drawn stretched over the whole picture.
@MainActor @Observable final class JarvisBackdropPicture: Equatable {
    let image: UIImage
    /// The layer per display mode. Absent until the picture has been measured, and for a picture that cannot be.
    private(set) var masks: [JarvisThemeMode: UIImage] = [:]
    @ObservationIgnored private var preparing: [JarvisThemeMode: Task<Void, Never>] = [:]

    init(_ image: UIImage) {
        self.image = image
    }

    nonisolated static func == (lhs: JarvisBackdropPicture, rhs: JarvisBackdropPicture) -> Bool { lhs === rhs }

    /// Measures the picture and makes its layer for `mode`, once; every view that draws the picture waits for the same work.
    func prepare(mode: JarvisThemeMode) async {
        if masks[mode] != nil { return }
        if let running = preparing[mode] {
            await running.value
            return
        }
        let image = image
        let task = Task { @MainActor [weak self] in
            let mask = await Task.detached(priority: .userInitiated) { JarvisBackdropPicture.mask(of: image, mode: mode) }.value
            self?.masks[mode] = mask
            self?.preparing[mode] = nil
        }
        preparing[mode] = task
        await task.value
    }

    /// The picture reduced to the measuring size, flattened on a mid grey, measured, and the layer it needs as a mask:
    /// black with the layer's strength as alpha. Nil when the picture cannot be read.
    nonisolated private static func mask(of image: UIImage, mode: JarvisThemeMode) -> UIImage? {
        let source = image.size
        guard source.width >= 1, source.height >= 1,
              let size = JarvisBackdropRules.measureSize(width: Int(source.width * image.scale), height: Int(source.height * image.scale)),
              let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: size.width, height: size.height, bitsPerComponent: 8,
                                      bytesPerRow: size.width * 4, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let data = context.data else { return nil }
        let bounds = CGRect(x: 0, y: 0, width: size.width, height: size.height)
        context.interpolationQuality = .high
        context.setFillColor(gray: 128.0 / 255.0, alpha: 1)
        context.fill(bounds)
        // UIKit draws top down and honours the picture's orientation; the context's rows then run top down too.
        context.translateBy(x: 0, y: CGFloat(size.height))
        context.scaleBy(x: 1, y: -1)
        UIGraphicsPushContext(context)
        image.draw(in: bounds)
        UIGraphicsPopContext()
        let pixels = Array(UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt8.self), count: size.width * size.height * 4))
        guard let grid = JarvisBackdropRules.toneGrid(rgba: pixels, width: size.width, height: size.height) else { return nil }
        let veil = JarvisBackdropRules.veil(of: grid, mode: mode)
        var layer = [UInt8](repeating: 0, count: veil.alpha.count * 4)
        for (cell, alpha) in veil.alpha.enumerated() { layer[cell * 4 + 3] = alpha }
        guard let provider = CGDataProvider(data: Data(layer) as CFData),
              let cgImage = CGImage(width: veil.columns, height: veil.rows, bitsPerComponent: 8, bitsPerPixel: 32,
                                    bytesPerRow: veil.columns * 4, space: space,
                                    bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                                    provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        else { return nil }
        return UIImage(cgImage: cgImage)
    }
}

/// A backdrop picture cropped to fill its box, under the page colour only where it needs to be. Until the picture is
/// measured, or when it cannot be, the whole picture is under the layer that suits any picture, so text never sits on
/// an unprotected photo.
struct JarvisBackdropPictureView: View {
    let picture: JarvisBackdropPicture
    let mode: JarvisThemeMode
    /// The layer that suits any picture (`JarvisBackdropRules.scrimOpacity`), shown until the picture is measured.
    let scrim: Double

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let mask = picture.masks[mode]
        Color.clear
            .overlay {
                ZStack {
                    Image(uiImage: picture.image).resizable()
                    if let mask {
                        // The mask is stretched over the picture's own box, so each of its cells stays over the part measured.
                        Rectangle().fill(design.palette.page)
                            .mask { Image(uiImage: mask).resizable().interpolation(.high) }
                    } else {
                        design.palette.page.opacity(scrim)
                    }
                }
                .aspectRatio(picture.image.size, contentMode: .fill)
            }
            .clipped()
            .jarvisMotion(.fast, value: mask != nil)
            .task(id: mode) { await picture.prepare(mode: mode) }
    }
}

private struct JarvisBackdropKey: EnvironmentKey {
    static let defaultValue = JarvisBackdropState()
}

extension EnvironmentValues {
    var jarvisBackdrop: JarvisBackdropState {
        get { self[JarvisBackdropKey.self] }
        set { self[JarvisBackdropKey.self] = newValue }
    }

    /// Whether surfaces show the personal backdrop: never over the dotted page, with Reduce Transparency or with
    /// Increase Contrast.
    var jarvisShowsBackdrop: Bool {
        jarvisBackdrop.isPersonal && !accessibilityReduceTransparency && colorSchemeContrast != .increased
    }

    /// How solid an in-page surface is: solid when the backdrop does not show, else
    /// `JarvisBackdropRules.surfaceOpacity` as Glass asks.
    var jarvisSurfaceOpacity: Double {
        jarvisShowsBackdrop ? JarvisBackdropRules.surfaceOpacity(glass: jarvisDesign.glass) : 1
    }
}

/// The fill of an in-page surface (panel, card, row, field, sheet fill): its colour, letting the personal backdrop
/// through. `isSolid` keeps it opaque where one component serves both in-page and floating places.
struct JarvisSurfaceStyle: ShapeStyle {
    let color: Color
    var isSolid = false

    func resolve(in environment: EnvironmentValues) -> some ShapeStyle {
        color.opacity(isSolid ? 1 : environment.jarvisSurfaceOpacity)
    }
}

extension JarvisPalette {
    /// The old cyan second accent (#52DCFA) is not part of the design: a stored built-in theme keeps its canonical
    /// pair (Orange is #FFB45C with blue #5F9FF9). A custom pair is the user's choice and stays as it is.
    @MainActor func normalizeToDesign() {
        guard theme == nil else { return }
        let theme = JarvisThemeSelection(storedPrimary: primaryHex, storedSecondary: secondaryHex)
        guard theme.id != .custom else { return }
        set(primaryHex: theme.primaryHex, secondaryHex: theme.secondaryHex, theme: theme.id)
    }
}

private struct JarvisDesignRoot: ViewModifier {
    /// Simulator screenshots pick a theme with `--design-theme=orange|red|teal|blue|custom` without writing the
    /// owner's setting (Custom uses a fixed sample pair).
    private static var launchTheme: JarvisThemeSelection? {
        #if DEBUG && targetEnvironment(simulator)
        guard let value = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--design-theme=") })?
            .split(separator: "=", maxSplits: 1).last.map(String.init),
            let id = JarvisThemeID(rawValue: value) else { return nil }
        return id == .custom
            ? JarvisThemeSelection(customPrimary: "#E0B341", secondary: "#4C8DF6")
            : JarvisThemeSelection(id: id)
        #else
        return nil
        #endif
    }

    /// Simulator pictures pick appearance settings with `--appearance-material=` without writing the owner's settings
    /// (#2455): `lowest` every setting at 0, `highest` every setting at its top, `thinnest` the most see-through mix
    /// (Glass at its top with Frost, Gradient and Glow at 0), and `device-profile-a` a saved mix seen on a phone
    /// (Glass 100, Frost 10, Gradient 7, Glow full, a custom card glow).
    private static var launchMaterial: JarvisMaterialSettings? {
        #if DEBUG && targetEnvironment(simulator)
        guard let value = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--appearance-material=") })?
            .split(separator: "=", maxSplits: 1).last.map(String.init) else { return nil }
        switch value {
        case "lowest": return JarvisMaterialSettings(["gradient": 0, "frost": 0, "glass": 0], glowStrength: 0)
        case "highest": return JarvisMaterialSettings(["gradient": 100, "frost": 100, "glass": 100], glowStrength: 1)
        case "thinnest": return JarvisMaterialSettings(["gradient": 0, "frost": 0, "glass": 100], glowStrength: 0)
        case "device-profile-a":
            return JarvisMaterialSettings(["gradient": 7, "frost": 10, "glass": 100], glow: .custom, glowStrength: 1)
        default: return nil
        }
        #else
        return nil
        #endif
    }

    func body(content: Content) -> some View {
        let palette = Self.launchTheme.map(JarvisDesignPalette.init) ?? JarvisDesignPalette.current
        let material = Self.launchMaterial ?? JarvisMaterialPreferences.shared.current
        let design = JarvisDesign(palette: palette, material: material)
        content
            .environment(\.jarvisDesign, design)
            .tint(palette.accent)
            .font(JarvisFont.font(.body))
            .task { JarvisPalette.shared.normalizeToDesign() }
    }
}

extension View {
    /// The root of every window: the theme, the appearance, the accent tint and Geist as the default type.
    func jarvisDesignRoot() -> some View {
        modifier(JarvisDesignRoot())
    }
}

// MARK: - Type

/// Geist and Geist Mono (SIL Open Font License, bundled in `Jarvis/Fonts`), on the design's type scale. Numbers use
/// tabular figures so they line up and do not jump while they update.
enum JarvisFont {
    typealias Role = JarvisDesignTokens.TypeRole

    static func name(_ weight: JarvisFontWeight, mono: Bool = false) -> String {
        weight.fontFaceName(mono: mono)
    }

    /// A role of the scale. `weight` and `mono` change the face only, never the size, so emphasis inside a role
    /// (a bold row title, a monospaced code line) stays on the scale. System text styles (`.caption`, `.footnote`,
    /// `.headline`) are not used on iPhone: they sit outside the scale and under the 12 pt floor (#2436).
    static func font(_ role: Role, weight: JarvisFontWeight? = nil, mono: Bool? = nil) -> Font {
        let style = JarvisDesignTokens.typeStyle(role)
        let font = Font.custom(name(weight ?? style.weight, mono: mono ?? style.isMono), size: CGFloat(style.size),
                               relativeTo: textStyle(role))
        return style.isNumeral ? font.monospacedDigit() : font
    }

    /// A size the scale does not name (the More wheel's 30 pt titles, an icon-sized glyph). The size is moved onto
    /// the iPhone scale (`JarvisDesignTokens.readableSize`): small sizes read one step larger and never under 12 pt,
    /// so a number written in a screen follows the same scale as the named roles.
    static func font(size: CGFloat, weight: JarvisFontWeight = .regular, mono: Bool = false,
                     relativeTo style: Font.TextStyle = .body) -> Font {
        Font.custom(name(weight, mono: mono), size: readable(size), relativeTo: style)
    }

    /// A decorative mark that is not text (the ▲ of a delta, a dot): drawn at the size given.
    static func glyph(size: CGFloat, weight: JarvisFontWeight = .regular) -> Font {
        Font.custom(name(weight), size: size, relativeTo: .body)
    }

    /// The size `font(size:)` draws at, for code that measures text with UIKit.
    static func readable(_ size: CGFloat) -> CGFloat {
        CGFloat(JarvisDesignTokens.readableSize(Double(size)))
    }

    /// The text style a role scales with under Dynamic Type (for `@ScaledMetric` in code that measures a role).
    static func textStyle(_ role: Role) -> Font.TextStyle {
        switch role {
        case .numXL, .watchNum: .largeTitle
        case .numLG: .title
        case .numMD, .title: .title3
        case .heading, .section, .watchTitle: .headline
        case .subheading, .numSM: .subheadline
        // Calendar event text and the grid's labels grow on one curve, never apart (#2455): `caption2` grows in
        // larger steps above the default text size, which drew titles a third larger than their time.
        case .body, .event, .gridLabel, .watchBody: .body
        case .bodySmall: .callout
        case .caption, .tag, .watchCaption, .code: .caption
        case .micro, .watchSmall: .caption2
        }
    }
}

extension View {
    /// Text on the design's type scale: Geist at the role's size and weight, its tracking, tabular figures for numbers.
    func jarvisType(_ role: JarvisDesignTokens.TypeRole) -> some View {
        let style = JarvisDesignTokens.typeStyle(role)
        return font(JarvisFont.font(role)).tracking(CGFloat(style.size * style.tracking))
    }
}

// MARK: - Motion

/// The design's one curve (cubic-bezier .2, .8, .2, 1) at fast 120 ms, base 200 ms and slow 420 ms, multiplied by
/// Appearance > Motion. Reduce Motion always wins: the change happens without animation.
enum JarvisDesignMotion {
    enum Speed {
        case fast, base, slow

        var seconds: Double {
            switch self {
            case .fast: JarvisDesignTokens.Motion.fast
            case .base: JarvisDesignTokens.Motion.base
            case .slow: JarvisDesignTokens.Motion.slow
            }
        }
    }

    static func animation(_ speed: Speed, scale: Double, reduceMotion: Bool) -> Animation? {
        guard let duration = JarvisDesignTokens.Motion.duration(speed.seconds, scale: scale, reduceMotion: reduceMotion)
        else { return nil }
        let curve = JarvisDesignTokens.Motion.curve
        return .timingCurve(curve.0, curve.1, curve.2, curve.3, duration: duration)
    }
}

private struct JarvisDesignAnimation<Value: Equatable>: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    let speed: JarvisDesignMotion.Speed
    let value: Value

    func body(content: Content) -> some View {
        content.animation(JarvisDesignMotion.animation(speed, scale: theme.motion.scale, reduceMotion: reduceMotion),
                          value: value)
    }
}

extension View {
    /// Animates changes of `value` on the design's curve at `speed`, honouring Motion and Reduce Motion.
    func jarvisMotion<Value: Equatable>(_ speed: JarvisDesignMotion.Speed, value: Value) -> some View {
        modifier(JarvisDesignAnimation(speed: speed, value: value))
    }
}

// MARK: - Retired chrome

/// The drawer button is retired: the bottom navigation and the More wheel replace the sidebar. Kept so existing
/// pages compile; it draws nothing.
struct JarvisSidebarMenuButton: View {
    let language: JarvisAppLanguage

    var body: some View {
        EmptyView()
    }
}

private enum JarvisFormMetrics {
    /// Tighter rows in forms and sheets, which open at half height.
    static let rowMinimumHeight: CGFloat = 40
}

/// Row button without chrome: the row dims while pressed.
struct JarvisPressableRowButtonStyle: ButtonStyle {
    private static let pressedOpacity = 0.58

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? Self.pressedOpacity : 1)
            .contentShape(Rectangle())
    }
}

/// Set by the gate while it covers the app (the opening, Face ID, the privacy cover): every background under it
/// holds still instead of drawing frames nobody can see.
private struct JarvisBackgroundPausedKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var jarvisBackgroundPaused: Bool {
        get { self[JarvisBackgroundPausedKey.self] }
        set { self[JarvisBackgroundPausedKey.self] = newValue }
    }
}

/// Where the orb is on a screen that shows one.
enum JarvisNeuralOrbPlacement: Equatable {
    case hidden
    case local(center: CGPoint, radius: CGFloat)
    case screen(CGRect)
}

// MARK: - The page

/// The faint dot grid of Background motion: ink at 11 % every 24 pt, drifting 24 pt diagonally over 60 s (divided by
/// Appearance > Motion). It holds still under Reduce Motion, Motion Calm or Reduced and while the app is covered, and
/// is absent when Background motion is off or Background is Studio (the even page).
struct JarvisDotGrid: View {
    var isMoving = true

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisBackgroundPaused) private var isCovered
    @AppStorage(JarvisNeuralEffects.motionEnabledKey) private var motionEnabled = true

    private static let step: CGFloat = 24
    private static let dotRadius: CGFloat = 1.05
    private static let opacity = 0.11
    private static let period: TimeInterval = 60

    var body: some View {
        if motionEnabled, design.background == .livingAurora {
            if isMoving, !reduceMotion, !isCovered, JarvisDesignTokens.Motion.allowsAmbient(scale: theme.motion.scale) {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { context in
                    grid(offset: offset(at: context.date))
                }
            } else {
                grid(offset: 0)
            }
        }
    }

    private func offset(at date: Date) -> CGFloat {
        let period = Self.period / min(2, max(0.05, theme.motion.scale))
        let phase = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period) / period
        return CGFloat(phase) * Self.step
    }

    private func grid(offset: CGFloat) -> some View {
        Canvas { context, size in
            var dots = Path()
            let step = Self.step
            var y = offset - step
            while y < size.height + step {
                var x = offset - step
                while x < size.width + step {
                    dots.addEllipse(in: CGRect(x: x - Self.dotRadius, y: y - Self.dotRadius,
                                               width: Self.dotRadius * 2, height: Self.dotRadius * 2))
                    x += step
                }
                y += step
            }
            context.fill(dots, with: .color(design.palette.ink.opacity(Self.opacity)))
        }
    }
}

/// The app's one background: the flat page colour with the dot grid of Background motion, or the personal backdrop the
/// owner chose in Appearance (one colour, or a private picture under a layer of the page colour so text stays
/// readable), shared with the Windows app. The names are the old neural background's, so every screen keeps
/// compiling; `activity`, `orb` and `intensity` no longer draw anything.
struct JarvisNeuralBackground: View {
    var activity: JarvisOrbActivity = .calm
    var effects: JarvisNeuralEffects = .calm
    var orb: JarvisNeuralOrbPlacement = .hidden
    var isPaused = false
    var intensity = 1.0

    var body: some View {
        JarvisBackdropLayer(isMoving: effects != .still && !isPaused)
            .ignoresSafeArea()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// The page and the personal backdrop in whatever box it is given. A picture is laid out at the window's size and held
/// to the box's bottom, so the page, a sheet and the bottom fade all show the same crop of it. A box that does not
/// reach the window's bottom passes its own `windowOrigin` in global coordinates to show that same crop.
struct JarvisBackdropLayer: View {
    var isMoving = false
    var windowOrigin: CGPoint?

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisBackdrop) private var backdrop
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let mode: JarvisThemeMode = colorScheme == .dark ? .dark : .light
        ZStack {
            design.palette.page
            if !backdrop.isPlain { chosen(mode) }
        }
    }

    @ViewBuilder private func chosen(_ mode: JarvisThemeMode) -> some View {
        switch backdrop.choice.look(mode: mode) {
        case .dots:
            JarvisDotGrid(isMoving: isMoving)
        case .color(let hex):
            if let color = JarvisRGBA(hex: hex)?.color { color } else { JarvisDotGrid(isMoving: false) }
        case .image(_, let scrim):
            if let picture = backdrop.picture {
                let window = backdrop.window
                Color.clear
                    .overlay(alignment: windowOrigin == nil ? .bottom : .topLeading) {
                        JarvisBackdropPictureView(picture: picture, mode: mode, scrim: scrim)
                            .frame(width: window.width > 0 ? window.width : nil,
                                   height: window.height > 0 ? window.height : nil)
                            .offset(x: -(windowOrigin?.x ?? 0), y: -(windowOrigin?.y ?? 0))
                    }
                    .clipped()
            } else {
                // The picture is not on this phone yet or cannot be read: the dotted page, the saved choice stays.
                JarvisDotGrid(isMoving: isMoving)
            }
        }
    }
}

private struct JarvisFloatsOverPictureKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// Set on controls that lie over live video: their floating ground stays the plain colour, because a crop of the
    /// personal backdrop there would cut a hole in the picture.
    var jarvisFloatsOverPicture: Bool {
        get { self[JarvisFloatsOverPictureKey.self] }
        set { self[JarvisFloatsOverPictureKey.self] = newValue }
    }
}

/// The ground of a panel floating above the page (a bar, the dock, a toast): `color` (else `surfaceRaised`), or over
/// a personal backdrop the same crop as the page behind the panel, tinted like a card (`color`, else `surface`). The
/// lighter `surfaceRaised` there would wash the backdrop out: over black it looks like an unchanged dotted-page card.
/// It is opaque either way, so the caller's opacity alone decides how much of the scrolling content shows through.
struct JarvisFloatingFill<S: Shape>: View {
    let shape: S
    var color: Color?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisShowsBackdrop) private var showsBackdrop
    @Environment(\.jarvisFloatsOverPicture) private var floatsOverPicture
    @Environment(\.jarvisSurfaceOpacity) private var surfaceOpacity

    var body: some View {
        if showsBackdrop, !floatsOverPicture {
            ZStack {
                GeometryReader { proxy in
                    JarvisBackdropLayer(windowOrigin: proxy.frame(in: .global).origin)
                }
                .clipShape(shape)
                .allowsHitTesting(false)
                shape.fill((color ?? design.palette.surface).opacity(surfaceOpacity))
            }
            .compositingGroup()
            .accessibilityHidden(true)
        } else {
            shape.fill(color ?? design.palette.surfaceRaised)
        }
    }
}

private struct JarvisFloatingBackdrop<S: Shape>: ViewModifier {
    let shape: S
    let isEnabled: Bool
    @Environment(\.jarvisShowsBackdrop) private var showsBackdrop

    func body(content: Content) -> some View {
        content.background {
            if isEnabled, showsBackdrop { JarvisFloatingFill(shape: shape) }
        }
    }
}

extension View {
    /// Puts the floating ground behind a floating control that draws only a translucent field of its own, and only
    /// over a personal backdrop.
    func jarvisFloatingBackdrop<S: Shape>(_ shape: S, isEnabled: Bool = true) -> some View {
        modifier(JarvisFloatingBackdrop(shape: shape, isEnabled: isEnabled))
    }

    /// The ground of an app-drawn popover menu: the floating ground, so it follows the backdrop like the bar it
    /// opens from. Apply to the popover's root.
    func jarvisMenuSurface() -> some View {
        presentationBackground { JarvisFloatingFill(shape: Rectangle()) }
    }
}

/// The page with the orb placed on it, for the screens that show the orb (Voice, Chat): the same flat page, the orb
/// at the top third. Reduce Motion, the Background motion switch and Low Power Mode are honoured for the orb.
struct JarvisNeuralStage: View {
    var activity: JarvisOrbActivity
    var effects: JarvisNeuralEffects = .full
    var intensity = 0.7
    var orbOpacity: (dark: Double, light: Double) = (0.42, 0.62)

    @Environment(\.jarvisBackgroundPaused) private var isCovered
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(JarvisNeuralEffects.motionEnabledKey) private var motionEnabled = true

    static func orbFrame(in size: CGSize) -> CGRect {
        let diameter = min(size.width * 0.54, 240)
        return CGRect(x: (size.width - diameter) / 2, y: size.height * 0.3 - diameter / 2,
                      width: diameter, height: diameter)
    }

    var body: some View {
        GeometryReader { proxy in
            let frame = Self.orbFrame(in: proxy.size)
            ZStack {
                JarvisNeuralBackground(effects: effects)
                JarvisOrb(
                    activity: activity, size: frame.width, isStatic: !motionEnabled, isPaused: isCovered,
                    adaptsToLowPower: true
                )
                    .opacity(colorScheme == .dark ? orbOpacity.dark : orbOpacity.light)
                    .position(x: frame.midX, y: frame.midY)
            }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The still page, for layers nobody watches move: under a page, behind a sheet, while a camera preview covers it.
struct JarvisScreenBackground: View {
    var body: some View {
        JarvisNeuralBackground(effects: .still)
    }
}

/// A sheet's surface: the page or the personal backdrop, a floating layer like the bar and the dock. Glass above its
/// default lets the screen behind show through, blurred as Frost asks; at the defaults it is solid as drawn.
private struct JarvisSheetBackground: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisBackdrop) private var backdrop
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        ZStack {
            JarvisFrostFill(shape: Rectangle())
            if backdrop.isPersonal {
                JarvisBackdropLayer()
                    .compositingGroup()
                    .opacity(reduceTransparency ? 1 : design.floatingOpacity(1))
            } else {
                design.floating(design.palette.page, opacity: 1)
                JarvisDotGrid(isMoving: false)
            }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// A plain surface (the old glass surface's name).
struct JarvisGlassSurface: View {
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Rectangle().fill(JarvisSurfaceStyle(color: design.palette.surface))
    }
}

/// The background of a row in a native List or Form: the surface colour.
struct JarvisGlassRowBackground: View {
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Rectangle().fill(JarvisSurfaceStyle(color: design.palette.surface))
    }
}

struct JarvisForm<Content: View>: View {
    private let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        Form {
            content.listRowBackground(JarvisGlassRowBackground())
        }
        .environment(\.defaultMinListRowHeight, JarvisFormMetrics.rowMinimumHeight)
        .jarvisAmbientBackground()
    }
}

struct JarvisList<Head: View, Content: View>: View {
    private let customRowBackgrounds: Bool
    private let scrollBackground: Visibility
    private let head: Head
    private let content: Content

    /// `head` is the page's headline: the first row, with no surface behind it.
    init(
        customRowBackgrounds: Bool = false,
        scrollBackground: Visibility = .hidden,
        @ViewBuilder head: () -> Head,
        @ViewBuilder content: () -> Content
    ) {
        self.customRowBackgrounds = customRowBackgrounds
        self.scrollBackground = scrollBackground
        self.head = head()
        self.content = content()
    }

    var body: some View {
        List {
            head
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets())
            if customRowBackgrounds {
                content
            } else {
                content.listRowBackground(JarvisGlassRowBackground())
            }
        }
        .scrollContentBackground(scrollBackground)
    }
}

extension JarvisList where Head == EmptyView {
    init(
        customRowBackgrounds: Bool = false,
        scrollBackground: Visibility = .hidden,
        @ViewBuilder content: () -> Content
    ) {
        self.init(
            customRowBackgrounds: customRowBackgrounds,
            scrollBackground: scrollBackground,
            head: { EmptyView() },
            content: content
        )
    }
}

/// Shared native sheet presentation chrome: the page colour. Apply explicit sizing only for sheets that supply detents.
private struct JarvisSheetChrome: ViewModifier {
    let detents: Set<PresentationDetent>?
    let dragIndicator: Visibility?
    var selection: Binding<PresentationDetent>?

    func body(content: Content) -> some View {
        sized(content)
            .presentationBackground { JarvisSheetBackground() }
    }

    @ViewBuilder private func sized(_ content: Content) -> some View {
        if let detents, let selection {
            content
                .presentationDetents(detents, selection: selection)
                .presentationDragIndicator(dragIndicator ?? .automatic)
        } else if let detents, let dragIndicator {
            content
                .presentationDetents(detents)
                .presentationDragIndicator(dragIndicator)
        } else if let detents {
            content.presentationDetents(detents)
        } else {
            content
        }
    }
}

extension View {
    /// Apply the app-owned sheet surface with the system's default presentation sizing.
    func jarvisSheetChrome() -> some View {
        modifier(JarvisSheetChrome(detents: nil, dragIndicator: nil))
    }

    /// Apply the app-owned sheet surface and native sizing controls at the sheet root.
    func jarvisSheetChrome(detents: Set<PresentationDetent>, dragIndicator: Visibility? = nil) -> some View {
        modifier(JarvisSheetChrome(detents: detents, dragIndicator: dragIndicator))
    }

    /// The same, for a sheet that lays itself out by its current height.
    func jarvisSheetChrome(
        detents: Set<PresentationDetent>,
        selection: Binding<PresentationDetent>,
        dragIndicator: Visibility? = nil
    ) -> some View {
        modifier(JarvisSheetChrome(detents: detents, dragIndicator: dragIndicator, selection: selection))
    }
}

extension View {
    /// A page's background: the flat page with the dot grid. The page chrome owns this; no screen draws its own.
    func jarvisPageBackground(activity: JarvisOrbActivity = .calm) -> some View {
        jarvisAmbientBackground()
    }

    /// The background of a sheet or form: the flat page, or the screen's `stage` (chat's live orb).
    func jarvisAmbientBackground(
        transparentNavigationBar: Bool = true,
        stage: JarvisNeuralStage? = nil
    ) -> some View {
        frame(maxWidth: .infinity, maxHeight: .infinity)
            .scrollContentBackground(.hidden)
            .background {
                if let stage {
                    stage
                } else {
                    JarvisNeuralBackground(effects: .calm)
                }
            }
            .toolbarBackground(transparentNavigationBar ? .hidden : .automatic, for: .navigationBar)
            .toolbarBackgroundVisibility(.hidden, for: .bottomBar)
            .jarvisSheetChrome()
    }
}
