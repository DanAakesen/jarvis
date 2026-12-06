import JarvisCore
import SwiftUI
import UIKit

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
            response: JarvisDesignTokens.sidebarSpringResponse,
            dampingFraction: JarvisDesignTokens.sidebarSpringDamping
        )
    }

    // Translation is read in the global space: the views these gestures sit on move with the page,
    // so a local space would feed the page offset back into the drag and make it jump.
    private func closeSwipe(drawerWidth: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: JarvisDesignTokens.sidebarGestureMinimumDistance, coordinateSpace: .global)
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
                    closeThreshold: Double(JarvisDesignTokens.sidebarCloseThreshold)
                ) else {
                    navigation.cancelDrag()
                    return
                }
                navigation.closeSidebar()
            }
    }

    private func openSwipe(drawerWidth: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: JarvisDesignTokens.sidebarGestureMinimumDistance, coordinateSpace: .global)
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
                        openThreshold: Double(JarvisDesignTokens.sidebarOpenThreshold)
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
                geometry.size.width * JarvisDesignTokens.sidebarWidthFraction,
                JarvisDesignTokens.sidebarMaximumWidth
            )
            let progress = isEnabled ? CGFloat(navigation.revealProgress) : 0
            ZStack(alignment: .trailing) {
                page
                    .frame(width: geometry.size.width, height: geometry.size.height)
                    .allowsHitTesting(progress == 0)
                    .blur(radius: JarvisDesignTokens.sidebarPageBlurRadius * progress)
                    .overlay {
                        if progress > 0 {
                            Color.clear
                                .contentShape(Rectangle())
                                .onTapGesture { navigation.closeSidebar() }
                                .gesture(closeSwipe(drawerWidth: drawerWidth))
                                .accessibilityHidden(true)
                        }
                    }
                    .shadow(color: .black.opacity(JarvisDesignTokens.screenDimOpacity * Double(progress)), radius: 14)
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
                let width = JarvisDesignTokens.sidebarEdgeGestureWidth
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
                    .font(.system(size: JarvisDesignTokens.sidebarBrandFontSize, weight: .bold))
                    .foregroundStyle(JarvisTextTone.primary.style)
                Spacer()
                Button {
                    onNavigate(.settings)
                } label: {
                    Image(systemName: JarvisDestination.settings.symbolName)
                        .font(.system(size: JarvisDesignTokens.sidebarIconSize))
                        .foregroundStyle(JarvisDesignTokens.primaryAccent)
                        .frame(
                            width: JarvisDesignTokens.sidebarSettingsButtonSize,
                            height: JarvisDesignTokens.sidebarSettingsButtonSize
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(JarvisPressableRowButtonStyle())
                .accessibilityLabel(JarvisDestination.settings.localizedTitle(language: language))
                .accessibilityIdentifier("navigation.settings")
                .focused($settingsFocused)
                .onHover { settingsHovered = $0 }
            }
            .padding(.leading, JarvisDesignTokens.sidebarHeaderLeadingInset)
            .padding(.trailing, JarvisDesignTokens.sidebarHeaderTrailingInset)

            Rectangle()
                .fill(Color(uiColor: .separator))
                .frame(height: JarvisDesignTokens.sidebarHeaderRuleHeight)
                .padding(.horizontal, JarvisDesignTokens.sidebarHeaderRuleInset)
                .padding(.vertical, JarvisDesignTokens.sidebarHeaderRuleVerticalInset)

            GeometryReader { scrollGeometry in
                ScrollView {
                    VStack(spacing: JarvisDesignTokens.sidebarRowSpacing) {
                        ForEach(JarvisDestination.sidebarItems) { destination in
                            sidebarRow(destination)
                        }
                    }
                    .frame(
                        maxWidth: .infinity,
                        minHeight: scrollGeometry.size.height,
                        alignment: .center
                    )
                    .padding(.horizontal, JarvisDesignTokens.sidebarHorizontalInset)
                }
                .scrollIndicators(.hidden)
            }
            .padding(.bottom, safeAreaInsets.bottom + JarvisDesignTokens.sidebarVerticalInset)
        }
        .padding(.top, safeAreaInsets.top + JarvisDesignTokens.sidebarVerticalInset)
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
            HStack(spacing: JarvisDesignTokens.sidebarRowLabelSpacing) {
                Image(systemName: destination.symbolName)
                    .font(.system(size: JarvisDesignTokens.sidebarIconSize))
                    .foregroundStyle(destination.isNavigable ? JarvisDesignTokens.primaryAccent : Color.secondary)
                    .frame(width: JarvisDesignTokens.sidebarIconColumnWidth)
                Text(destination.localizedTitle(language: language))
                    .font(.body.weight(isHighlighted ? .semibold : .regular))
                Spacer(minLength: 0)
                if !destination.isNavigable {
                    Text(JarvisNotesLocalization.string(.later, language: language))
                        .font(.caption)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
            .frame(maxWidth: .infinity, minHeight: JarvisDesignTokens.sidebarRowHeight)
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
        return selected ? JarvisDesignTokens.primaryAccent : Color.primary
    }
}
