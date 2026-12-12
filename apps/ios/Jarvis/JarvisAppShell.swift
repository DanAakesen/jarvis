import Combine
import JarvisCore
import SwiftUI
import UIKit

// The iPhone shell of the approved design (ScreenPhoneApp, ScreenPhoneSearch): three icons at the bottom (Home,
// Chat, More) with up to two pinned pages, the More wheel, the floating bar pages put their tabs and actions in,
// and the search bar. Nothing to press sits at the top, except Search in the Home header.

enum JarvisSidebarMetrics {
    /// The smallest drag that counts as a swipe (Voice's window band still uses it).
    static let sidebarGestureMinimumDistance: CGFloat = 8
}

enum JarvisShellMetrics {
    /// The navigation row: 44 pt icons, 26 pt apart, with 8 pt above them.
    static let navHeight: CGFloat = 52
    static let navSpacing: CGFloat = 26
    static let navIcon: CGFloat = 22
    static let touch: CGFloat = 44
    /// How far above the navigation row, or above the topmost floating bar, the bottom backdrop's fade starts.
    static let navFade: CGFloat = 44
    /// The side padding the floating bar's tabs close up to, in two steps, before they scroll (#2455).
    static let tabPaddings = (closer: CGFloat(8), closest: CGFloat(4))
    /// The bottom backdrop (#2455, `JarvisBottomBackdrop`): the page colour, fully clear at the top of the fade, at
    /// `backdropControls` behind the bars and the navigation's icons and at `backdropBottom` at the bottom edge of the
    /// screen; under a page's floating bars it is at `backdropBottom` from the navigation row down. Opacity of one colour only. Glass may let more of the page through, never under the floors, so text and
    /// icons floating there stay readable over any content.
    static let backdropControls = 0.88
    static let backdropControlsFloor = 0.8
    static let backdropBottom = 0.97
    static let backdropBottomFloor = 0.95
    static let maximumPins = 2
    /// The More wheel (#2455): about `wheelVisibleRows` titles, with the selection line in their middle at the vertical
    /// centre of the screen, over the page dimmed by `wheelBacking` (never under its floor) and blurred by
    /// at least the thin material.
    static let wheelVisibleRows: CGFloat = 7
    /// The wheel titles' inset from the screen's sides.
    static let wheelInset: CGFloat = 28
    static let wheelTopClearance: CGFloat = 24
    static let wheelRow: CGFloat = 52
    /// The quiet dot before the current page's title in the wheel, and how far its leading edge sits before the title.
    static let wheelCurrentDot: CGFloat = 6
    static let wheelCurrentDotGap: CGFloat = 14
    static let wheelTitle: CGFloat = 30
    static let wheelBacking = 0.88
    static let wheelBackingFloor = 0.84
    static let liftDelay = 0.38
    static let unpinDelay = 0.42
    static let floatingBarHeight: CGFloat = 46
}

/// How the More wheel marks its selected title, from the row's distance to the selection line in rows (0 on the
/// line, 1 one row away). One smooth curve drives size, fade and the accent light, so the change follows the finger
/// with no step: the selected title is largest, its direct neighbours in between, the rest smallest.
enum JarvisWheelEmphasis {
    /// The size of a title two or more rows away, as a share of the selected title.
    static let smallestScale: CGFloat = 0.55
    /// The opacity of a title two or more rows away.
    static let faintestOpacity: Double = 0.45
    /// The accent light (#2455): a halo of the accent behind and around the title in two layers, a brighter core
    /// close to the title and a wide soft glow around it. The opacity is the core's at full strength in the dark and
    /// light themes; the glow takes `lightGlowShare` of it. Spread is how far each layer reaches past the title
    /// (sideways, then up and down) and radius how soft it is.
    static let lightOpacityDark: Double = 0.82
    static let lightOpacityLight: Double = 0.56
    static let lightGlowShare: Double = 0.55
    static let lightCoreSpread = CGSize(width: 12, height: 2)
    static let lightCoreRadius: CGFloat = 10
    static let lightGlowSpread = CGSize(width: 34, height: 16)
    static let lightGlowRadius: CGFloat = 24
    /// The least share of the light that shows at Glow 0. Glow tunes the light between this and full strength.
    static let lightFloor: Double = 0.6
    /// How strongly the selected title takes the accent.
    static let tint: Double = 0.36
    /// How many titles either side of the selected one draw the accent light. Two rows away the light is already
    /// under 2 %, so titles further out skip its blurred layers (#2436).
    static let lightReach = 2

    /// Whether `item` is close enough to the selected title in `order` to draw the accent light.
    static func isWithinLightReach<Item: Equatable>(_ item: Item, of selected: Item?, in order: [Item]) -> Bool {
        guard let selected, let index = order.firstIndex(of: item),
              let selectedIndex = order.firstIndex(of: selected) else { return false }
        return abs(index - selectedIndex) <= lightReach
    }

    /// 1 on the selection line, about 0.38 one row away and nearly 0 two rows away (a bell curve).
    nonisolated static func closeness(rows: CGFloat) -> CGFloat {
        exp(-0.973 * rows * rows)
    }

    /// The title's scale: 1 selected, about 0.72 for a neighbour, `smallestScale` further away.
    nonisolated static func scale(rows: CGFloat) -> CGFloat {
        smallestScale + (1 - smallestScale) * closeness(rows: rows)
    }

    nonisolated static func opacity(rows: CGFloat) -> Double {
        faintestOpacity + (1 - faintestOpacity) * Double(closeness(rows: rows))
    }

    /// How many rows a view's centre is from the selection line. Both are on screen (global) coordinates: the wheel
    /// records where its top is once, and `selection` is that top plus the line. The scroll view's own coordinate
    /// space did not resolve inside the wheel's rows, which left every title at the far size.
    nonisolated static func rows(_ proxy: GeometryProxy, selection: CGFloat, row: CGFloat) -> CGFloat {
        abs(proxy.frame(in: .global).midY - selection) / max(1, row)
    }
}

// MARK: - Shell state

/// Where Search is entered on the page in view: the floating bar (pages reached from More), the header (Home and
/// Chat, which have no bar), or nowhere (sheets, pushed pages, the gallery).
enum JarvisSearchPlacement: Sendable {
    case none, header, bar
}

private struct JarvisSearchPlacementKey: EnvironmentKey {
    static let defaultValue = JarvisSearchPlacement.none
}

/// State the shell shares with the pages it hosts: search and the More wheel's lift-to-pin.
@MainActor @Observable final class JarvisShellModel {
    var isSearchPresented = false
    var query = ""
    /// The page being lifted out of the More wheel to pin it, with where the finger is and how far it has travelled
    /// toward the navigation (0 in the wheel, 1 at the bar).
    var lifted: JarvisDestination?
    var liftLocation: CGPoint = .zero
    var liftProgress: CGFloat = 0
    var isOverNavigation = false
    /// Where each page footer that floats controls at the bottom is on screen (`JarvisFloatingFooter`). The topmost
    /// one on screen draws the page's one bottom backdrop; the navigation then only continues it to the screen's edge.
    private var floatingFrames: [UUID: CGRect] = [:]
    /// The screen's width, from the navigation, which spans it.
    private var screenWidth: CGFloat = 0

    func setFloatingFrame(_ frame: CGRect?, for id: UUID) {
        guard floatingFrames[id] != frame else { return }
        floatingFrames[id] = frame
    }

    func setScreenWidth(_ width: CGFloat) {
        guard screenWidth != width else { return }
        screenWidth = width
    }

    /// The tops of the footers on screen. A footer still alive but off screen (a page pushed or paged aside) does not
    /// count, so it can never take the fade from the page in view.
    private var visibleFloatingTops: [CGFloat] {
        floatingFrames.values.filter { frame in
            screenWidth <= 0 || (frame.maxX > 1 && frame.minX < screenWidth - 1)
        }.map(\.minY)
    }

    /// Whether the page in view floats controls at the bottom.
    var hasFloatingFooter: Bool { !visibleFloatingTops.isEmpty }

    /// True when `top` is the highest floating footer on screen, so its backdrop is the one drawn.
    func isTopmostFloating(_ top: CGFloat) -> Bool {
        top <= (visibleFloatingTops.min() ?? top) + 0.5
    }

    func presentSearch() {
        query = ""
        isSearchPresented = true
    }

    func dismissSearch() {
        isSearchPresented = false
        query = ""
    }
}

private struct JarvisShellModelKey: EnvironmentKey {
    static let defaultValue: JarvisShellModel? = nil
}

private struct JarvisDockClearanceKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

/// Keeps a page's content and bottom docks above the navigation while its scroll views reach under it (#2436).
private struct JarvisDockClearance: ViewModifier {
    @Environment(\.jarvisDockClearance) private var clearance

    func body(content: Content) -> some View {
        content.safeAreaPadding(.bottom, clearance)
    }
}

extension View {
    /// The navigation's height as bottom safe area. The shell applies it to every root page; a page pushed inside
    /// the shell's navigation stack applies it to its destination, because the stack does not pass it on.
    func jarvisDockClearance() -> some View {
        modifier(JarvisDockClearance())
    }
}

extension EnvironmentValues {
    /// The height the bottom navigation takes over the page, set by the shell; 0 while it is hidden.
    var jarvisDockClearance: CGFloat {
        get { self[JarvisDockClearanceKey.self] }
        set { self[JarvisDockClearanceKey.self] = newValue }
    }

    var jarvisSearchPlacement: JarvisSearchPlacement {
        get { self[JarvisSearchPlacementKey.self] }
        set { self[JarvisSearchPlacementKey.self] = newValue }
    }

    var jarvisShell: JarvisShellModel? {
        get { self[JarvisShellModelKey.self] }
        set { self[JarvisShellModelKey.self] = newValue }
    }
}

/// Follows the keyboard, so the navigation and its inset step aside while one is up.
@MainActor final class JarvisKeyboardObserver: ObservableObject {
    @Published private(set) var isVisible = false
    private var observers: [AnyCancellable] = []

    init() {
        let center = NotificationCenter.default
        observers.append(center.publisher(for: UIResponder.keyboardWillShowNotification)
            .sink { [weak self] _ in self?.isVisible = true })
        observers.append(center.publisher(for: UIResponder.keyboardWillHideNotification)
            .sink { [weak self] _ in self?.isVisible = false })
    }
}

// MARK: - Pages in the wheel

/// The pages in More, in the design's order: the daily pages in the middle where the wheel opens (its middle title),
/// Status, Usage and Banking at the ends, and Settings last as an ordinary title (#2436: it was a gear).
enum JarvisMorePages {
    static let order: [JarvisDestination] = [
        .status, .proactive, .calendar, .notes, .health, .softwareFactory, .usage, .banking, .settings,
    ]
    /// Where the wheel opens: the middle title of `order` (`JarvisWheelStart`), whatever page is current.
    static var opensOn: JarvisDestination {
        JarvisWheelStart.middle(of: order) { $0.isNavigable } ?? .settings
    }

    static func title(_ destination: JarvisDestination, language: JarvisAppLanguage) -> String {
        destination.localizedTitle(language: language)
    }

    /// The page's icon in the navigation when it is pinned, and on the lifted tile.
    static func icon(_ destination: JarvisDestination) -> String {
        switch destination {
        case .today: "house"
        case .chat: "bubble.left"
        case .status: "waveform.path.ecg"
        case .proactive: "bell"
        case .calendar: "calendar"
        case .notes: "note.text"
        case .health: "heart"
        case .softwareFactory: "server.rack"
        case .usage: "chart.bar"
        case .banking: "creditcard"
        case .settings: "gearshape"
        case .voice: "waveform"
        case .workspaces: "square.stack.3d.up"
        }
    }

    /// The short note beside a title. Only facts the app has without a request are shown; Banking is not built yet.
    static func note(_ destination: JarvisDestination) -> (text: String, isAccent: Bool)? {
        destination.isNavigable ? nil : ("Later", false)
    }
}

/// Up to two pinned pages, kept on the device. A third replaces the oldest.
struct JarvisNavigationPins {
    static let storageKey = "jarvis.navigation.pins.v1"

    static func decode(_ raw: String) -> [JarvisDestination] {
        raw.split(separator: ",").compactMap { JarvisDestination(rawValue: String($0)) }
            .filter { JarvisMorePages.order.contains($0) && $0.isNavigable }
            .prefix(JarvisShellMetrics.maximumPins).map { $0 }
    }

    static func adding(_ destination: JarvisDestination, to raw: String) -> String {
        var pins = decode(raw).filter { $0 != destination }
        pins.append(destination)
        if pins.count > JarvisShellMetrics.maximumPins { pins.removeFirst(pins.count - JarvisShellMetrics.maximumPins) }
        return pins.map(\.rawValue).joined(separator: ",")
    }

    static func removing(_ destination: JarvisDestination, from raw: String) -> String {
        decode(raw).filter { $0 != destination }.map(\.rawValue).joined(separator: ",")
    }
}

// MARK: - Bottom navigation

/// The navigation at the bottom of every page (TabBar card, phone): Home, Chat, pinned pages and More as icons with
/// no labels and no background. The current page's icon is ink, the others faint. The page fades out behind them.
/// Hold a pinned icon to show its minus badge; VoiceOver offers "Remove from bar".
struct JarvisBottomNavigation: View {
    let current: JarvisDestination
    let isMoreOpen: Bool
    let language: JarvisAppLanguage
    /// The home indicator's inset: the row sits above it and the fade reaches the bottom of the screen.
    var bottomInset: CGFloat = 0
    let onNavigate: (JarvisDestination) -> Void
    let onMore: () -> Void
    @AppStorage(JarvisNavigationPins.storageKey) private var pinsRaw = ""
    @State private var editing: JarvisDestination?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisShell) private var shell

    private var pins: [JarvisDestination] { JarvisNavigationPins.decode(pinsRaw) }

    var body: some View {
        let palette = design.palette
        HStack(spacing: JarvisShellMetrics.navSpacing) {
            item(.today, title: JarvisDestination.today.localizedTitle(language: language))
            item(.chat, title: JarvisDestination.chat.localizedTitle(language: language))
            ForEach(pins, id: \.self) { pin in
                pinned(pin)
            }
            Button(action: onMore) {
                icon("ellipsis", isCurrent: isMoreOpen)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("More")
            .accessibilityAddTraits(isMoreOpen ? .isSelected : [])
            .accessibilityIdentifier("navigation.more")
        }
        .frame(maxWidth: .infinity)
        .frame(height: JarvisShellMetrics.navHeight, alignment: .bottom)
        .overlay {
            if shell?.lifted != nil {
                Capsule()
                    .strokeBorder(palette.accent.opacity(0.7),
                                  style: StrokeStyle(lineWidth: 1, dash: shell?.isOverNavigation == true ? [] : [4, 3]))
                    .background(Capsule().fill(palette.accent.opacity(shell?.isOverNavigation == true ? 0.18 : 0.06)))
                    .frame(width: 250, height: JarvisShellMetrics.touch)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }
        }
        .background(alignment: .bottom) {
            // No bar and no line: the shared bottom backdrop. A page with floating bars draws it from above its
            // topmost bar down through the navigation (`JarvisFloatingFooter`), so here it only continues under the
            // home indicator at the same strength; otherwise the navigation draws it from above its icons.
            if shell?.hasFloatingFooter == true {
                JarvisBottomBackdrop(fade: 0, isBottomEdge: true)
                    .frame(height: bottomInset)
                    .offset(y: bottomInset)
            } else {
                JarvisBottomBackdrop(fade: JarvisShellMetrics.navFade, controlsDepth: JarvisShellMetrics.navHeight / 2)
                    .padding(.top, -JarvisShellMetrics.navFade)
                    .padding(.bottom, -bottomInset)
            }
        }
        .padding(.bottom, bottomInset)
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).width } action: { shell?.setScreenWidth($0) }
        .contentShape(Rectangle())
        .onTapGesture { editing = nil }
        .jarvisMotion(.fast, value: editing)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Main")
    }

    private func item(_ destination: JarvisDestination, title: String) -> some View {
        Button { onNavigate(destination) } label: {
            icon(JarvisMorePages.icon(destination), isCurrent: !isMoreOpen && current == destination)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityAddTraits(current == destination ? .isSelected : [])
        .accessibilityIdentifier("navigation.\(destination.rawValue)")
    }

    private func pinned(_ destination: JarvisDestination) -> some View {
        let palette = design.palette
        let isEditing = editing == destination
        return icon(JarvisMorePages.icon(destination), isCurrent: isEditing || (!isMoreOpen && current == destination))
            .scaleEffect(isEditing ? 0.88 : 1)
            .overlay(alignment: .topTrailing) {
                if isEditing {
                    Button { remove(destination) } label: {
                        Circle().fill(palette.surfaceRaised)
                            .overlay { Circle().strokeBorder(palette.ink.opacity(0.34), lineWidth: 1) }
                            .overlay { Capsule().fill(palette.ink).frame(width: 8, height: 1.5) }
                            .frame(width: 18, height: 18)
                            .padding(8)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .offset(x: 8, y: -8)
                    .accessibilityLabel("Remove from bar")
                    .transition(.scale(scale: 0.5).combined(with: .opacity))
                }
            }
            .contentShape(Rectangle())
            .onTapGesture {
                if isEditing { editing = nil } else { onNavigate(destination) }
            }
            .onLongPressGesture(minimumDuration: JarvisShellMetrics.unpinDelay) { editing = destination }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisMorePages.title(destination, language: language))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { onNavigate(destination) }
            .accessibilityAction(named: "Remove from bar") { remove(destination) }
            .accessibilityIdentifier("navigation.pin.\(destination.rawValue)")
    }

    private func remove(_ destination: JarvisDestination) {
        pinsRaw = JarvisNavigationPins.removing(destination, from: pinsRaw)
        editing = nil
    }

    private func icon(_ systemName: String, isCurrent: Bool) -> some View {
        Image(systemName: systemName)
            .font(.system(size: JarvisShellMetrics.navIcon, weight: .light))
            .foregroundStyle(isCurrent ? design.palette.ink : design.palette.inkFaint)
            .frame(width: JarvisShellMetrics.touch, height: JarvisShellMetrics.touch)
            .contentShape(Rectangle())
    }
}

// MARK: - More

/// The More wheel's accent light: a halo of the accent behind and around a title, faded in by the title's closeness to
/// the selection line, so it follows each title into and out of the line (#2455). Its own view keeps the row's type small.
private struct JarvisWheelLight: View {
    let color: Color
    let strength: Double
    let isStatic: Bool
    let isSettled: Bool
    let selection: CGFloat
    let row: CGFloat

    var body: some View {
        let isStatic = self.isStatic, isSettled = self.isSettled, selection = self.selection, row = self.row
        ZStack {
            Capsule()
                .fill(color.opacity(strength * JarvisWheelEmphasis.lightGlowShare))
                .padding(.horizontal, -JarvisWheelEmphasis.lightGlowSpread.width)
                .padding(.vertical, -JarvisWheelEmphasis.lightGlowSpread.height)
                .blur(radius: JarvisWheelEmphasis.lightGlowRadius)
            Capsule()
                .fill(color.opacity(strength))
                .padding(.horizontal, -JarvisWheelEmphasis.lightCoreSpread.width)
                .padding(.vertical, -JarvisWheelEmphasis.lightCoreSpread.height)
                .blur(radius: JarvisWheelEmphasis.lightCoreRadius)
        }
        .visualEffect { content, proxy in
            content.opacity(isStatic ? (isSettled ? 1 : 0)
                : Double(JarvisWheelEmphasis.closeness(rows: JarvisWheelEmphasis.rows(proxy, selection: selection, row: row))))
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// More (ScreenPhoneApp): no card; the page behind is dimmed and blurred (never less than the floors of #2455, so the
/// titles never meet the page's text) and the pages are a wheel of about seven titles with the selection line at the
/// vertical centre of the screen, where the thumb is. The title on the selection line is the biggest and has a soft
/// light in the accent behind it; its neighbours are a step smaller and the rest smaller still, changing smoothly with
/// the scroll (`JarvisWheelEmphasis`). It opens on the middle title of the list (`JarvisMorePages.opensOn`), whatever
/// page is current; the current page has a quiet dot before its title. Settings is the last title. Press More again,
/// tap above or below the wheel or drag down above it to close it. Hold a title to lift it and drop it on the
/// navigation to pin it there.
struct JarvisMoreSheet: View {
    let language: JarvisAppLanguage
    /// The top of the safe area (the status bar) in this view's coordinates.
    var topInset: CGFloat = 0
    /// The top of the navigation row in this view's coordinates: dropping below it pins.
    let navigationTop: CGFloat
    /// The screen's height in this view's coordinates (the sheet spans the screen from its top): the selection line
    /// sits at half of it. 0 leaves the wheel centred between the status bar and the navigation.
    var screenHeight: CGFloat = 0
    /// The page on screen behind More: marked by a quiet dot in the list, never where the wheel opens.
    var current: JarvisDestination?
    let onNavigate: (JarvisDestination) -> Void
    let onClose: () -> Void
    @AppStorage(JarvisNavigationPins.storageKey) private var pinsRaw = ""
    @State private var dragDown: CGFloat = 0
    /// The title on the selection line once the wheel settles.
    @State private var selected: JarvisDestination? = JarvisMorePages.opensOn
    /// The wheel's top on screen; the selection line is measured from it (`JarvisWheelEmphasis.rows`).
    @State private var wheelScreenTop: CGFloat = 0
    /// When the last lift ended. A row's tap is ignored while a title is lifted and just after, so releasing a held
    /// title never also opens its page, whichever of the two gestures hears the finger leave first.
    @State private var liftEndedAt = Date.distantPast
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisShell) private var shell
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    /// The room between the status bar and the navigation, less a clearance at each end.
    private var room: CGFloat {
        navigationTop - topInset - JarvisShellMetrics.wheelTopClearance * 2
    }
    /// About `wheelVisibleRows` titles, fewer only on a screen too short for them.
    private var wheelHeight: CGFloat {
        let row = JarvisShellMetrics.wheelRow
        return max(row * 3, min(row * JarvisShellMetrics.wheelVisibleRows, room))
    }
    /// The wheel's top in this view: its middle, the selection line, at the vertical centre of the screen (#2455), as
    /// far as the room between the status bar and the navigation allows.
    private var wheelTop: CGFloat {
        let least = topInset + JarvisShellMetrics.wheelTopClearance
        let most = max(least, navigationTop - JarvisShellMetrics.wheelTopClearance - wheelHeight)
        guard screenHeight > 0 else { return least + max(0, (room - wheelHeight) / 2) }
        return min(most, max(least, screenHeight / 2 - wheelHeight / 2))
    }
    /// The selection line, measured from the wheel's top: its middle.
    private var selectionY: CGFloat { wheelHeight / 2 }

    var body: some View {
        ZStack(alignment: .top) {
            // Around the wheel: a tap closes More, and so does a drag down.
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture(perform: onClose)
                .gesture(DragGesture(minimumDistance: JarvisSidebarMetrics.sidebarGestureMinimumDistance)
                    .onChanged { dragDown = max(0, $0.translation.height) }
                    .onEnded { value in
                        if value.translation.height > 80 || value.predictedEndTranslation.height > 160 { onClose() }
                        dragDown = 0
                    })
                .accessibilityHidden(true)
            // The wheel and the backing are erased at their boundaries (#2454), so the sheet's body type stays small.
            wheel
                .jarvisTypeBoundary()
                .frame(height: wheelHeight)
                .padding(.top, wheelTop)
        }
        .frame(height: navigationTop, alignment: .top)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .offset(y: dragDown)
        .background {
            backing
                .jarvisTypeBoundary()
                .ignoresSafeArea()
                .onTapGesture(perform: onClose)
        }
        .ignoresSafeArea()
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape, onClose)
        .accessibilityIdentifier("navigation.moreSheet")
        .onDisappear { resetLift() }
    }

    /// The page behind, dimmed by the page colour and blurred. Glass and Frost tune both only above their floors;
    /// Reduce Transparency hides the page.
    @ViewBuilder private var backing: some View {
        let palette = design.palette
        if reduceTransparency {
            palette.page
        } else {
            ZStack {
                Rectangle().fill(design.legibleFrostMaterial)
                palette.page.opacity(design.legibleOpacity(JarvisShellMetrics.wheelBacking,
                                                           floor: JarvisShellMetrics.wheelBackingFloor))
            }
        }
    }

    private var wheel: some View {
        let row = JarvisShellMetrics.wheelRow
        let height = wheelHeight
        let line = selectionY
        return ScrollViewReader { reader in
            ScrollView(.vertical) {
                LazyVStack(spacing: 0) {
                    ForEach(JarvisMorePages.order, id: \.self) { destination in
                        self.row(destination)
                            .frame(height: row)
                            .id(destination)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { wheelScreenTop = $0 }
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $selected, anchor: UnitPoint(x: 0.5, y: line / max(1, height)))
            .scrollDisabled(shell?.lifted != nil)
            // The side inset is a content margin of a scroll view that spans the screen, so the accent light's halo
            // is never cut off at the wheel's sides. The first and last titles can reach the selection line.
            .contentMargins(.horizontal, JarvisShellMetrics.wheelInset, for: .scrollContent)
            .contentMargins(.top, line - row / 2, for: .scrollContent)
            .contentMargins(.bottom, max(0, height - line - row / 2), for: .scrollContent)
            .mask(LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.12),
                                         .init(color: .black, location: 0.88), .init(color: .clear, location: 1)],
                                 startPoint: .top, endPoint: .bottom))
            .onAppear { reader.scrollTo(JarvisMorePages.opensOn, anchor: UnitPoint(x: 0.5, y: line / max(1, height))) }
            .accessibilityIdentifier("navigation.wheel")
        }
    }

    private func row(_ destination: JarvisDestination) -> some View {
        let palette = design.palette
        let note = JarvisMorePages.note(destination)
        let isEnabled = destination.isNavigable
        let isHeld = shell?.lifted == destination
        let isCurrent = current == destination
        let title = JarvisMorePages.title(destination, language: language)
        let line = wheelScreenTop + selectionY
        let row = JarvisShellMetrics.wheelRow
        // Reduce Motion: no size or light that moves with the scroll; the settled title is marked, the rest are not.
        let isStatic = reduceMotion
        let isSettled = selected == destination
        // The accent light is always there on the selected title (#2455); Glow tunes it above a visible floor.
        let light = JarvisMaterialSettings.glowLevel(design.glowStrength, floor: JarvisWheelEmphasis.lightFloor)
            * (colorScheme == .dark ? JarvisWheelEmphasis.lightOpacityDark : JarvisWheelEmphasis.lightOpacityLight)
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            ZStack(alignment: .leading) {
                wheelTitle(title)
                    .foregroundStyle(isEnabled ? palette.ink : palette.inkFaint)
                    .overlay(alignment: .leading) {
                        // The current page: a quiet dot in the margin before its title.
                        if isCurrent {
                            Circle()
                                .fill(palette.inkMuted)
                                .frame(width: JarvisShellMetrics.wheelCurrentDot, height: JarvisShellMetrics.wheelCurrentDot)
                                .offset(x: -JarvisShellMetrics.wheelCurrentDotGap)
                                .accessibilityHidden(true)
                        }
                    }
                if isEnabled {
                    // A slight accent tint on the selected title.
                    wheelTitle(title)
                        .foregroundStyle(palette.accentInk)
                        .visualEffect { content, proxy in
                            content.opacity(JarvisWheelEmphasis.tint * (isStatic ? (isSettled ? 1 : 0)
                                : Double(JarvisWheelEmphasis.closeness(rows: JarvisWheelEmphasis.rows(proxy, selection: line, row: row)))))
                        }
                        .accessibilityHidden(true)
                }
            }
            .background {
                if isEnabled && (isStatic ? isSettled
                    : JarvisWheelEmphasis.isWithinLightReach(destination, of: selected, in: JarvisMorePages.order)) {
                    JarvisWheelLight(color: palette.accent, strength: light, isStatic: isStatic, isSettled: isSettled,
                                     selection: line, row: row)
                }
            }
            if let note {
                Text(note.text)
                    .font(JarvisFont.font(size: 12.5))
                    .foregroundStyle(note.isAccent ? palette.accentInk : palette.inkFaint)
            }
        }
        .opacity(isHeld ? 0.18 : 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .visualEffect { content, proxy in
            let rows = JarvisWheelEmphasis.rows(proxy, selection: line, row: row)
            return content
                .scaleEffect(isStatic ? (isSettled ? 1 : JarvisWheelEmphasis.smallestScale)
                             : JarvisWheelEmphasis.scale(rows: rows), anchor: .leading)
                .opacity(isStatic ? (isSettled ? 1 : JarvisWheelEmphasis.faintestOpacity)
                         : JarvisWheelEmphasis.opacity(rows: rows))
        }
        .contentShape(Rectangle())
        .onTapGesture {
            guard isEnabled, shell?.lifted == nil, Date().timeIntervalSince(liftEndedAt) > 0.5 else { return }
            onNavigate(destination)
        }
        .gesture(lift(destination, isEnabled: isEnabled))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title + (note.map { ", " + $0.text } ?? "") + (isCurrent ? ", current page" : ""))
        .accessibilityAddTraits(isCurrent ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction { if isEnabled { onNavigate(destination) } }
        .accessibilityAction(named: "Pin to bar") { if isEnabled { pinsRaw = JarvisNavigationPins.adding(destination, to: pinsRaw) } }
        .accessibilityIdentifier("navigation.\(destination.rawValue)")
    }

    private func wheelTitle(_ title: String) -> some View {
        Text(title)
            .font(JarvisFont.font(size: JarvisShellMetrics.wheelTitle, weight: .semibold, relativeTo: .largeTitle))
            .tracking(JarvisShellMetrics.wheelTitle * -0.02)
            .lineLimit(1)
    }

    /// Hold a title (380 ms), then drag: it lifts as a tile and shrinks to the page's icon on the way down. Dropped
    /// on the navigation it is pinned; anywhere else it goes back. A UIKit long press (`JarvisLiftRecognizer`), not
    /// a SwiftUI long press sequenced into a drag: that one claimed every touch on the wheel, so the wheel did not
    /// scroll (#2395). Now a finger that moves first scrolls the wheel and a finger that holds still lifts the title.
    private func lift(_ destination: JarvisDestination, isEnabled: Bool) -> JarvisLiftRecognizer {
        JarvisLiftRecognizer(
            minimumDuration: JarvisShellMetrics.liftDelay,
            isEnabled: isEnabled,
            onMove: { start, location in
                guard let shell else { return }
                shell.lifted = destination
                shell.liftLocation = location
                let travel = max(1, navigationTop - start.y)
                let t = min(1, max(0, (location.y - start.y) / travel))
                shell.liftProgress = t * t * (3 - 2 * t)
                shell.isOverNavigation = location.y >= navigationTop - JarvisShellMetrics.touch / 2
            },
            onEnd: { location in
                liftEndedAt = Date()
                // A drop pins from the finger's own end location; a cancel (nil) only puts the lift back.
                if let location, location.y >= navigationTop - JarvisShellMetrics.touch / 2 {
                    pinsRaw = JarvisNavigationPins.adding(destination, to: pinsRaw)
                }
                resetLift()
            }
        )
    }

    /// Puts the lift state back. It never pins, so running it before or after a drop, or on a cancel, is harmless.
    private func resetLift() {
        if let shell {
            shell.lifted = nil
            shell.liftProgress = 0
            shell.isOverNavigation = false
        }
    }
}

/// The lift on a More wheel title: a UIKit long press, which UIKit resolves against the wheel's own scrolling. It
/// reports the finger in window coordinates (the shell fills the window) from the moment the hold is recognised.
struct JarvisLiftRecognizer: UIGestureRecognizerRepresentable {
    let minimumDuration: TimeInterval
    let isEnabled: Bool
    /// Where the hold started and where the finger is now.
    let onMove: (_ start: CGPoint, _ location: CGPoint) -> Void
    /// Where the finger was lifted, or nil when the lift was cancelled. Only for a hold that was recognised.
    let onEnd: (_ location: CGPoint?) -> Void

    final class Recognizer: UILongPressGestureRecognizer {
        var start = CGPoint.zero
        var isLifting = false
    }

    func makeUIGestureRecognizer(context: Context) -> Recognizer {
        let recognizer = Recognizer()
        recognizer.minimumPressDuration = minimumDuration
        recognizer.isEnabled = isEnabled
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: Recognizer, context: Context) {
        recognizer.minimumPressDuration = minimumDuration
        recognizer.isEnabled = isEnabled
    }

    func handleUIGestureRecognizerAction(_ recognizer: Recognizer, context: Context) {
        let location = recognizer.location(in: nil)
        switch recognizer.state {
        case .began:
            recognizer.start = location
            recognizer.isLifting = true
            onMove(location, location)
        case .changed:
            onMove(recognizer.start, location)
        case .ended where recognizer.isLifting:
            recognizer.isLifting = false
            onEnd(location)
        case .cancelled where recognizer.isLifting, .failed where recognizer.isLifting:
            recognizer.isLifting = false
            onEnd(nil)
        default:
            break
        }
    }
}

/// The lifted page: a tile with its icon and title, an accent ring and a shadow, that becomes just the icon as it
/// nears the navigation (`.jv-plift`). Drawn above the navigation.
struct JarvisLiftedPage: View {
    let destination: JarvisDestination
    let language: JarvisAppLanguage
    let location: CGPoint
    let progress: CGFloat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let palette = design.palette
        let p = progress
        let shape = RoundedRectangle(cornerRadius: 16 + p * 6, style: .continuous)
        HStack(spacing: (1 - p) * 10) {
            Image(systemName: JarvisMorePages.icon(destination))
                .font(.system(size: 18 + p * 4, weight: .regular))
                .foregroundStyle(palette.accentInk)
            Text(JarvisMorePages.title(destination, language: language))
                .font(JarvisFont.font(size: 20, weight: .semibold))
                .tracking(-0.2)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .fixedSize()
                .frame(maxWidth: (1 - p) * 240, alignment: .leading)
                .clipped()
                .opacity(Double(max(0, 1 - p * 1.5)))
        }
        .padding(.horizontal, (1 - p) * 16)
        .frame(minWidth: 48 - p * 4, minHeight: 48 - p * 4)
        .background {
            shape.fill(palette.surfaceRaised)
                .overlay { shape.strokeBorder(palette.accent.opacity(0.75), lineWidth: 1) }
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.6 : 0.18), radius: 17, y: 18)
        }
        .scaleEffect(1.04 - p * 0.04)
        .rotationEffect(.degrees(Double(1 - p) * -2))
        .position(location)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

// MARK: - Bottom backdrop

/// The one fade behind everything that floats at the bottom of a page (#2455): the dock, a page's tab and action bars,
/// its search bar and the footer of `jarvisPageFooter`. The page colour, fully clear at the top, rising over `fade` to
/// `backdropControls` behind the controls and to `backdropBottom` at the bottom edge of the screen. One colour at
/// changing opacity: no colour gradient, no line along its top and no solid band. Glass tunes it only above the
/// floors; Reduce Transparency makes it solid behind the controls.
struct JarvisBottomBackdrop: View {
    /// The height of the fade from clear to the controls' strength, at the top.
    var fade: CGFloat
    /// How far below the fade the controls' strength is reached (the navigation's icons sit half a row down).
    var controlsDepth: CGFloat = 0
    /// How far from the top the bottom strength is reached, if before the bottom edge: under a page's floating bars,
    /// at the navigation row, so nothing of the page reads between the navigation's icons.
    var bottomDepth: CGFloat?
    /// Only the strength of the bottom edge (the strip under the home indicator, continuing a page's backdrop).
    var isBottomEdge = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let page = design.palette.page
        let controls = reduceTransparency ? 1 : design.legibleOpacity(
            JarvisShellMetrics.backdropControls, floor: JarvisShellMetrics.backdropControlsFloor)
        let bottom = reduceTransparency ? 1 : design.legibleOpacity(
            JarvisShellMetrics.backdropBottom, floor: JarvisShellMetrics.backdropBottomFloor)
        GeometryReader { proxy in
            let height = max(1, proxy.size.height)
            let lead = min(1, fade / height)
            let full = min(1, (fade + controlsDepth) / height)
            let solid = bottomDepth.map { max(full, min(1, $0 / height)) } ?? 1
            if isBottomEdge {
                page.opacity(bottom)
            } else {
                // An eased rise: slow out of the clear top, so no edge shows where the fade starts.
                LinearGradient(stops: [
                    .init(color: page.opacity(0), location: 0),
                    .init(color: page.opacity(controls * 0.18), location: lead * 0.4),
                    .init(color: page.opacity(controls * 0.6), location: lead * 0.75),
                    .init(color: page.opacity(controls), location: full),
                    .init(color: page.opacity(bottom), location: solid),
                    .init(color: page.opacity(bottom), location: 1),
                ], startPoint: .top, endPoint: .bottom)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// Puts `footer` at the bottom of the page as floating controls, with the shared `JarvisBottomBackdrop` drawn over the
/// page's content and under the controls, from `navFade` above the footer down to the bottom of the screen (through
/// the navigation, which the page reaches under). Of footers stacked on one page (a header's bar inside a page
/// footer), only the topmost draws it, so stacked bars share one fade; the navigation then only continues it under the
/// home indicator. A footer that holds nothing draws nothing.
struct JarvisFloatingFooter<Footer: View>: ViewModifier {
    let footer: Footer
    @Environment(\.jarvisShell) private var shell
    @State private var id = UUID()
    /// The footer's top on screen while it holds something, and its bottom (where the navigation row starts).
    @State private var top: CGFloat?
    @State private var bottom: CGFloat = 0
    /// The footer's frame on screen while it holds something, as registered with the shell.
    @State private var placed: CGRect?

    func body(content: Content) -> some View {
        content
            .overlay {
                if let top, shell?.isTopmostFloating(top) ?? true {
                    GeometryReader { proxy in
                        let frame = proxy.frame(in: .global)
                        let start = max(0, top - JarvisShellMetrics.navFade - frame.minY)
                        JarvisBottomBackdrop(fade: min(JarvisShellMetrics.navFade, max(0, top - frame.minY)),
                                             bottomDepth: max(0, bottom - frame.minY - start))
                            .frame(width: frame.width, height: max(0, frame.height - start))
                            .offset(y: start)
                    }
                    .ignoresSafeArea(.container, edges: .bottom)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                // The stack is measured even when the footer is empty, so an emptied footer stops drawing.
                VStack(spacing: 0) { footer }
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame in
                        let holds = frame.height > 1
                        top = holds ? frame.minY : nil
                        bottom = frame.maxY
                        placed = holds ? frame : nil
                        shell?.setFloatingFrame(placed, for: id)
                    }
            }
            .onAppear { if let placed { shell?.setFloatingFrame(placed, for: id) } }
            .onDisappear { shell?.setFloatingFrame(nil, for: id) }
    }
}

extension View {
    /// Floating controls at the bottom of the page over the shared bottom backdrop; see `JarvisFloatingFooter`.
    func jarvisFloatingFooter<Footer: View>(@ViewBuilder _ footer: () -> Footer) -> some View {
        modifier(JarvisFloatingFooter(footer: footer()))
    }
}

// MARK: - Floating bar

/// The floating bar at the bottom of a page (`.jv-pfl`): 46 pt, round ends, surface-raised letting the page
/// through and blurred, a strong inset ring and the float shadow. It holds the page's tabs or actions, then a
/// separator and Search. `isHug` centres a bar that only holds a few items. Search turns the bar into the field.
struct JarvisFloatingBar<Content: View>: View {
    var isHug = false
    var hasContent = true
    var showsSearch = true
    let content: Content
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisShell) private var shell
    @Environment(\.jarvisSearchPlacement) private var placement
    @Environment(\.colorScheme) private var colorScheme

    init(isHug: Bool = false, hasContent: Bool = true, showsSearch: Bool = true, @ViewBuilder content: () -> Content) {
        self.isHug = isHug
        self.hasContent = hasContent
        self.showsSearch = showsSearch
        self.content = content()
    }

    private var hasSearch: Bool { showsSearch && placement == .bar && shell != nil }

    var body: some View {
        let palette = design.palette
        HStack(spacing: isHug ? 6 : 4) {
            if hasContent { content }
            if hasSearch {
                if hasContent { JarvisFloatingBarSeparator() }
                JarvisFloatingBarButton(title: "Search", systemImage: "magnifyingglass", identifier: "search.open") {
                    shell?.presentSearch()
                }
            }
        }
        // The bar is the one surface: an icon or menu button placed in it (a back button, a "…" menu) draws only
        // its glyph.
        .environment(\.jarvisInsideFloatingSurface, true)
        .padding(.horizontal, 5)
        .frame(maxWidth: isHug ? nil : .infinity)
        .frame(height: JarvisShellMetrics.floatingBarHeight)
        .background { JarvisFloatingBarChrome() }
        .padding(.horizontal, 10)
        .opacity(shell?.isSearchPresented == true && hasSearch ? 0 : 1)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .contain)
    }
}

/// The floating bar's surface, shared with the search bar it turns into: the shared floating surface in a capsule.
struct JarvisFloatingBarChrome: View {
    var body: some View {
        JarvisFloatingSurface(shape: Capsule())
    }
}

/// The 1 by 22 pt separator before the bar's trailing button.
struct JarvisFloatingBarSeparator: View {
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Rectangle().fill(design.palette.lineStrong).frame(width: 1, height: 22).accessibilityHidden(true)
    }
}

/// A button in the floating bar (`.jv-pfl__x`): 36 pt, round ends, a 15 pt muted icon and optional 12.5 pt text.
struct JarvisFloatingBarButton: View {
    let title: String
    let systemImage: String?
    var showsTitle = false
    var isExpanded = false
    var isDisabled = false
    var identifier = ""
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        Button(action: action) {
            HStack(spacing: 5) {
                if let systemImage {
                    Image(systemName: systemImage).font(.system(size: 15, weight: .regular)).foregroundStyle(palette.inkMuted)
                }
                if showsTitle || systemImage == nil {
                    Text(title).font(JarvisFont.font(size: 12.5, weight: .semibold)).foregroundStyle(palette.ink)
                }
            }
            .padding(.horizontal, 11)
            .frame(minWidth: 40, minHeight: 36)
            .background(isExpanded ? palette.fillSelected : Color.clear, in: Capsule())
            .frame(minHeight: JarvisShellMetrics.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.4 : 1)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// A menu button in the floating bar (`.jv-pfl__x`), used for thumb-reachable filters and period pickers.
struct JarvisFloatingBarMenu<MenuContent: View>: View {
    let title: String
    let systemImage: String?
    var showsTitle = false
    var isActive = false
    var identifier = ""
    @ViewBuilder let content: () -> MenuContent
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        Menu {
            content()
        } label: {
            HStack(spacing: 5) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 15, weight: .regular))
                        .foregroundStyle(isActive ? palette.accentInk : palette.inkMuted)
                }
                if showsTitle || systemImage == nil {
                    Text(title)
                        .font(JarvisFont.font(size: 12.5, weight: .semibold))
                        .foregroundStyle(isActive ? palette.accentInk : palette.ink)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 11)
            .frame(minWidth: 40, minHeight: 36)
            .background(isActive ? palette.accentSoft : Color.clear, in: Capsule())
            .frame(minHeight: JarvisShellMetrics.touch)
            .contentShape(Rectangle())
        }
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// A page's sections as tabs in the floating bar (`.jv-pfl__tabs`): 36 pt round-ended tabs, 13 pt medium; the
/// selected one is fill-selected with a hairline ring and semibold ink. Every title is shown whole at any width and
/// text size the tabs can fit (#2455): when the bar has less room than the designed padding needs, the tabs close up
/// in steps (`JarvisShellMetrics.tabPaddings`), and only a set that does not fit even then (Health's many sections)
/// scrolls.
struct JarvisFloatingBarTabs<Tag: Hashable>: View {
    let title: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    var isHug = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let steps = JarvisShellMetrics.tabPaddings
        ViewThatFits(in: .horizontal) {
            row(padding: isHug ? 14 : 11)
            row(padding: steps.closer)
            row(padding: steps.closest)
            ScrollView(.horizontal) { row(padding: steps.closest) }
                .scrollIndicators(.hidden)
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
        // In a full-width bar the tabs keep the leading side and the bar's trailing button stays at the end.
        .frame(maxWidth: isHug ? nil : .infinity, alignment: .leading)
        .clipShape(Capsule())
        .jarvisMotion(.fast, value: selection)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }

    private func row(padding: CGFloat) -> some View {
        let palette = design.palette
        return HStack(spacing: 2) {
            ForEach(Array(items.enumerated()), id: \.element.tag) { index, item in
                let isSelected = item.tag == selection
                Button { selection = item.tag } label: {
                    Text(item.title)
                        .font(JarvisFont.font(size: 13, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(isSelected ? palette.ink : palette.inkMuted)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, padding)
                        .frame(height: 36)
                        .background {
                            if isSelected {
                                Capsule().fill(palette.fillSelected)
                                    .overlay { Capsule().strokeBorder(palette.line, lineWidth: 1) }
                            }
                        }
                        .frame(minHeight: JarvisShellMetrics.touch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier(item.identifier ?? "bar.tab.\(index)")
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

// MARK: - Search

/// The search bar the floating bar turns into (ScreenPhoneSearch): the field in its own round-ended box (fill-field,
/// the accent ring while focused) with the magnifier, the caret and a clear button once there is text, and Close as
/// accent text beside it.
struct JarvisSearchBar: View {
    @Binding var text: String
    var placeholder = "Search everything"
    var focusesOnAppear = true
    /// A short count beside the field ("71 matches"). It sits in the row, left of the clear button, and truncates
    /// before it can reach it; the field keeps a minimum width.
    var trailingLabel: String?
    let onClose: () -> Void
    @FocusState private var isFocused: Bool
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 4) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 15, weight: .regular))
                    .foregroundStyle(palette.inkMuted)
                    .accessibilityHidden(true)
                TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundStyle(palette.inkFaint))
                    .font(JarvisFont.font(size: 15))
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($isFocused)
                    .frame(minWidth: trailingLabel == nil ? 0 : 72)
                    .accessibilityIdentifier("search.field")
                if let trailingLabel, !text.isEmpty {
                    Text(trailingLabel)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkFaint)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .accessibilityIdentifier("search.count")
                }
                if !text.isEmpty {
                    Button { text = "" } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(palette.inkMuted)
                            .frame(width: 18, height: 18)
                            .background(palette.fillSelected, in: Circle())
                            .frame(width: JarvisShellMetrics.touch, height: JarvisShellMetrics.touch)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear")
                    .accessibilityIdentifier("search.clear")
                }
            }
            .padding(.leading, 14)
            .padding(.trailing, text.isEmpty ? 14 : 0)
            .frame(height: 40)
            .background {
                Capsule().fill(palette.fillField)
                    .overlay {
                        Capsule().strokeBorder(isFocused ? palette.accent : palette.line, lineWidth: isFocused ? 1.5 : 1)
                    }
            }
            Button(action: onClose) {
                Text("Close")
                    .font(JarvisFont.font(size: 14, weight: .semibold))
                    .foregroundStyle(palette.accentInk)
                    .padding(.horizontal, 8)
                    .frame(minWidth: JarvisShellMetrics.touch, minHeight: JarvisShellMetrics.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("search.close")
        }
        .padding(.leading, 4)
        .padding(.trailing, 8)
        .frame(height: JarvisShellMetrics.floatingBarHeight + 6)
        .background { JarvisFloatingBarChrome() }
        .onAppear { if focusesOnAppear { isFocused = true } }
    }
}

/// Search over the page you are on: the page stays where it was, dimmed, and the field sits at the bottom, above the
/// keyboard. Close, a tap on the dimmed page or a swipe down takes it away; nothing navigates. Results are not part
/// of the shell yet; they grow upward from the field when they are added.
struct JarvisSearchOverlay: View {
    @Bindable var shell: JarvisShellModel
    let bottomInset: CGFloat
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        ZStack(alignment: .bottom) {
            design.palette.scrim
                .ignoresSafeArea()
                .onTapGesture { shell.dismissSearch() }
                .accessibilityHidden(true)
            VStack(spacing: 10) {
                // Results come with the Home and Chat work. Until then the overlay says so plainly (the empty state
                // of ScreenPhoneStates) rather than look like a search that finds nothing.
                JarvisPanel {
                    JarvisEmptyState(title: "Search is not available yet",
                                     message: "Results from notes, tasks, events and chats come in a later update.")
                }
                .accessibilityIdentifier("search.unavailable")
                JarvisSearchBar(text: $shell.query) { shell.dismissSearch() }
                    .gesture(DragGesture(minimumDistance: 12).onEnded { value in
                        if value.translation.height > 40 { shell.dismissSearch() }
                    })
            }
            .padding(.horizontal, 10)
            .padding(.bottom, bottomInset + 8)
        }
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { shell.dismissSearch() }
    }
}

/// Search in the header of Home and Chat, which have no floating bar: the one accepted control at the top. The
/// shared icon button in its accent variant, the same size as the Chat bell and the floating plus.
struct JarvisHeaderSearchButton: View {
    @Environment(\.jarvisShell) private var shell

    var body: some View {
        if let shell {
            JarvisIconButton(title: "Search", systemImage: "magnifyingglass", identifier: "search.open", isAccent: true) {
                shell.presentSearch()
            }
        }
    }
}
