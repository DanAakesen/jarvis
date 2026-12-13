import JarvisCore
import SwiftUI

/// The words of the first run. Plain strings, like `JarvisSettingsCopy`.
enum JarvisFirstRunCopy {
    static let notificationsHeading = "What should Jarvis tell you about?"
    static let notificationsBody = "You can change this later in Settings. iPhone asks once, next."
    static let proceed = "Continue"
    static let skip = "Not now"

    static let needsYou = "Needs you"
    static let needsYouNote = "Jarvis wants an answer before it acts"
    static let reminders = "Reminders"
    static let remindersNote = "Tasks when they are due, and check-ins"
    static let replies = "Replies"
    static let repliesNote = "Answers that arrive while the app is closed"

    static var kinds: [JarvisPermissionItem] {
        [
            JarvisPermissionItem(id: "needsYou", icon: .bell, title: needsYou, note: needsYouNote),
            JarvisPermissionItem(id: "reminders", icon: .checklist, title: reminders, note: remindersNote),
            JarvisPermissionItem(id: "replies", icon: .textBubble, title: replies, note: repliesNote),
        ]
    }
}

/// The first run's one step (ScreenPhoneFirstRunPermissions): what Jarvis can tell the owner about, then iPhone's own
/// question. The question is asked only when the owner taps Continue; Not now skips it and Home opens either way.
struct JarvisFirstRunNotificationsStep: View {
    let isAsking: Bool
    let onContinue: () -> Void
    let onSkip: () -> Void

    var body: some View {
        JarvisGatePage {
            ScrollView {
                JarvisThemeVStack(spacing: .small) {
                    JarvisGateText(JarvisFirstRunCopy.notificationsHeading, .heading)
                    JarvisGateText(JarvisFirstRunCopy.notificationsBody, .body)
                        .jarvisPadding(.bottom, .medium)
                    JarvisPermissionList(items: JarvisFirstRunCopy.kinds)
                }
                .frame(maxWidth: .infinity)
                .jarvisPadding(.top, .xxLarge)
            }
            .scrollBounceBehavior(.basedOnSize)
        } actions: {
            JarvisThemeVStack(spacing: .xSmall) {
                JarvisLargeButton(
                    title: JarvisFirstRunCopy.proceed, isBusy: isAsking,
                    identifier: "firstRun.notifications.continue", action: onContinue
                )
                JarvisLargeButton(
                    title: JarvisFirstRunCopy.skip, role: .text,
                    identifier: "firstRun.notifications.skip", action: onSkip
                )
                .disabled(isAsking)
            }
        }
        .accessibilityElement(children: .contain)
    }
}
