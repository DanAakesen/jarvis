import JarvisCore
import SwiftUI
import UIKit

private enum JarvisSuccessFeedbackMetrics {
    static let contentInset: CGFloat = 20
    static let openedFeedbackMilliseconds: Int64 = 1_600
}

/// A confirmed write, never a pending or uncertain outcome.
struct JarvisSuccessConfirmation: Equatable {
    let id = UUID()
    let message: String
}

private struct JarvisSuccessFeedbackModifier: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var confirmation: JarvisSuccessConfirmation?

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                if let confirmation {
                    Label(confirmation.message, systemImage: "checkmark.circle.fill")
                        .font(JarvisFont.font(.bodySmall, weight: .medium))
                        .foregroundStyle(JarvisTextTone.primary.style)
                        .padding(.horizontal, JarvisSuccessFeedbackMetrics.contentInset)
                        .jarvisPadding(.vertical, .medium)
                        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.card, isFloating: true)
                        .padding(.horizontal, JarvisSuccessFeedbackMetrics.contentInset)
                        .jarvisPadding(.top, .xSmall)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("action.success")
                        .allowsHitTesting(false)
                        .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.96)))
                }
            }
            .jarvisAnimation(reduceMotion ? nil : .easeOut(duration: JarvisThemeSpec.baseline.motion.short), value: confirmation?.id)
            .jarvisHaptics(.success, trigger: confirmation?.id) { _, new in new != nil }
            .onDisappear { confirmation = nil }
            .task(id: confirmation?.id) {
                guard let current = confirmation else { return }
                UIAccessibility.post(notification: .announcement, argument: current.message)
                do {
                    try await Task.sleep(for: .milliseconds(JarvisSuccessFeedbackMetrics.openedFeedbackMilliseconds))
                } catch { return }
                guard !Task.isCancelled, confirmation?.id == current.id else { return }
                confirmation = nil
            }
    }
}

extension View {
    /// Repeated success replaces the current confirmation and cancels its expiry; it never blocks input.
    func jarvisSuccessFeedback(_ confirmation: Binding<JarvisSuccessConfirmation?>) -> some View {
        modifier(JarvisSuccessFeedbackModifier(confirmation: confirmation))
    }
}
