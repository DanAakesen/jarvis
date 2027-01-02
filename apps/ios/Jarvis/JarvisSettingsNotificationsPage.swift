import JarvisCore
import SwiftUI
import UIKit

private enum JarvisNotificationsCopy {
    static let title = "Notifications"
    static let phoneHeading = "On this iPhone"
    static let phoneNote = "iPhone decides whether Jarvis may notify you. The kinds are the ones Jarvis sends today."
    static let phoneRow = "Notifications"
    static let on = "On"
    static let off = "Off"
    static let notAsked = "Not asked yet"
    static let allowedNote = "Change this in iPhone Settings."
    static let badgesOff = "Badges off"
    static let badgesOffNote = "Turn on Badges in iPhone Settings to count on the Jarvis icon."
    static let countRefusedNote = "iPhone refused the icon count. Jarvis tries again when you return."
    static let undecidedNote = "iPhone asks once when you tap here."
    static let deniedNote = "Turn them on in iPhone Settings."
    static let checking = "Checking"
    static let openHeading = "While Jarvis is open"
    static let openNote = "A small notice at the bottom. It does not change what reaches the Lock Screen."
    static let needsYou = "Needs you"
    static let needsYouNote = "Always shown on its own screen"
    static let always = "Always"
    static let reminders = "Reminders"
    static let remindersNote = "Tasks when they are due, and check-ins"
    static let replies = "Replies"
    static let repliesNote = "Answers Jarvis starts, not ones to your own message"
}

extension JarvisPushPreferences {
    func binding(for kind: JarvisPushKind) -> Binding<Bool> {
        Binding(get: { self.enabled.contains(kind) }, set: { self.set(kind, enabled: $0) })
    }
}

/// System authorization, the server's per-device choices and local foreground notices are independent.
struct JarvisSettingsNotificationsPage: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var access: JarvisNotificationAccess?
    @State private var iconCountOff = false
    @State private var remindersOn: Bool
    @State private var repliesOn: Bool
    private let preferences = JarvisPushPreferences.shared

    init() {
        let preferences = JarvisInAppNoticePreferences()
        _remindersOn = State(initialValue: preferences.isEnabled(.reminder))
        _repliesOn = State(initialValue: preferences.isEnabled(.reply))
    }

    var body: some View {
        JarvisSettingsPage(title: JarvisNotificationsCopy.title, model: nil) {
            JarvisSettingsGroupPanel(title: JarvisNotificationsCopy.phoneHeading, note: JarvisNotificationsCopy.phoneNote) {
                JarvisSettingsNavRow(
                    title: JarvisNotificationsCopy.phoneRow, note: accessNote, value: accessValue,
                    isDisabled: access == nil, showsDivider: false,
                    identifier: "settings.notifications.access", action: accessAction
                )
            }
            if preferences.supported != false {
                JarvisSettingsGroupPanel(title: "Send to this iPhone", note: deliveryNote) {
                    ForEach(JarvisPushKind.allCases, id: \.self) { kind in
                        JarvisSettingsSwitchRow(title: kind.title, note: kind.detail, isOn: preferences.binding(for: kind),
                                                showsDivider: kind != .needsYou, identifier: "settings.push." + kind.rawValue)
                    }
                    if access == .allowed, preferences.failed {
                        Button("Try again") {
                            Task { await JarvisApprovalNotificationCoordinator.shared.refresh(language: .current) }
                        }
                        .buttonStyle(JarvisDesignButtonStyle(.standard))
                    }
                }
            }
            JarvisSettingsGroupPanel(title: JarvisNotificationsCopy.openHeading, note: JarvisNotificationsCopy.openNote) {
                JarvisSettingsRow(
                    title: JarvisNotificationsCopy.needsYou, note: JarvisNotificationsCopy.needsYouNote, showsDivider: false
                ) {
                    Text(JarvisNotificationsCopy.always)
                        .font(JarvisFont.font(size: 14))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
                JarvisSettingsSwitchRow(
                    title: JarvisNotificationsCopy.reminders, note: JarvisNotificationsCopy.remindersNote,
                    isOn: $remindersOn, identifier: "settings.notifications.reminders"
                )
                JarvisSettingsSwitchRow(
                    title: JarvisNotificationsCopy.replies, note: JarvisNotificationsCopy.repliesNote,
                    isOn: $repliesOn, identifier: "settings.notifications.replies"
                )
            }
        }
        .task { await loadAccess() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await loadAccess() } }
        }
        .onChange(of: remindersOn) { _, on in
            JarvisInAppNoticePreferences().setEnabled(on, for: .reminder)
        }
        .onChange(of: repliesOn) { _, on in
            JarvisInAppNoticePreferences().setEnabled(on, for: .reply)
        }
    }

    private var deliveryNote: String {
        if access != .allowed { return "Your choices apply when you allow notifications." }
        if preferences.failed { return "Couldn’t sync these choices. Jarvis will try again when you return." }
        if preferences.waiting { return "Waiting to sync with Jarvis…" }
        return "Other devices keep their own settings. Calendar alerts are set separately."
    }

    private var accessValue: String {
        switch access {
        case .allowed: iconCountOff ? JarvisNotificationsCopy.badgesOff : JarvisNotificationsCopy.on
        case .denied: JarvisNotificationsCopy.off
        case .undecided: JarvisNotificationsCopy.notAsked
        case nil: JarvisNotificationsCopy.checking
        }
    }

    private var accessNote: String? {
        switch access {
        case .allowed:
            iconCountOff ? JarvisNotificationsCopy.badgesOffNote
                : JarvisBadges.shared.icon.failed ? JarvisNotificationsCopy.countRefusedNote
                : JarvisNotificationsCopy.allowedNote
        case .denied: JarvisNotificationsCopy.deniedNote
        case .undecided: JarvisNotificationsCopy.undecidedNote
        case nil: nil
        }
    }

    private func loadAccess() async {
        let coordinator = JarvisApprovalNotificationCoordinator.shared
        await coordinator.restoreBadgePermission()
        iconCountOff = await coordinator.isIconCountOff()
        access = await coordinator.notificationAccess()
    }

    /// Asking happens only on this tap; a decided permission can only be changed in iPhone Settings.
    private func accessAction() {
        switch access {
        case .undecided:
            Task {
                let coordinator = JarvisApprovalNotificationCoordinator.shared
                if await coordinator.requestAuthorizationIfNeeded() {
                    await coordinator.registerForRemoteNotificationsIfAuthorized()
                }
                await loadAccess()
            }
        case .allowed, .denied:
            let target = access == .allowed && iconCountOff
                ? UIApplication.openNotificationSettingsURLString : UIApplication.openSettingsURLString
            if let url = URL(string: target) { UIApplication.shared.open(url) }
        case nil:
            break
        }
    }
}
