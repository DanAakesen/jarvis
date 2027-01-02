import Combine
import JarvisCore
import SwiftUI
import UIKit

// The iPhone shell of the approved design (ScreenPhoneApp, ScreenPhoneSearch): three icons at the bottom (Home,
// Chat, More) with up to two pinned pages, in the order Dan arranges them, the More wheel, the floating bar pages put
// their tabs and actions in, and the search bar. Nothing to press sits at the top, except Search in the Home header.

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
    /// Where an icon's count sits in its 44 pt slot: the accent capsule starts at x 25, y 0, over the icon's upper
    /// trailing corner, and the ring reaches just past it. A longer count grows into the gap to the right.
    static let navBadge = CGSize(width: 25 - JarvisControlMetrics.countBadgeRing,
                                 height: -JarvisControlMetrics.countBadgeRing)
    /// Where the bottom backdrop reaches the controls' strength, measured down from the top of the navigation row:
    /// the icons' centre. The fade starts at the row's top edge, so it only covers the row (#2455).
    static var navFade: CGFloat { navHeight - touch / 2 }
    /// The side padding the floating bar's tabs close up to, in two steps, before they scroll (#2455).
    static let tabPaddings = (closer: CGFloat(8), closest: CGFloat(4))
    /// How far the arranged row's ground reaches past its end icons, and the ring around a pin about to be replaced.
    static let navGroundInset: CGFloat = 8
    static let replaceRing: CGFloat = 54
    /// The bottom backdrop (#2455, `JarvisBottomBackdrop`): the page colour, fully clear at the top edge of the
    /// navigation row, at `backdropControls` behind its icons and at `backdropBottom` at the bottom edge of the screen.
    /// Opacity of one colour only. Glass may let more of the page through, never under the floors, so the icons stay
    /// readable over any content. A page's floating bars sit over the page without it, on their own surfaces.
    static let backdropControls = 0.88
    static let backdropControlsFloor = 0.8
    static let backdropBottom = 0.97
    static let backdropBottomFloor = 0.95
    /// The top backdrop behind Chat's header and stage (`JarvisTopBackdrop`, #2858): the page at this opacity over the
    /// Frost blur, so the transcript shows through softly. Glass tunes it, never under the floor.
    static let headerBackdrop = 0.7
    static let headerBackdropFloor = 0.55
    /// The navigation's row at `frame` on screen: the slots its icons, and a page dropped from More, land in.
    static func navRow(_ frame: CGRect) -> JarvisNavigationRow {
        JarvisNavigationRow(frame: frame, icon: touch, spacing: navSpacing)
    }
    /// The More wheel (#2455): as tall as the screen allows around the selection line at its vertical centre, from
    /// `wheelTopClearance` under the status bar to the same above the navigation, over the page dimmed by
    /// `wheelBacking` (never under its floor) and blurred by at least the thin material. Titles fade out over
    /// `wheelFadeRows` rows at both ends, so they fade to nothing just under the status bar and just above the dock.
    static let wheelFadeRows: CGFloat = 1.5
    /// The wheel titles' inset from the screen's sides.
    static let wheelInset: CGFloat = 28
    static let wheelTopClearance: CGFloat = 24
    /// The row pitch (#2455: 52, too tight). The accent light stays inside one row (`JarvisWheelLight`).
    static let wheelRow: CGFloat = 64
    /// The quiet dot before the current page's title in the wheel, and how far its leading edge sits before the title.
    static let wheelCurrentDot: CGFloat = 6
    static let wheelCurrentDotGap: CGFloat = 14
    static let wheelTitle: CGFloat = 34
    /// The gap between a title and its count.
    static let wheelCountGap: CGFloat = 8
    /// How far a long title may shrink so its count keeps room beside it, also at accessibility text sizes.
    static let wheelTitleFit: CGFloat = 0.4
    static let wheelBacking = 0.88
    static let wheelBackingFloor = 0.84
    /// How long a hold takes to lift a wheel title or a navigation icon.
    static let liftDelay = 0.38
    /// Once the bar is being arranged, a finger on an icon drags it almost at once.
    static let editingHoldDelay = 0.08
    static let floatingBarHeight = JarvisControlMetrics.floatingBarHeight
}

/// How the More wheel marks its selected title, from the row's distance to the selection line in rows (0 on the
/// line, 1 one row away). One smooth curve drives size, fade and the accent light, so the change follows the finger
/// with no step: the selected title is largest, its direct neighbours in between, the rest smallest.
enum JarvisWheelEmphasis {
    /// The size of a title two or more rows away, as a share of the selected title.
    static let smallestScale: CGFloat = 0.62
    /// The opacity of a title two or more rows away.
    static let faintestOpacity: Double = 0.6
    /// The accent light (#2455): a subtle halo of the accent behind the title in two layers, a core close to the title
    /// and a soft glow a little wider. The opacity is the core's at full strength in the dark and light themes; the
    /// glow takes `lightGlowShare` of it. Spread is how far each layer reaches past the title (sideways, then up and
    /// down) and radius how soft it is. Whatever the spread, the light is masked to its own row, fading out before the
    /// row's edges, so it never reaches the titles above and below at any text size.
    static let lightOpacityDark: Double = 0.4
    static let lightOpacityLight: Double = 0.28
    static let lightGlowShare: Double = 0.4
    static let lightCoreSpread = CGSize(width: 8, height: 0)
    static let lightCoreRadius: CGFloat = 6
    static let lightGlowSpread = CGSize(width: 22, height: 4)
    static let lightGlowRadius: CGFloat = 12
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

/// State the shell shares with the pages it hosts: search, arranging the navigation and the More wheel's lift-to-pin.
@MainActor @Observable final class JarvisShellModel {
    var isSearchPresented = false
    var query = ""
    /// The navigation is being arranged: the shell puts a catcher over the page, so a tap there only finishes.
    var isEditingNavigation = false
    /// The navigation's row on screen, measured by the bar. More's drop lands in the slots the bar previews.
    var navigationRow: CGRect = .zero
    /// Where pages' bottom panels and floating buttons begin, on screen; the call dock stacks above the highest.
    var dockEdges: [UUID: CGFloat] = [:]
    /// The shown call dock's top edge on screen and its height; nil and 0 while nothing is shown.
    var callDockTop: CGFloat?
    var callDockHeight: CGFloat = 0
    /// The page being lifted out of the More wheel to pin it, with where the finger is and how far it has travelled
    /// toward the navigation (0 in the wheel, 1 at the bar).
    var lifted: JarvisDestination?
    var liftLocation: CGPoint = .zero
    var liftProgress: CGFloat = 0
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

// MARK: - Call dock stacking (#2994)

private struct JarvisDockAreaClaimedKey: EnvironmentKey {
    static let defaultValue = false
}

private struct JarvisPageOwnsDockAreaKey: EnvironmentKey {
    static let defaultValue = false
}

private struct JarvisDockExcludedKey: EnvironmentKey {
    static let defaultValue = false
}

private struct JarvisDockHiddenKey: EnvironmentKey {
    static let defaultValue = false
}

private extension EnvironmentValues {
    /// Set by a page area for its content, so a nested one never reserves the dock's room twice.
    var jarvisDockAreaClaimed: Bool {
        get { self[JarvisDockAreaClaimedKey.self] }
        set { self[JarvisDockAreaClaimedKey.self] = newValue }
    }

    var jarvisPageOwnsDockArea: Bool {
        get { self[JarvisPageOwnsDockAreaKey.self] }
        set { self[JarvisPageOwnsDockAreaKey.self] = newValue }
    }

    var jarvisDockExcluded: Bool {
        get { self[JarvisDockExcludedKey.self] }
        set { self[JarvisDockExcludedKey.self] = newValue }
    }

    var jarvisDockHidden: Bool {
        get { self[JarvisDockHiddenKey.self] }
        set { self[JarvisDockHiddenKey.self] = newValue }
    }
}

/// Tells the shell where a panel begins, only while it is on screen.
private struct JarvisDockEdge: ViewModifier {
    let id: UUID
    let position: CGFloat?
    @Environment(\.jarvisShell) private var shell
    @State private var isOnScreen = false

    func body(content: Content) -> some View {
        content
            .onAppear { isOnScreen = true }
            .onDisappear {
                isOnScreen = false
                shell?.dockEdges[id] = nil
            }
            .onChange(of: isOnScreen ? position : nil, initial: true) { _, value in shell?.dockEdges[id] = value }
    }
}

/// A floating button or bar the page keeps in place: the call dock stacks above it.
private struct JarvisScreenPanel: ViewModifier {
    @Environment(\.jarvisDockHidden) private var isHidden
    @Environment(\.jarvisDockExcluded) private var isExcluded
    @State private var id = UUID()
    @State private var top: CGFloat?

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minY }, action: { top = $0 })
            .modifier(JarvisDockEdge(id: id, position: isHidden || isExcluded ? nil : top))
    }
}

/// A page's content above its own bottom panels. It reports where they begin and keeps its scroll content clear of
/// the call dock stacked there. The room is an inset at its own bottom, so the panels never move.
private struct JarvisDockArea: ViewModifier {
    let isEnabled: Bool
    let isPageChrome: Bool
    @Environment(\.jarvisShell) private var shell
    @Environment(\.jarvisDockAreaClaimed) private var isClaimed
    @Environment(\.jarvisPageOwnsDockArea) private var pageOwnsArea
    @Environment(\.jarvisDockExcluded) private var isExcluded
    @Environment(\.jarvisDockHidden) private var isHidden
    @State private var id = UUID()
    @State private var floor: CGFloat = 0

    func body(content: Content) -> some View {
        let isActive = shell != nil && isEnabled && !isClaimed && !isExcluded && !(isPageChrome && pageOwnsArea)
        let room = isActive
            ? JarvisCallDockLayout.room(below: Double(floor), dockTop: shell?.callDockTop.map { Double($0) })
            : 0
        content
            .environment(\.jarvisDockAreaClaimed, isClaimed || isActive)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Color.clear
                    .frame(height: CGFloat(room))
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).maxY }, action: { floor = $0 })
                    .modifier(JarvisDockEdge(id: id, position: isActive && !isHidden && floor > 0 ? floor : nil))
            }
    }
}

/// A toast drawn over a page, kept above the call dock.
private struct JarvisDockRaised: ViewModifier {
    @Environment(\.jarvisShell) private var shell
    @State private var floor: CGFloat = 0

    func body(content: Content) -> some View {
        let room = JarvisCallDockLayout.room(below: Double(floor), dockTop: shell?.callDockTop.map { Double($0) })
        content
            .padding(.bottom, CGFloat(room))
            .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).maxY }, action: { floor = $0 })
    }
}

/// Home and Chat's own call rows while global Search covers them: the shell shows them above the search field then.
private struct JarvisYieldsToSearch: ViewModifier {
    @Environment(\.jarvisShell) private var shell

    func body(content: Content) -> some View {
        content.opacity(shell?.isSearchPresented == true ? 0 : 1)
    }
}

extension View {
    func jarvisYieldsToSearch() -> some View {
        modifier(JarvisYieldsToSearch())
    }

    /// The page's scroll content above its bottom panels; apply it inside any bottom inset the page adds itself.
    func jarvisDockArea(isEnabled: Bool = true) -> some View {
        modifier(JarvisDockArea(isEnabled: isEnabled, isPageChrome: false))
    }

    /// The shared page chrome's area. A page that places its own sets `jarvisOwnsDockArea`.
    func jarvisPageDockArea() -> some View {
        modifier(JarvisDockArea(isEnabled: true, isPageChrome: true))
    }

    func jarvisOwnsDockArea() -> some View {
        environment(\.jarvisPageOwnsDockArea, true)
    }

    func jarvisScreenPanel() -> some View {
        modifier(JarvisScreenPanel())
    }

    func jarvisDockRaised() -> some View {
        modifier(JarvisDockRaised())
    }

    /// Sheets have no call dock.
    func jarvisDockExcluded() -> some View {
        environment(\.jarvisDockExcluded, true)
    }

    /// Content still mounted but covered or invisible reports nothing to stack above.
    func jarvisDockHidden(_ isHidden: Bool) -> some View {
        transformEnvironment(\.jarvisDockHidden) { $0 = $0 || isHidden }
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
/// Status, Usage and Banking at the ends, and Settings last as an ordinary title (#2436: it was a gear). A page
/// pinned on the bar is not listed, so each page is found in exactly one place (#2957).
enum JarvisMorePages {
    static let order: [JarvisDestination] = [
        .status, .proactive, .calendar, .notes, .health, .mail, .softwareFactory, .usage, .banking, .settings,
    ]
    /// The titles More lists for the stored bar: `order` without its pins.
    static func listed(_ pinsRaw: String) -> [JarvisDestination] {
        JarvisNavigationPins.bar(pinsRaw).morePages(in: order)
    }
    /// Where the wheel opens: the middle title of those listed (`JarvisWheelStart`), whatever page is current.
    static func opensOn(_ listed: [JarvisDestination]) -> JarvisDestination {
        JarvisWheelStart.middle(of: listed) { $0.isNavigable } ?? .settings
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
        case .notes: JarvisDestination.notes.symbolName
        case .health: "heart"
        case .mail: JarvisDestination.mail.symbolName
        case .softwareFactory: "server.rack"
        case .usage: "chart.bar"
        case .banking: "creditcard"
        case .settings: "gearshape"
        case .voice: "waveform"
        case .workspaces: "square.stack.3d.up"
        }
    }

    /// The short note beside a title. Only facts the app has without a request are shown; Banking is not built yet.
    /// What waits on a page is the count on its title.
    static func note(_ destination: JarvisDestination) -> String? {
        destination.isNavigable ? nil : "Later"
    }
}

/// The bar's order, kept on the device in one line (`JarvisNavigationBar`): Home, Chat, More and up to two pins.
enum JarvisNavigationPins {
    static let storageKey = "jarvis.navigation.pins.v1"

    static func bar(_ raw: String) -> JarvisNavigationBar {
        JarvisNavigationBar(raw, pinnable: JarvisMorePages.order.filter(\.isNavigable))
    }

    static func pinMailOnce(defaults: UserDefaults = .standard) {
        guard let first = JarvisMailPin.firstBar(
            bar(defaults.string(forKey: storageKey) ?? ""), isDone: defaults.bool(forKey: JarvisMailPin.flagKey)
        ) else { return }
        defaults.set(first.raw, forKey: storageKey)
        defaults.set(true, forKey: JarvisMailPin.flagKey)
    }
}

// MARK: - Bottom navigation

/// The navigation at the bottom of every page (TabBar card, phone): Home, Chat, pinned pages and More as icons with
/// no labels and no background, in the order Dan left them. The current page's icon is ink, the others faint. The
/// page fades out behind them. Hold any icon to arrange the bar and drag it in the same gesture; a pin shows a minus
/// that removes it, and a tap anywhere else finishes (`JarvisNavigationEditCatcher`). A page lifted out of More
/// shows the slot it will drop into. VoiceOver offers "Move left", "Move right", "Remove from bar" and "Done".
struct JarvisBottomNavigation: View {
    let current: JarvisDestination
    let isMoreOpen: Bool
    let language: JarvisAppLanguage
    /// The home indicator's inset: the row sits above it and the fade reaches the bottom of the screen.
    var bottomInset: CGFloat = 0
    /// The figures a preview gives; otherwise the app's own.
    var counts: JarvisBadgeCounts?
    let onNavigate: (JarvisDestination) -> Void
    let onMore: () -> Void
    @AppStorage(JarvisNavigationPins.storageKey) private var pinsRaw = ""
    /// The icon being dragged, where its hold started and where the finger is.
    @State private var held: Held?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisShell) private var shell
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    private struct Held: Equatable {
        let slot: JarvisNavigationSlot
        let start: CGPoint
        var location: CGPoint
    }

    /// Whether an icon is under the finger (it moves with no animation) or settles into the place it has now.
    private enum Movement: Equatable {
        case held
        case settled(JarvisNavigationDrop?)
    }

    private var bar: JarvisNavigationBar { JarvisNavigationPins.bar(pinsRaw) }
    private var row: JarvisNavigationRow { JarvisShellMetrics.navRow(shell?.navigationRow ?? .zero) }
    private var isEditing: Bool { shell?.isEditingNavigation == true }

    /// The icon dragged on the bar, or the page lifted out of More, and where it would land.
    private var incoming: (slot: JarvisNavigationSlot, drop: JarvisNavigationDrop?)? {
        if let held { return (held.slot, drop(held, at: held.location)) }
        guard let shell, let lifted = shell.lifted else { return nil }
        let slot = JarvisNavigationSlot.page(lifted)
        return (slot, bar.drop(slot, at: shell.liftLocation, in: row))
    }

    /// A dragged icon lands where its own centre is, wherever on it the hold started.
    private func drop(_ held: Held, at location: CGPoint?) -> JarvisNavigationDrop? {
        let bar = self.bar
        let row = self.row
        guard let location, let index = bar.slots.firstIndex(of: held.slot) else { return nil }
        let centre = row.frame.midX + row.offset(of: index, among: bar.slots.count) + location.x - held.start.x
        return bar.drop(held.slot, at: CGPoint(x: centre, y: location.y), in: row)
    }

    var body: some View {
        let bar = self.bar
        let incoming = self.incoming
        let preview: [JarvisNavigationSlot?] = incoming.map { bar.preview($0.drop, of: $0.slot) } ?? bar.slots
        HStack(spacing: JarvisShellMetrics.navSpacing) {
            ForEach(Array(bar.slots.enumerated()), id: \.element) { index, slot in
                item(slot, at: index, of: bar.slots.count, preview: preview, drop: incoming?.drop)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: JarvisShellMetrics.navHeight, alignment: .bottom)
        .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) { shell?.navigationRow = $0 }
        .background { marker(incoming, in: bar, preview: preview) }
        .background { ground(takesDrop: incoming?.drop != nil, count: preview.count) }
        .background(alignment: .bottom) {
            // No bar, no line and no strip under the home indicator: one fade from the top edge of the icon row to the
            // bottom of the screen (#2455). Above the row the page is not dimmed; floating bars rely on their surface.
            JarvisBottomBackdrop(fade: JarvisShellMetrics.navFade)
                .padding(.bottom, -bottomInset)
        }
        .padding(.bottom, bottomInset)
        // Under the icons: the row keeps touches off the page, and while arranging, a tap between icons finishes.
        .background { Color.clear.contentShape(Rectangle()).onTapGesture(perform: finish) }
        .onAppear { JarvisNavigationPins.pinMailOnce() }
        // The keyboard takes the bar away, a link changes the page, or Jarvis leaves the screen: arranging ends.
        .onDisappear(perform: finish)
        .onChange(of: current) { finish() }
        .onChange(of: scenePhase) { _, phase in if phase != .active { finish() } }
        .onChange(of: isEditing) { _, editing in if !editing { held = nil } }
        .jarvisMotion(.fast, value: isEditing)
        .jarvisMotion(.fast, value: pinsRaw)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Main")
        .accessibilityAction(.escape, finish)
    }

    private func item(_ slot: JarvisNavigationSlot, at index: Int, of count: Int,
                      preview: [JarvisNavigationSlot?], drop: JarvisNavigationDrop?) -> some View {
        let row = self.row
        let isHeld = held?.slot == slot
        let translation = held.map {
            CGSize(width: $0.location.x - $0.start.x, height: $0.location.y - $0.start.y)
        } ?? .zero
        let shift = preview.firstIndex(of: slot).map {
            row.offset(of: $0, among: preview.count) - row.offset(of: index, among: count)
        } ?? 0
        // Faded: the pin the page would replace.
        let isFaded = slot.pin.map { drop == JarvisNavigationDrop.replace($0) } ?? false
        let isSelected = slot == .more ? isMoreOpen : slot == .page(current)
        let isInk = isHeld || (slot == .more ? isMoreOpen : !isMoreOpen && slot == .page(current))
        let title = self.title(slot)
        let counts = self.counts ?? JarvisBadges.shared.figures.counts
        // More carries only the pages it lists, so the row's figures add up to the icon's.
        let waiting = switch slot {
        case .page(let destination): counts.count(on: destination)
        case .more: counts.count(on: bar.morePages(in: JarvisMorePages.order))
        }
        let spoken: String? = switch slot {
        case .page(let destination): counts.spoken(on: destination)
        case .more: waiting > 0 ? "\(waiting) waiting inside" : nil
        }
        // While the row is being arranged a pin's minus takes that corner, so the count steps aside.
        return JarvisNavigationIcon(systemName: symbol(slot), isCurrent: isInk, count: isEditing ? 0 : waiting)
            .background { if isHeld { heldTile } }
            .scaleEffect(isHeld ? 1.15 : 1)
            .opacity(isFaded ? 0.3 : 1)
            .contentShape(Rectangle())
            .onTapGesture { activate(slot) }
            .gesture(hold(slot))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spoken.map { "\(title), \($0)" } ?? title)
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction { activate(slot) }
            .accessibilityActions {
                if index > 0 { Button("Move left") { move(slot, to: index - 1) } }
                if index < count - 1 { Button("Move right") { move(slot, to: index + 1) } }
                if let pin = slot.pin { Button("Remove from bar") { remove(pin) } }
                if isEditing { Button("Done", action: finish) }
            }
            .accessibilityIdentifier(identifier(slot))
            .overlay(alignment: .topTrailing) {
                if isEditing, !isHeld, let pin = slot.pin { removeBadge(pin, title: title) }
            }
            .offset(x: isHeld ? translation.width : shift, y: isHeld ? translation.height : 0)
            .jarvisMotion(.fast, value: isHeld ? Movement.held : .settled(drop))
            .zIndex(isHeld ? 1 : 0)
    }

    /// Hold an icon: the bar is being arranged and the icon follows the finger in the same gesture. Letting go on the
    /// bar keeps the new order; above it, or a cancelled hold, leaves the order as it was.
    private func hold(_ slot: JarvisNavigationSlot) -> JarvisLiftRecognizer {
        JarvisLiftRecognizer(
            minimumDuration: isEditing ? JarvisShellMetrics.editingHoldDelay : JarvisShellMetrics.liftDelay,
            isEnabled: true,
            onMove: { start, location in
                guard let shell else { return }
                if held == nil {
                    shell.isEditingNavigation = true
                    held = Held(slot: slot, start: start, location: location)
                } else if held?.slot == slot {
                    held?.location = location
                }
            },
            onEnd: { location in
                guard let held, held.slot == slot else { return }
                if let target = drop(held, at: location) { pinsRaw = bar.applying(target, of: slot).raw }
                self.held = nil
            }
        )
    }

    private func activate(_ slot: JarvisNavigationSlot) {
        // While arranging, a tap on an icon, or letting go of the hold that started it, goes nowhere.
        guard !isEditing else { return }
        switch slot {
        case .more: onMore()
        case .page(let destination): onNavigate(destination)
        }
    }

    private func move(_ slot: JarvisNavigationSlot, to index: Int) {
        pinsRaw = bar.moving(slot, to: index).raw
    }

    private func remove(_ destination: JarvisDestination) {
        pinsRaw = bar.removing(destination).raw
    }

    private func finish() {
        held = nil
        shell?.isEditingNavigation = false
    }

    private func title(_ slot: JarvisNavigationSlot) -> String {
        if case .page(let destination) = slot { return destination.localizedTitle(language: language) }
        return "More"
    }

    private func symbol(_ slot: JarvisNavigationSlot) -> String {
        if case .page(let destination) = slot { return JarvisMorePages.icon(destination) }
        return "ellipsis"
    }

    private func identifier(_ slot: JarvisNavigationSlot) -> String {
        guard case .page(let destination) = slot else { return "navigation.more" }
        return slot.pin == nil ? "navigation.\(destination.rawValue)" : "navigation.pin.\(destination.rawValue)"
    }

    /// The tile under a dragged icon, as under the page lifted out of More (`.jv-plift`).
    private var heldTile: some View {
        JarvisFloatingFill(shape: Circle())
            .overlay { Circle().strokeBorder(design.palette.accent.opacity(0.75), lineWidth: 1) }
            .shadow(color: .black.opacity(colorScheme == .dark ? 0.6 : 0.18), radius: 17, y: 18)
    }

    private func removeBadge(_ pin: JarvisDestination, title: String) -> some View {
        let palette = design.palette
        return Button { remove(pin) } label: {
            Circle().fill(palette.surfaceRaised)
                .overlay { Circle().strokeBorder(palette.ink.opacity(0.34), lineWidth: 1) }
                .overlay { Capsule().fill(palette.ink).frame(width: 8, height: 1.5) }
                .frame(width: 18, height: 18)
                .offset(y: 10)
                .frame(width: JarvisShellMetrics.touch, height: JarvisShellMetrics.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The 44 pt target sits up and right of the icon, clear of its centre, so a drag still starts there.
        .offset(x: 14, y: -26)
        .accessibilityLabel("Remove \(title) from bar")
        .accessibilityIdentifier("navigation.remove.\(pin.rawValue)")
        .transition(.scale(scale: 0.5).combined(with: .opacity))
    }

    /// Where the drag will land: a dashed gap in the row, or a ring around the pin it would replace.
    @ViewBuilder private func marker(
        _ incoming: (slot: JarvisNavigationSlot, drop: JarvisNavigationDrop?)?,
        in bar: JarvisNavigationBar, preview: [JarvisNavigationSlot?]
    ) -> some View {
        if let incoming, held != nil || incoming.drop != nil {
            if case .replace(let pin)? = incoming.drop, let index = bar.slots.firstIndex(where: { $0.pin == pin }) {
                Circle().strokeBorder(design.palette.accent, lineWidth: 1.5)
                    .frame(width: JarvisShellMetrics.replaceRing, height: JarvisShellMetrics.replaceRing)
                    .frame(height: JarvisShellMetrics.touch)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .offset(x: row.offset(of: index, among: bar.slots.count))
            } else if let index = preview.firstIndex(where: { $0 == nil || $0 == incoming.slot }) {
                Circle()
                    .strokeBorder(design.palette.accent.opacity(0.7), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    .frame(width: JarvisShellMetrics.touch, height: JarvisShellMetrics.touch)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .offset(x: row.offset(of: index, among: preview.count))
            }
        }
    }

    /// The row's quiet ground while it is arranged, and the drop zone while a page is lifted out of More: solid when
    /// letting go there would put the page on the bar.
    @ViewBuilder private func ground(takesDrop: Bool, count: Int) -> some View {
        let palette = design.palette
        let isLifting = shell?.lifted != nil
        if isLifting || isEditing {
            let width = row.offset(of: count - 1, among: count) * 2 + JarvisShellMetrics.touch
            Capsule()
                .fill(isLifting ? palette.accent.opacity(takesDrop ? 0.18 : 0.06) : palette.fillControl)
                .overlay {
                    Capsule().strokeBorder(
                        isLifting ? palette.accent.opacity(0.7) : palette.line,
                        style: StrokeStyle(lineWidth: 1, dash: isLifting && !takesDrop ? [4, 3] : []))
                }
                .frame(width: width + JarvisShellMetrics.navGroundInset * 2, height: JarvisShellMetrics.touch)
                .frame(maxHeight: .infinity, alignment: .bottom)
                .transition(.opacity)
        }
    }
}

/// One icon of the navigation row. Its count lies over its upper trailing corner and takes no room and no touches, so
/// the slot stays as it is.
private struct JarvisNavigationIcon: View {
    let systemName: String
    let isCurrent: Bool
    let count: Int
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: JarvisShellMetrics.navIcon, weight: .light))
            .foregroundStyle(isCurrent ? design.palette.ink : design.palette.inkFaint)
            .frame(width: JarvisShellMetrics.touch, height: JarvisShellMetrics.touch)
            .contentShape(Rectangle())
            .overlay(alignment: .topLeading) {
                if count > 0 { JarvisCountBadge(count: count).offset(JarvisShellMetrics.navBadge) }
            }
    }
}

/// Everything above the navigation while it is being arranged: a tap there only finishes, so the page, a call's
/// controls or More under it never act on that tap.
struct JarvisNavigationEditCatcher: View {
    let onFinish: () -> Void

    var body: some View {
        Color.clear
            .contentShape(Rectangle())
            .onTapGesture(perform: onFinish)
            .ignoresSafeArea()
            .accessibilityElement()
            .accessibilityLabel("Done arranging the bar")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction(.default, onFinish)
            .accessibilityIdentifier("navigation.edit.done")
    }
}

// MARK: - More

/// The More wheel's accent light: a subtle halo of the accent behind a title, inside the title's own row, faded in by
/// the title's closeness to the selection line, so it follows each title into and out of the line (#2455). Its own
/// view keeps the row's type small.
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
        // One row tall around the title and wide enough for the glow, fading to nothing at the row's edges.
        .mask {
            LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.25),
                                   .init(color: .black, location: 0.75), .init(color: .clear, location: 1)],
                           startPoint: .top, endPoint: .bottom)
                .frame(height: row)
                .padding(.horizontal, -(JarvisWheelEmphasis.lightGlowSpread.width + JarvisWheelEmphasis.lightGlowRadius * 2))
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
/// titles never meet the page's text) and the pages are a wheel as tall as the screen allows with the selection line at the
/// vertical centre of the screen, where the thumb is. The title on the selection line is the biggest and has a soft
/// light in the accent behind it; its neighbours are a step smaller and the rest smaller still, changing smoothly with
/// the scroll (`JarvisWheelEmphasis`). It lists only the pages that are not pinned on the bar
/// (`JarvisMorePages.listed`) and opens on the middle title of those (`JarvisMorePages.opensOn`), whatever page is
/// current; the current page, when listed, has a quiet dot before its title. Settings is the last title. Press More
/// again, tap away from the titles or drag down above them to close it. Hold a title to lift it and drop it into a
/// slot on the navigation to pin it there: it leaves the wheel, and a pin it replaced comes back.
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
    @State private var selected: JarvisDestination? = JarvisMorePages.opensOn(JarvisMorePages.listed(
        UserDefaults.standard.string(forKey: JarvisNavigationPins.storageKey) ?? ""))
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
    @Environment(\.jarvisBackdrop) private var backdrop

    /// The room between the status bar and the navigation, less a clearance at each end.
    private var room: CGFloat {
        navigationTop - topInset - JarvisShellMetrics.wheelTopClearance * 2
    }
    /// As tall as the room allows with the selection line at the screen's vertical centre: twice the distance from
    /// the centre to the nearer of the status bar and the navigation (less their clearance), three rows at least.
    private var wheelHeight: CGFloat {
        let least = topInset + JarvisShellMetrics.wheelTopClearance
        let greatest = navigationTop - JarvisShellMetrics.wheelTopClearance
        let centre = screenHeight > 0 ? min(max(screenHeight / 2, least), greatest) : (least + greatest) / 2
        return max(JarvisShellMetrics.wheelRow * 3, 2 * min(centre - least, greatest - centre))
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

    /// The page behind, dimmed by the page colour (or the chosen backdrop) and blurred. Glass and Frost tune both only
    /// above their floors; Reduce Transparency hides the page.
    @ViewBuilder private var backing: some View {
        let palette = design.palette
        let strength = design.legibleOpacity(JarvisShellMetrics.wheelBacking, floor: JarvisShellMetrics.wheelBackingFloor)
        if reduceTransparency {
            if backdrop.isPersonal { JarvisBackdropLayer() } else { palette.page }
        } else {
            ZStack {
                Rectangle().fill(design.legibleFrostMaterial)
                if backdrop.isPersonal {
                    JarvisBackdropLayer().compositingGroup().opacity(strength)
                } else {
                    palette.page.opacity(strength)
                }
            }
        }
    }

    private var wheel: some View {
        let row = JarvisShellMetrics.wheelRow
        let height = wheelHeight
        let line = selectionY
        let pages = JarvisMorePages.listed(pinsRaw)
        return ScrollViewReader { reader in
            ScrollView(.vertical) {
                LazyVStack(spacing: 0) {
                    ForEach(pages, id: \.self) { destination in
                        self.row(destination, in: pages)
                            .frame(height: row)
                            .id(destination)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            // The wheel now fills the room (#2455): a tap on its empty space, away from the titles, closes More too.
            .background { Color.clear.contentShape(Rectangle()).onTapGesture(perform: onClose) }
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { wheelScreenTop = $0 }
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $selected, anchor: UnitPoint(x: 0.5, y: line / max(1, height)))
            .scrollDisabled(shell?.lifted != nil)
            // The side inset is a content margin of a scroll view that spans the screen, so the accent light's halo
            // is never cut off at the wheel's sides. The first and last titles can reach the selection line.
            .contentMargins(.horizontal, JarvisShellMetrics.wheelInset, for: .scrollContent)
            .contentMargins(.top, line - row / 2, for: .scrollContent)
            .contentMargins(.bottom, max(0, height - line - row / 2), for: .scrollContent)
            // A gentle fade over `wheelFadeRows` rows at each end, to nothing at the wheel's edges.
            .mask {
                let fade = min(0.4, JarvisShellMetrics.wheelFadeRows * row / max(1, height))
                LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black.opacity(0.4), location: fade * 0.5),
                                       .init(color: .black, location: fade), .init(color: .black, location: 1 - fade),
                                       .init(color: .black.opacity(0.4), location: 1 - fade * 0.5),
                                       .init(color: .clear, location: 1)],
                               startPoint: .top, endPoint: .bottom)
            }
            .onAppear {
                reader.scrollTo(JarvisMorePages.opensOn(pages), anchor: UnitPoint(x: 0.5, y: line / max(1, height)))
            }
            // The title on the line stays there; if it went to the bar, the one that moves into its place takes over.
            .onChange(of: pages) { _, pages in
                let kept = selected.flatMap { settled in
                    JarvisWheelStart.keeping(settled, in: pages, of: JarvisMorePages.order) { $0.isNavigable }
                } ?? JarvisMorePages.opensOn(pages)
                selected = kept
                reader.scrollTo(kept, anchor: UnitPoint(x: 0.5, y: line / max(1, height)))
            }
            .accessibilityIdentifier("navigation.wheel")
        }
    }

    private func row(_ destination: JarvisDestination, in pages: [JarvisDestination]) -> some View {
        let palette = design.palette
        let counts = JarvisBadges.shared.figures.counts
        let count = counts.count(on: destination)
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
            // The count has its own room after the title, so it never covers a letter; a long title shrinks instead.
            HStack(spacing: JarvisShellMetrics.wheelCountGap) {
                ZStack(alignment: .leading) {
                    wheelTitle(title)
                        .foregroundStyle(isEnabled ? palette.ink : palette.inkFaint)
                        .overlay(alignment: .leading) {
                            // The current page: a quiet dot in the margin before its title.
                            if isCurrent {
                                Circle()
                                    .fill(palette.inkMuted)
                                    .frame(width: JarvisShellMetrics.wheelCurrentDot,
                                           height: JarvisShellMetrics.wheelCurrentDot)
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
                        : JarvisWheelEmphasis.isWithinLightReach(destination, of: selected, in: pages)) {
                        JarvisWheelLight(color: palette.accent, strength: light, isStatic: isStatic,
                                         isSettled: isSettled, selection: line, row: row)
                    }
                }
                if count > 0 { JarvisCountBadge(count: count) }
            }
            if let note {
                Text(note)
                    .font(JarvisFont.font(size: 12.5))
                    .foregroundStyle(palette.inkFaint)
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
        .accessibilityLabel(
            [title, counts.spoken(on: destination), note].compactMap { $0 }.joined(separator: ", ")
                + (isCurrent ? ", current page" : ""))
        .accessibilityAddTraits(isCurrent ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction { if isEnabled { onNavigate(destination) } }
        .accessibilityActions { if isEnabled { pinActions(destination) } }
        .accessibilityIdentifier("navigation.\(destination.rawValue)")
    }

    /// VoiceOver's way to pin: before More while a pin is free, else in place of the pin it names.
    @ViewBuilder private func pinActions(_ destination: JarvisDestination) -> some View {
        let bar = JarvisNavigationPins.bar(pinsRaw)
        if bar.isFull {
            ForEach(bar.pins, id: \.self) { pin in
                Button("Replace \(JarvisMorePages.title(pin, language: language)) on the bar") {
                    pinsRaw = bar.replacing(pin, with: destination).raw
                }
            }
        } else {
            Button("Pin to bar") { pinsRaw = bar.pinning(destination).raw }
        }
    }

    private func wheelTitle(_ title: String) -> some View {
        Text(title)
            .font(JarvisFont.font(size: JarvisShellMetrics.wheelTitle, weight: .semibold, relativeTo: .largeTitle))
            .tracking(JarvisShellMetrics.wheelTitle * -0.02)
            .lineLimit(1)
            .minimumScaleFactor(JarvisShellMetrics.wheelTitleFit)
    }

    /// Hold a title (380 ms), then drag: it lifts as a tile and shrinks to the page's icon on the way down. On the
    /// navigation it drops into the slot the bar shows, or replaces the pin under it when both are taken; anywhere
    /// else it goes back. A UIKit long press (`JarvisLiftRecognizer`), not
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
            },
            onEnd: { location in
                liftEndedAt = Date()
                // The same drop the bar previews, from the finger's own end; a cancel (nil) only puts the lift back.
                if let shell {
                    let bar = JarvisNavigationPins.bar(pinsRaw)
                    let slot = JarvisNavigationSlot.page(destination)
                    let row = JarvisShellMetrics.navRow(shell.navigationRow)
                    if let target = bar.drop(slot, at: location, in: row) {
                        pinsRaw = bar.applying(target, of: slot).raw
                    }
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
            JarvisFloatingFill(shape: shape)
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

/// The fade behind the navigation's icons (#2455): the page colour, fully clear at the top edge of the navigation row,
/// rising over `fade` to `backdropControls` behind the icons and on to `backdropBottom` at the bottom edge of the
/// screen. One colour at changing opacity: no colour gradient, no line along its top and no solid band or strip. Glass
/// tunes it only above the floors; Reduce Transparency makes it solid behind the icons. Under a chosen colour or
/// picture the same fade reveals that backdrop, aligned with the page, so no page-coloured band covers it.
struct JarvisBottomBackdrop: View {
    /// The height of the fade from clear to the controls' strength, at the top.
    var fade: CGFloat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisBackdrop) private var backdrop
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let page = design.palette.page
        let controls = reduceTransparency ? 1 : design.legibleOpacity(
            JarvisShellMetrics.backdropControls, floor: JarvisShellMetrics.backdropControlsFloor)
        let bottom = reduceTransparency ? 1 : design.legibleOpacity(
            JarvisShellMetrics.backdropBottom, floor: JarvisShellMetrics.backdropBottomFloor)
        GeometryReader { proxy in
            let lead = min(1, fade / max(1, proxy.size.height))
            if backdrop.isPersonal {
                JarvisBackdropLayer()
                    .compositingGroup()
                    .mask { Self.gradient(.black, lead: lead, controls: controls, bottom: bottom) }
            } else {
                Self.gradient(page, lead: lead, controls: controls, bottom: bottom)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// An eased rise: slow out of the clear top, so no edge shows where the fade starts.
    private static func gradient(_ color: Color, lead: CGFloat, controls: Double, bottom: Double) -> LinearGradient {
        LinearGradient(stops: [
            .init(color: color.opacity(0), location: 0),
            .init(color: color.opacity(controls * 0.18), location: lead * 0.4),
            .init(color: color.opacity(controls * 0.6), location: lead * 0.75),
            .init(color: color.opacity(controls), location: lead),
            .init(color: color.opacity(bottom), location: 1),
        ], startPoint: .top, endPoint: .bottom)
    }
}

// MARK: - Top backdrop

/// The top mirror of `JarvisBottomBackdrop` for Chat's header and Synapse stage (#2858): the Frost blur and the page,
/// strongest at the top and easing to nothing over `fade`, so the transcript runs behind both with no edge and no
/// bleed. `height` runs from the view's top and the status bar above it is covered too. Glass and Frost tune it,
/// Reduce Transparency makes it solid, and over a chosen colour or picture it shows that backdrop aligned with the page.
struct JarvisTopBackdrop: View {
    var height: CGFloat
    var fade: CGFloat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisBackdrop) private var backdrop
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    /// The mask's strength where the content ends and the fade tail begins.
    private static let edge = 0.85

    var body: some View {
        GeometryReader { proxy in
            let frame = proxy.frame(in: .global)
            let top = max(0, frame.minY)
            ground(window: CGPoint(x: frame.minX, y: 0))
                .frame(height: top + height + fade)
                .mask { easing(solid: top + height) }
                .offset(y: -top)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    @ViewBuilder private func ground(window: CGPoint) -> some View {
        if reduceTransparency {
            if backdrop.isPersonal { JarvisBackdropLayer(windowOrigin: window) } else { design.palette.page }
        } else {
            let strength = design.legibleOpacity(
                JarvisShellMetrics.headerBackdrop, floor: JarvisShellMetrics.headerBackdropFloor)
            ZStack {
                if let frost = design.frostMaterial { Rectangle().fill(frost.material).opacity(frost.opacity) }
                if backdrop.isPersonal {
                    JarvisBackdropLayer(windowOrigin: window).compositingGroup().opacity(strength)
                } else {
                    design.palette.page.opacity(strength)
                }
            }
        }
    }

    private func easing(solid: CGFloat) -> some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [.black, .black.opacity(Self.edge)], startPoint: .top, endPoint: .bottom)
                .frame(height: max(0, solid))
            LinearGradient(stops: [
                .init(color: .black.opacity(Self.edge), location: 0),
                .init(color: .black.opacity(Self.edge * 0.6), location: 0.4),
                .init(color: .black.opacity(Self.edge * 0.2), location: 0.75),
                .init(color: .black.opacity(0), location: 1),
            ], startPoint: .top, endPoint: .bottom)
        }
    }
}

/// Puts `footer` at the bottom of the page as floating controls over the page (#2455): the page is not dimmed above
/// the navigation row, so each control's own surface (`JarvisFloatingSurface`, `JarvisDockSurface`) keeps it readable
/// over any content. The page's content scrolls on under the footer.
struct JarvisFloatingFooter<Footer: View>: ViewModifier {
    let footer: Footer

    func body(content: Content) -> some View {
        content.safeAreaInset(edge: .bottom, spacing: 0) { VStack(spacing: 0) { footer } }
    }
}

extension View {
    /// Floating controls at the bottom of the page, on their own surfaces; see `JarvisFloatingFooter`.
    func jarvisFloatingFooter<Footer: View>(@ViewBuilder _ footer: () -> Footer) -> some View {
        modifier(JarvisFloatingFooter(footer: footer()))
    }
}

// MARK: - Floating bar

/// The floating bar at the bottom of a page (`.jv-pfl`): 46 pt, round ends, surface-raised letting the page
/// through and blurred (over a personal backdrop the card's mix instead, `JarvisFloatingFill`), a strong inset ring
/// and the float shadow. It holds the page's tabs or actions, then a
/// separator and Search. `isHug` centres a bar that only holds a few items. Search turns the bar into the field.
struct JarvisFloatingBar<Content: View>: View {
    var isHug = false
    var hasContent = true
    var showsSearch = true
    let content: Content
    @Environment(\.jarvisShell) private var shell
    @Environment(\.jarvisSearchPlacement) private var placement

    init(isHug: Bool = false, hasContent: Bool = true, showsSearch: Bool = true, @ViewBuilder content: () -> Content) {
        self.isHug = isHug
        self.hasContent = hasContent
        self.showsSearch = showsSearch
        self.content = content()
    }

    private var hasSearch: Bool { showsSearch && placement == .bar && shell != nil }

    var body: some View {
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
    /// A small caret after the icon for a button that opens a list.
    var showsDisclosure = false
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        Button(action: action) {
            HStack(spacing: 5) {
                if let systemImage {
                    Image(systemName: systemImage).font(.system(size: 15, weight: .regular)).foregroundStyle(palette.inkMuted)
                }
                if showsDisclosure {
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(palette.inkFaint)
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
    /// Spoken name when it differs from the visible title, so an icon-only menu still says what it holds.
    var accessibilityTitle: String?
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
        .accessibilityLabel(accessibilityTitle ?? title)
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
