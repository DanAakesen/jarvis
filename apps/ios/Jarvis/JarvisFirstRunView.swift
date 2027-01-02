import JarvisCore
import SwiftUI

/// The words of the first run. Plain strings, like `JarvisSettingsCopy`.
enum JarvisFirstRunCopy {
    static let notificationsHeading = "What should Jarvis tell you about?"
    static let notificationsBody = "You can change this later in Settings. iPhone asks once, next."
    static let proceed = "Continue"
    static let skip = "Not now"

    static var kinds: [JarvisPermissionItem] {
        JarvisPushKind.allCases.map { kind in
            let icon: JarvisIconName = switch kind {
            case .needsYou: .bell
            case .updates: .sparkles
            case .reminder: .checklist
            case .factory: .wrenchAndScrewdriver
            case .reply: .textBubble
            }
            return JarvisPermissionItem(id: kind.rawValue, icon: icon, title: kind.title, note: kind.detail)
        }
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
                    if JarvisPushPreferences.shared.supported == false {
                        JarvisPermissionList(items: JarvisFirstRunCopy.kinds)
                    } else {
                        JarvisPermissionList(items: JarvisFirstRunCopy.kinds, selection: { id in
                            guard let kind = JarvisPushKind(rawValue: id) else { return .constant(false) }
                            return JarvisPushPreferences.shared.binding(for: kind)
                        })
                        .disabled(isAsking)
                    }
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
