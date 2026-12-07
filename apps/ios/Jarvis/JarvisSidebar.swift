import JarvisCore
import SwiftUI
import UIKit

enum JarvisSidebarMetrics {
    static let sidebarWidthFraction: CGFloat = 0.74
    static let sidebarMaximumWidth: CGFloat = 320
    static let sidebarGestureMinimumDistance: CGFloat = 8
    static let sidebarOpenThreshold: CGFloat = 0.5
    static let sidebarCloseThreshold: CGFloat = 0.3
    static let sidebarBrandFontSize: CGFloat = 22
    /// Blur on the front page when the sidebar is fully open; it grows with the swipe.
    static let sidebarPageBlurRadius: CGFloat = 8
    static let sidebarSettingsButtonSize: CGFloat = 44
    static let sidebarHeaderLeadingInset: CGFloat = 26
    static let sidebarHeaderTrailingInset: CGFloat = 10
    static let sidebarHeaderRuleInset: CGFloat = 12
    static let sidebarHeaderRuleVerticalInset: CGFloat = 8
    static let sidebarHeaderRuleHeight: CGFloat = 0.5
    static let sidebarRowHeight: CGFloat = 52
    static let sidebarRowSpacing: CGFloat = 2
    static let sidebarRowLabelSpacing: CGFloat = 14
    static let sidebarHorizontalInset: CGFloat = 26
    static let sidebarVerticalInset: CGFloat = 16
    static let sidebarIconSize: CGFloat = 21
    static let sidebarIconColumnWidth: CGFloat = 25
    static let sidebarSpringResponse: CGFloat = 0.36
    static let sidebarSpringDamping: CGFloat = 0.88
    static let screenDimOpacity: CGFloat = 0.12
}

/// Reveal container at the app root: the drawer sits behind the page and the page slides sideways to
/// uncover it. It renders from the root-owned navigation model only (committed state plus the transient
/// swipe progress), so no screen, sheet, or voice state can leave the page offset or a tap-catcher behind.
struct JarvisSidebarReveal<Page: View>: View {
    @EnvironmentObject private var navigation: JarvisNavigationModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @GestureState private var isDraggingClosed = false
    @GestureState private var isDraggingOpen = false
    @State private var voiceWindowBand: ClosedRange<CGFloat>?
    private let isEnabled: Bool
    private let page: Page

    /// `isEnabled` is false while the sign-in or privacy gate covers the app: the drawer and edge strip are inert.
    init(isEnabled: Bool = true, @ViewBuilder page: () -> Page) {
        self.isEnabled = isEnabled
        self.page = page()
    }

    /// No animation while a finger is down (the offset must track it exactly); a spring on release,
    /// starting from the presented progress.
    private var animation: Animation? {
        reduceMotion || navigation.dragProgress != nil ? nil : .spring(
            response: JarvisSidebarMetrics.sidebarSpringResponse,
            dampingFraction: JarvisSidebarMetrics.sidebarSpringDamping
        )
    }

    // Translation is read in the global space: the views these gestures sit on move with the page,
    // so a local space would feed the page offset back into the drag and make it jump.
    private func closeSwipe(drawerWidth: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: JarvisSidebarMetrics.sidebarGestureMinimumDistance, coordinateSpace: .global)
            .updating($isDraggingClosed) { _, state, _ in state = true }
            .onChanged { value in
                guard abs(value.translation.width) >= abs(value.translation.height) || navigation.dragProgress != nil
                else { return }
                navigation.updateDrag(progress: 1 - Double(value.translation.width / max(drawerWidth, 1)))
            }
            .onEnded { value in
                guard JarvisSidebarGesturePolicy.shouldClose(
                    translationX: Double(value.translation.width),
                    translationY: Double(value.translation.height),
                    velocityX: Double(value.velocity.width),
                    drawerWidth: Double(drawerWidth),
                    closeThreshold: Double(JarvisSidebarMetrics.sidebarCloseThreshold)
                ) else {
                    navigation.cancelDrag()
                    return
                }
                navigation.closeSidebar()
            }
    }

    private func openSwipe(drawerWidth: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: JarvisSidebarMetrics.sidebarGestureMinimumDistance, coordinateSpace: .global)
            .updating($isDraggingOpen) { _, state, _ in state = true }
            .onChanged { value in
                guard scenePhase == .active, !navigation.isSidebarOpen,
                      abs(value.translation.width) >= abs(value.translation.height) || navigation.dragProgress != nil
                else { return }
                navigation.updateDrag(progress: -Double(value.translation.width / max(drawerWidth, 1)))
            }
            .onEnded { value in
                guard scenePhase == .active, !navigation.isSidebarOpen,
                      JarvisSidebarGesturePolicy.shouldOpen(
                        translationX: Double(value.translation.width),
                        translationY: Double(value.translation.height),
                        velocityX: Double(value.velocity.width),
                        drawerWidth: Double(drawerWidth),
                        openThreshold: Double(JarvisSidebarMetrics.sidebarOpenThreshold)
                      ) else {
                    navigation.cancelDrag()
                    return
                }
                navigation.openSidebar()
            }
    }

    var body: some View {
        GeometryReader { geometry in
            let drawerWidth = min(
                geometry.size.width * JarvisSidebarMetrics.sidebarWidthFraction,
                JarvisSidebarMetrics.sidebarMaximumWidth
            )
            let progress = isEnabled ? CGFloat(navigation.revealProgress) : 0
            ZStack(alignment: .trailing) {
                page
                    .frame(width: geometry.size.width, height: geometry.size.height)
                    .allowsHitTesting(progress == 0)
                    .blur(radius: JarvisSidebarMetrics.sidebarPageBlurRadius * progress)
                    .overlay {
                        if progress > 0 {
                            Color.clear
                                .contentShape(Rectangle())
                                .onTapGesture { navigation.closeSidebar() }
                                .gesture(closeSwipe(drawerWidth: drawerWidth))
                                .accessibilityHidden(true)
                        }
                    }
                    .shadow(color: .black.opacity(JarvisSidebarMetrics.screenDimOpacity * Double(progress)), radius: 14)
                    .offset(x: -drawerWidth * progress)

                // Above the page in z-order and clipped to the strip the page has uncovered: the drawer looks
                // revealed, yet no page layer can sit over its rows and swallow their taps.
                if progress > 0 {
                    JarvisSidebar(
                        currentDestination: navigation.currentDestination,
                        safeAreaInsets: ContentView.resolvedSafeAreaInsets(fallback: geometry.safeAreaInsets),
                        onNavigate: { navigation.navigate(to: $0) }
                    )
                    .frame(width: drawerWidth, height: geometry.size.height)
                    .background { JarvisScreenBackground() }
                    .frame(width: drawerWidth * progress, height: geometry.size.height, alignment: .trailing)
                    .clipped()
                }

                // Keep the opening recognizer on a stationary sibling as the page moves under the finger.
                let height = geometry.size.height
                let band = navigation.currentDestination == .voice ? voiceWindowBand : nil
                let top = min(height, max(0, band?.lowerBound ?? height))
                let bottom = min(height, max(0, band?.upperBound ?? height))
                let width = CGFloat(JarvisSidebarGesturePolicy.edgeWidth)
                Color.clear
                    .frame(width: width, height: height)
                    .contentShape(Path { path in
                        path.addRect(CGRect(x: 0, y: 0, width: width, height: top))
                        path.addRect(CGRect(x: 0, y: bottom, width: width, height: height - bottom))
                    })
                    .highPriorityGesture(openSwipe(drawerWidth: drawerWidth))
                    .allowsHitTesting(isEnabled && !navigation.isSidebarOpen)
                    .accessibilityHidden(true)
            }
            .frame(width: geometry.size.width, height: geometry.size.height, alignment: .trailing)
            .coordinateSpace(name: VoiceWindowBand.coordinateSpace)
            .onPreferenceChange(VoiceWindowBand.self) { voiceWindowBand = $0 }
            .jarvisAnimation(animation, value: progress)
            .onChange(of: isDraggingClosed) { _, dragging in
                if !dragging { navigation.cancelDrag() }
            }
            .onChange(of: isDraggingOpen) { _, dragging in
                if !dragging { navigation.cancelDrag() }
            }
        }
        .ignoresSafeArea(.container)
    }
}

struct JarvisSidebar: View {
    @EnvironmentObject private var navigation: JarvisNavigationModel
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .body) private var sidebarIconFrameWidth: CGFloat = JarvisSidebarMetrics.sidebarIconColumnWidth
    @FocusState private var focusedDestination: JarvisDestination?
    @FocusState private var settingsFocused: Bool
    @State private var hoveredDestination: JarvisDestination?
    @State private var settingsHovered = false
    let currentDestination: JarvisDestination
    let safeAreaInsets: EdgeInsets
    let onNavigate: (JarvisDestination) -> Void

    private var language: JarvisAppLanguage {
        .default
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Jarvis")
                    .jarvisThemeFont(points: JarvisSidebarMetrics.sidebarBrandFontSize, weight: .bold)
                    .foregroundStyle(JarvisTextTone.primary.style)
                Spacer()
                Button {
                    onNavigate(.settings)
                } label: {
                    Image(systemName: JarvisDestination.settings.symbolName)
                        .jarvisThemeFont(points: JarvisSidebarMetrics.sidebarIconSize)
                        .foregroundStyle(JarvisPalette.shared.primaryColor)
                        .frame(
                            width: JarvisSidebarMetrics.sidebarSettingsButtonSize,
                            height: JarvisSidebarMetrics.sidebarSettingsButtonSize
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(JarvisPressableRowButtonStyle())
                .accessibilityLabel(JarvisDestination.settings.localizedTitle(language: language))
                .accessibilityIdentifier("navigation.settings")
                .focused($settingsFocused)
                .onHover { settingsHovered = $0 }
            }
            .padding(.leading, JarvisSidebarMetrics.sidebarHeaderLeadingInset)
            .padding(.trailing, JarvisSidebarMetrics.sidebarHeaderTrailingInset)

            Rectangle()
                .fill(Color(uiColor: .separator))
                .frame(height: JarvisSidebarMetrics.sidebarHeaderRuleHeight)
                .padding(.horizontal, JarvisSidebarMetrics.sidebarHeaderRuleInset)
                .padding(.vertical, JarvisSidebarMetrics.sidebarHeaderRuleVerticalInset)

            GeometryReader { scrollGeometry in
                ScrollView {
                    VStack(spacing: JarvisSidebarMetrics.sidebarRowSpacing) {
                        ForEach(JarvisDestination.sidebarItems) { destination in
                            sidebarRow(destination)
                        }
                    }
                    .frame(
                        maxWidth: .infinity,
                        minHeight: scrollGeometry.size.height,
                        alignment: .center
                    )
                    .padding(.horizontal, JarvisSidebarMetrics.sidebarHorizontalInset)
                }
                .scrollIndicators(.hidden)
            }
            .padding(.bottom, safeAreaInsets.bottom + JarvisSidebarMetrics.sidebarVerticalInset)
        }
        .padding(.top, safeAreaInsets.top + JarvisSidebarMetrics.sidebarVerticalInset)
        .background(JarvisGlassSurface())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("navigation.sidebar")
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(named: Text(JarvisNotesLocalization.string(.closeSidebar, language: language))) {
            navigation.closeSidebar()
        }
        .environment(\.locale, language.locale)
    }

    private func sidebarRow(_ destination: JarvisDestination) -> some View {
        let isSelected = currentDestination == destination
        let isHighlighted = isSelected
            || focusedDestination == destination
            || hoveredDestination == destination
        return Button {
            onNavigate(destination)
        } label: {
            HStack(spacing: JarvisSidebarMetrics.sidebarRowLabelSpacing) {
                Image(systemName: destination.symbolName)
                    .jarvisThemeFont(points: JarvisSidebarMetrics.sidebarIconSize)
                    .foregroundStyle(destination.isNavigable ? JarvisPalette.shared.primaryColor : Color.secondary)
                    .frame(width: sidebarIconFrameWidth)
                Text(destination.localizedTitle(language: language))
                    .font(.body.weight(isHighlighted ? .semibold : .regular))
                Spacer(minLength: 0)
                if !destination.isNavigable {
                    Text(JarvisNotesLocalization.string(.later, language: language))
                        .font(.caption)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
            .frame(maxWidth: .infinity, minHeight: JarvisSidebarMetrics.sidebarRowHeight)
            .foregroundStyle(rowColor(for: destination, selected: isHighlighted))
        }
        .buttonStyle(JarvisPressableRowButtonStyle())
        .disabled(!destination.isNavigable)
        .accessibilityIdentifier("navigation.\(destination.rawValue)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .focused($focusedDestination, equals: destination)
        .onHover { hoveredDestination = $0 ? destination : nil }
    }

    private func rowColor(for destination: JarvisDestination, selected: Bool) -> Color {
        guard destination.isNavigable else { return .secondary }
        return selected ? JarvisPalette.shared.primaryColor : Color.primary
    }
}
