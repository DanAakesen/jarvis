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

/// Settings > Notifications. Only what exists today: iPhone's own permission, and which kinds show a notice while
/// Jarvis is open. The second is local to this iPhone and never reaches the server.
struct JarvisSettingsNotificationsPage: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var access: JarvisNotificationAccess?
    @State private var remindersOn: Bool
    @State private var repliesOn: Bool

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
                    isDisabled: access == nil, showsChevron: access != .allowed, showsDivider: false,
                    identifier: "settings.notifications.access", action: accessAction
                )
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

    private var accessValue: String {
        switch access {
        case .allowed: JarvisNotificationsCopy.on
        case .denied: JarvisNotificationsCopy.off
        case .undecided: JarvisNotificationsCopy.notAsked
        case nil: JarvisNotificationsCopy.checking
        }
    }

    private var accessNote: String? {
        switch access {
        case .allowed: JarvisNotificationsCopy.allowedNote
        case .denied: JarvisNotificationsCopy.deniedNote
        case .undecided: JarvisNotificationsCopy.undecidedNote
        case nil: nil
        }
    }

    private func loadAccess() async {
        access = await JarvisApprovalNotificationCoordinator.shared.notificationAccess()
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
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        case nil:
            break
        }
    }
}
