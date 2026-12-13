import JarvisCore
import SwiftUI

/// The quick actions the + on Home offers (#2523), in their fixed order. Each opens the screen or sheet that already
/// exists for it on its own page, which clears the request once it has acted on it or when it is left. Log weight is
/// not offered: the iPhone has no screen for entering a weight.
enum JarvisQuickAction: String, CaseIterable, Identifiable {
    case newTask, newNote, newEvent, logMeal, scanMeal, logWorkout

    var id: String { rawValue }

    var title: String {
        switch self {
        case .newTask: "New task"
        case .newNote: "New note"
        case .newEvent: "New event"
        case .logMeal: "Log meal"
        case .scanMeal: "Scan meal"
        case .logWorkout: "Log workout"
        }
    }

    var systemImage: String {
        switch self {
        case .newTask: "checklist"
        case .newNote: "square.and.pencil"
        case .newEvent: "calendar.badge.plus"
        case .logMeal: "fork.knife"
        case .scanMeal: "camera"
        case .logWorkout: "figure.run"
        }
    }
}

/// The + above Dictate on Home: the composer's round button on the same glass as Dictate, opening the quick actions in
/// the plus menu's popover, upwards from the button, so the button and the list stay within reach.
struct JarvisQuickActionsButton: View {
    var isDisabled = false
    let onAction: (JarvisQuickAction) -> Void

    @Environment(\.jarvisDesign) private var design
    @State private var isOpen = false

    var body: some View {
        JarvisComposerIconButton(
            title: "Quick actions",
            systemImage: isOpen ? "xmark" : "plus",
            identifier: "today.quickActions",
            hint: "New task, note or event, or log a meal or a workout.",
            isDisabled: isDisabled
        ) {
            isOpen.toggle()
        }
        .padding(JarvisChatScreenMetrics.chatComposerSpacing / 2)
        .background {
            Color.clear
                .jarvisComposerGlassSurface(isFocused: false)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .popover(isPresented: $isOpen, attachmentAnchor: .point(.top), arrowEdge: .bottom) {
            menu
                .presentationCompactAdaptation(.popover)
                .presentationBackground(design.palette.surfaceRaised) // design-guard: allow sheetChrome — the menu is a raised surface, not a sheet
        }
    }

    private var menu: some View {
        VStack(spacing: 0) {
            ForEach(JarvisQuickAction.allCases) { action in
                JarvisPlusMenuRow(
                    title: action.title, systemImage: action.systemImage,
                    identifier: "today.quickActions." + action.rawValue, showsChevron: false, isDisabled: false
                ) {
                    isOpen = false
                    onAction(action)
                }
            }
        }
        .padding(JarvisPlusMenuMetrics.inset)
        .frame(width: JarvisPlusMenuMetrics.width)
        .accessibilityElement(children: .contain)
    }
}
