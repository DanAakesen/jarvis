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
    /// The page fades out behind the navigation over this height.
    static let navFade: CGFloat = 30
    static let maximumPins = 2
    static let wheelHeight: CGFloat = 312
    static let wheelRow: CGFloat = 44
    static let wheelTitle: CGFloat = 30
    static let liftDelay = 0.38
    static let unpinDelay = 0.42
    static let floatingBarHeight: CGFloat = 46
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

private struct JarvisFloatingBarOpaqueKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// A page whose rows scroll under its floating bar and search field sets this so the surface is solid and
    /// nothing behind it can be read. The default keeps the card's blurred surface.
    var jarvisFloatingBarOpaque: Bool {
        get { self[JarvisFloatingBarOpaqueKey.self] }
        set { self[JarvisFloatingBarOpaqueKey.self] = newValue }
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

/// The pages in More, in the design's order: the daily pages in the middle where the wheel opens (on Notes),
/// Status, Usage and Banking at the ends. Settings is the gear, not a title.
enum JarvisMorePages {
    static let order: [JarvisDestination] = [
        .status, .proactive, .calendar, .notes, .health, .softwareFactory, .usage, .banking,
    ]
    static let opensOn: JarvisDestination = .notes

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
            LinearGradient(stops: [.init(color: palette.page.opacity(0), location: 0),
                                   .init(color: palette.page, location: 0.55)],
                           startPoint: .top, endPoint: .bottom)
                .padding(.top, -JarvisShellMetrics.navFade)
                .padding(.bottom, -bottomInset)
                .allowsHitTesting(false)
        }
        .padding(.bottom, bottomInset)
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

/// More (ScreenPhoneApp): no card; the page behind blurs and the other pages are a wheel of titles in the lower part
/// of the screen. The title in the middle is the biggest; the others get smaller and fainter. It opens on Notes.
/// The gear at the top right, level with the grabber, opens Settings. Drag the top down, or press More again, to
/// close it. Hold a title to lift it and drop it on the navigation to pin it there.
struct JarvisMoreSheet: View {
    let language: JarvisAppLanguage
    /// The top of the navigation row in this view's coordinates: dropping below it pins.
    let navigationTop: CGFloat
    let onNavigate: (JarvisDestination) -> Void
    let onSettings: () -> Void
    let onClose: () -> Void
    @AppStorage(JarvisNavigationPins.storageKey) private var pinsRaw = ""
    @State private var dragDown: CGFloat = 0
    /// When the last lift ended. A row's tap is ignored while a title is lifted and just after, so releasing a held
    /// title never also opens its page, whichever of the two gestures hears the finger leave first.
    @State private var liftEndedAt = Date.distantPast
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisShell) private var shell
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let palette = design.palette
        VStack(spacing: 0) {
            Spacer(minLength: 0)
            ZStack {
                Capsule().fill(palette.lineStrong).frame(width: 36, height: 4)
                HStack {
                    Spacer()
                    Button(action: onSettings) {
                        Image(systemName: "gearshape")
                            .font(.system(size: 22, weight: .regular))
                            .foregroundStyle(palette.inkFaint)
                            .frame(width: JarvisShellMetrics.touch, height: JarvisShellMetrics.touch)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(JarvisDestination.settings.localizedTitle(language: language))
                    .accessibilityIdentifier("navigation.settings")
                    .padding(.trailing, -14)
                }
            }
            .frame(height: 36)
            .padding(.bottom, 14)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: JarvisSidebarMetrics.sidebarGestureMinimumDistance)
                .onChanged { dragDown = max(0, $0.translation.height) }
                .onEnded { value in
                    if value.translation.height > 80 || value.predictedEndTranslation.height > 160 { onClose() }
                    dragDown = 0
                })
            wheel
        }
        .padding(.horizontal, 28)
        .padding(.bottom, JarvisShellMetrics.navHeight + 18)
        .offset(y: dragDown)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            ZStack {
                JarvisFrostFill(shape: Rectangle())
                design.floating(palette.page, opacity: 0.8)
            }
            .ignoresSafeArea()
            .onTapGesture(perform: onClose)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape, onClose)
        .accessibilityIdentifier("navigation.moreSheet")
        .onDisappear { resetLift() }
    }

    private var wheel: some View {
        ScrollViewReader { reader in
            ScrollView(.vertical) {
                LazyVStack(spacing: 0) {
                    ForEach(JarvisMorePages.order, id: \.self) { destination in
                        row(destination)
                            .frame(height: JarvisShellMetrics.wheelRow)
                            .id(destination)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .scrollTargetBehavior(.viewAligned)
            .scrollDisabled(shell?.lifted != nil)
            .contentMargins(.vertical, (JarvisShellMetrics.wheelHeight - JarvisShellMetrics.wheelRow) / 2,
                            for: .scrollContent)
            .frame(height: JarvisShellMetrics.wheelHeight)
            .mask(LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.2),
                                         .init(color: .black, location: 0.8), .init(color: .clear, location: 1)],
                                 startPoint: .top, endPoint: .bottom))
            .onAppear { reader.scrollTo(JarvisMorePages.opensOn, anchor: .center) }
        }
    }

    private func row(_ destination: JarvisDestination) -> some View {
        let palette = design.palette
        let note = JarvisMorePages.note(destination)
        let isEnabled = destination.isNavigable
        let isHeld = shell?.lifted == destination
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(JarvisMorePages.title(destination, language: language))
                .font(JarvisFont.font(size: JarvisShellMetrics.wheelTitle, weight: .semibold, relativeTo: .largeTitle))
                .tracking(JarvisShellMetrics.wheelTitle * -0.02)
                .foregroundStyle(isEnabled ? palette.ink : palette.inkFaint)
                .lineLimit(1)
            if let note {
                Text(note.text)
                    .font(JarvisFont.font(size: 12.5))
                    .foregroundStyle(note.isAccent ? palette.accentInk : palette.inkFaint)
            }
        }
        .opacity(isHeld ? 0.18 : 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .visualEffect { content, proxy in
            // How far this row's centre is from the middle of the visible wheel, from 0 (middle) to 1 (an end).
            let visible = proxy.bounds(of: .scrollView) ?? CGRect(origin: .zero, size: proxy.size)
            let half = max(1, visible.height / 2)
            let distance = min(1, abs(visible.midY - proxy.size.height / 2) / half)
            return content
                .scaleEffect(1 - 0.52 * distance, anchor: .leading)
                .opacity(1 - 0.72 * distance)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            guard isEnabled, shell?.lifted == nil, Date().timeIntervalSince(liftEndedAt) > 0.5 else { return }
            onNavigate(destination)
        }
        .gesture(lift(destination, isEnabled: isEnabled))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisMorePages.title(destination, language: language)
            + (note.map { ", " + $0.text } ?? ""))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { if isEnabled { onNavigate(destination) } }
        .accessibilityAction(named: "Pin to bar") { if isEnabled { pinsRaw = JarvisNavigationPins.adding(destination, to: pinsRaw) } }
        .accessibilityIdentifier("navigation.\(destination.rawValue)")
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

/// The floating bar's surface, shared with the search bar it turns into.
struct JarvisFloatingBarChrome: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.jarvisFloatingBarOpaque) private var isOpaque

    var body: some View {
        let palette = design.palette
        ZStack {
            if isOpaque { Capsule().fill(palette.surfaceRaised) } else { JarvisFrostFill(shape: Capsule()) }
        }
            .overlay { Capsule().fill(isOpaque ? Color.clear : design.floating(palette.surfaceRaised, opacity: 0.84)) }
            .overlay { Capsule().strokeBorder(palette.lineStrong, lineWidth: 1) }
            .shadow(color: .black.opacity(colorScheme == .dark ? 0.75 : 0.18), radius: 14, y: 14)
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
/// selected one is fill-selected with a hairline ring and semibold ink. They scroll when they do not fit.
struct JarvisFloatingBarTabs<Tag: Hashable>: View {
    let title: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    var isHug = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        ScrollView(.horizontal) {
            HStack(spacing: 2) {
                ForEach(Array(items.enumerated()), id: \.element.tag) { index, item in
                    let isSelected = item.tag == selection
                    Button { selection = item.tag } label: {
                        Text(item.title)
                            .font(JarvisFont.font(size: 13, weight: isSelected ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.ink : palette.inkMuted)
                            .padding(.horizontal, isHug ? 14 : 11)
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
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .fixedSize(horizontal: isHug, vertical: false)
        .clipShape(Capsule())
        .jarvisMotion(.fast, value: selection)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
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

/// Search in the header of Home and Chat, which have no floating bar: the one accepted control at the top.
struct JarvisHeaderSearchButton: View {
    @Environment(\.jarvisShell) private var shell

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        if let shell {
            let palette = design.palette
            Button { shell.presentSearch() } label: {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.accentInk)
                    .frame(width: 28, height: 28)
                    .background(palette.accentSoft, in: RoundedRectangle(cornerRadius: theme.radius.scaled(7), style: .continuous))
                    .frame(width: JarvisShellMetrics.touch, height: JarvisShellMetrics.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search")
            .accessibilityIdentifier("search.open")
        }
    }
}
