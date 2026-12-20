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

/// The one + beside the folded composer on Home: the composer's round button on its own glass, opening the quick
/// actions in the plus menu's popover, upwards from the button, so the button and the list stay within reach.
/// Dictate is the first row, before the page actions: it closes the popover, then starts the standalone capture.
/// Dictate is not a `JarvisQuickAction`: no other page acts on it, Home owns the capture.
struct JarvisQuickActionsButton: View {
    var isDisabled = false
    /// Dictate's capture is writing the words down or filing them: the + shows it is busy.
    var isBusy = false
    var isDictateDisabled = false
    let onDictate: () -> Void
    let onAction: (JarvisQuickAction) -> Void

    @Environment(\.jarvisDesign) private var design
    @State private var isOpen = false
    /// Dictate starts once the popover is gone, so the microphone and the dictation state never race its dismissal.
    @State private var dictateAfterDismiss = false

    var body: some View {
        JarvisComposerIconButton(
            title: "Quick actions",
            systemImage: isOpen ? "xmark" : "plus",
            identifier: "today.quickActions",
            hint: "Dictate, new task, note or event, or log a meal or a workout.",
            isDisabled: isDisabled,
            isBusy: isBusy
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
            popoverContent
        }
        .onChange(of: isOpen) { _, open in
            guard !open, dictateAfterDismiss else { return }
            dictateAfterDismiss = false
            onDictate()
        }
    }

    /// The list scrolls only when it does not fit: a small phone, or the largest text size.
    private var popoverContent: some View {
        ViewThatFits(in: .vertical) {
            menu
            ScrollView { menu }
        }
        .presentationCompactAdaptation(.popover)
        .presentationBackground(design.palette.surfaceRaised) // design-guard: allow sheetChrome — the menu is a raised surface, not a sheet
    }

    private var menu: some View {
        VStack(spacing: 0) {
            JarvisPlusMenuRow(
                title: "Dictate", systemImage: JarvisIconName.waveformBadgePlus.rawValue,
                identifier: "today.quickActions.dictate", showsChevron: false, isDisabled: isDictateDisabled,
                hint: "Say one thing; Jarvis files it as a task, a note or an order."
            ) {
                dictateAfterDismiss = true
                isOpen = false
            }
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
