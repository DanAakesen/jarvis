import JarvisCore
import SwiftUI
import UIKit

extension Notification.Name {
    static let jarvisReminderAnswered = Notification.Name("JarvisReminderAnswered")
}

/// Owned by the unlock gate. Results outlive the shell and keep their own retry or preview until dismissed.
@MainActor @Observable
final class JarvisNotificationResponses {
    typealias Receipt = JarvisNotificationResults.Receipt
    private struct Pending {
        let tap: JarvisNotificationTap
        var progress: Receipt?
        let task: Task<Void, Never>
        var sent = false
    }

    private var running: [String: Pending] = [:]
    private var results = JarvisNotificationResults()
    var receipt: Receipt? { results.first ?? running.values.lazy.compactMap(\.progress).first }
    private var unlocked = false

    // Only counts of uncertain results survive a lost session. No target, owner, text or replay crosses sign-in.
    private static let reminderKey = "jarvis.notification.unconfirmedReminder"
    private static let responseKey = "jarvis.notification.unconfirmedAction"

    private func uncertain(_ tap: JarvisNotificationTap) {
        let key = if case .reminder = tap.item { Self.reminderKey } else { Self.responseKey }
        let defaults = UserDefaults.standard
        defaults.set(defaults.integer(forKey: key) + 1, forKey: key)
    }

    func accessChanged(_ access: JarvisLinkAccess, signingOut: Bool) {
        unlocked = access == .open
        if access == .signedOut {
            reset(signingOut: signingOut)
        } else if unlocked {
            let defaults = UserDefaults.standard
            for key in [Self.reminderKey, Self.responseKey] {
                for _ in 0..<max(0, defaults.integer(forKey: key)) {
                    let task = key == Self.reminderKey
                    results.append(Receipt(task ? "Couldn’t confirm the reminder change. Check Tasks." :
                                            JarvisNotificationResult.unverified.message, openTasks: task))
                }
                defaults.removeObject(forKey: key)
            }
        }
    }

    func reset(signingOut: Bool = false) {
        unlocked = false
        if signingOut {
            UserDefaults.standard.removeObject(forKey: Self.reminderKey)
            UserDefaults.standard.removeObject(forKey: Self.responseKey)
        } else {
            // Running actions and unread results that may have landed. Each is in only one of the two.
            for tap in running.values.map(\.tap) + results.unconfirmed { uncertain(tap) }
        }
        for pending in running.values { pending.task.cancel() }
        running.removeAll()
        results = JarvisNotificationResults()
    }

    func abandon() {
        // A later unlock cannot resume a write still waiting for the token, or accept an old Delete button.
        for (key, pending) in running where !pending.sent {
            pending.task.cancel()
            running[key] = nil
            dropped(pending.tap)
        }
        results.cancelPreviews()
    }

    func dropped(_ tap: JarvisNotificationTap) {
        guard tap.item.actionKey != nil, tap.account == JarvisOpeningMemory().account else { return }
        results.append(Receipt(interrupted: tap))
    }

    func dismiss(_ id: UUID) {
        if results.take(id) == nil, let key = running.first(where: { $0.value.progress?.id == id })?.key {
            running[key]?.progress = nil
        }
    }

    func retry(_ id: UUID, client: JarvisClient?, confirmDelete: Bool = false) {
        guard unlocked, results.first?.id == id, (results.first?.preview != nil) == confirmDelete,
              let tap = results.first?.retry, tap.account == JarvisOpeningMemory().account,
              !JarvisComposition.accountAccessSuspended, let key = tap.item.actionKey, running[key] == nil else { return }
        results.take(id)
        // Approval applies only to this one visible preview. Every retry goes back through the read.
        send(JarvisNotificationTap(tap.item, account: tap.account, label: tap.label, unconfirmed: tap.unconfirmed),
             client: client, confirmDelete: confirmDelete)
    }

    private func leaving(_ tap: JarvisNotificationTap) throws {
        guard unlocked, !Task.isCancelled, !JarvisComposition.accountAccessSuspended,
              tap.account == JarvisOpeningMemory().account, let key = tap.item.actionKey,
              running[key]?.tap == tap, running[key]?.sent == false,
              Date().timeIntervalSince(tap.date) <= JarvisHeldLink<JarvisGateItem>.lifetime else { throw CancellationError() }
        running[key]?.sent = true
    }

    func send(_ tap: JarvisNotificationTap, client: JarvisClient?, confirmDelete: Bool = false) {
        guard let key = tap.item.actionKey, running[key] == nil, !results.awaitingDecision(key) else { return }
        guard let client, unlocked, tap.account == JarvisOpeningMemory().account,
              !JarvisComposition.accountAccessSuspended else { dropped(tap); return }
        let progress = Receipt("Checking with Jarvis…", for: tap)
        // An Undo review only reads. Every other send can change something.
        let writes = if case .response(.undo) = tap.item { confirmDelete } else { true }
        let task = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            let check: @Sendable () async throws -> Void = { [weak self] in
                guard let self else { throw CancellationError() }
                try await self.leaving(tap)
            }
            let api = JarvisApprovalsClient(client: client)
            let result: Receipt
            do {
                switch tap.item {
                case .reminder(let action):
                    let response = try await api.answerReminder(action, beforeSend: check)
                    let transient = switch response {
                    case .moved, .done, .alreadyDone: true
                    default: false
                    }
                    let after = tap.after(wrote: writes && running[key]?.sent == true, settled: response.isSettled)
                    result = Receipt(response.message, for: after, retry: response.canRetry, transient: transient,
                                     openTasks: !response.canRetry && response.shouldOpenTasks)
                case .response(let action):
                    let response = try await api.respond(to: action, confirmDelete: confirmDelete, beforeAnswer: check)
                    if case .undoPreview(let title) = response {
                        // The review found the task, so no earlier request deleted it.
                        let reviewed = tap.after(wrote: false, settled: true)
                        result = unlocked ? Receipt(response.message, for: reviewed, preview: title)
                                          : Receipt("Task not deleted. Review it again.", for: reviewed, retry: true)
                    } else {
                        let transient = response == .answerSaved || response == .correctionSent || response == .undone
                        let after = tap.after(wrote: writes && running[key]?.sent == true, settled: response.isSettled)
                        // A Retry whose read-back failed keeps its button. Checking again never repeats a saved change.
                        result = Receipt(response.message, for: after,
                                         retry: response.canRetry || (tap.unconfirmed && response == .unverified),
                                         transient: transient)
                    }
                case .link, .notification: return
                }
            } catch {
                guard !Task.isCancelled else { return }
                if error is CancellationError, running[key]?.sent == false {
                    running[key] = nil
                    dropped(tap)
                    return
                }
                var after = tap.after(wrote: writes && running[key]?.sent == true, settled: false)
                // A lost session clears the results. This one is counted with the other unread ones.
                if error as? JarvisClientError == .signInRequired { after.unconfirmed = true }
                let retry = tap.unconfirmed || JarvisReplyNotificationTarget.isPassingSelectionFailure(error)
                if case .reminder = tap.item {
                    result = Receipt(JarvisReminderOutcome.unverified.message, for: after, retry: retry, openTasks: !retry)
                } else {
                    result = Receipt(JarvisNotificationResult.unverified.message, for: after, retry: retry)
                }
            }
            guard !Task.isCancelled else { return }
            running[key] = nil
            guard !JarvisComposition.accountAccessSuspended, tap.account == JarvisOpeningMemory().account else { return }
            results.append(result)
            switch tap.item {
            case .reminder, .response(.undo):
                if result.preview == nil { await refreshTasks() }
            case .response:
                await JarvisAppCache.invalidateAll(.notifications)
                guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended else { return }
                NotificationCenter.default.post(name: .jarvisApprovalActionCompleted, object: nil)
            case .link, .notification: break
            }
        }
        running[key] = Pending(tap: tap, progress: progress, task: task)
    }

    // A timeout may still have committed, and a second device may have answered first.
    private func refreshTasks() async {
        await JarvisAppCache.invalidateAll(.proactive)
        guard !Task.isCancelled else { return }
        await JarvisAppCache.invalidateAll(.tasks)
        guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended else { return }
        NotificationCenter.default.post(name: .jarvisReminderAnswered, object: nil)
    }
}

/// How far page panels and the call dock reach above the navigation, so a notice is drawn above them, not over them.
@MainActor @Observable
final class JarvisBottomStack {
    static let shared = JarvisBottomStack()
    var height: CGFloat = 0
}

/// The toast for a notification that arrives while Jarvis is open (see `JarvisForegroundNotificationPolicy`). One
/// notice at a time, for a few seconds; a new one replaces the old. It reads the notification aloud to VoiceOver.
@MainActor
final class JarvisInAppNoticeCenter: ObservableObject {
    static let shared = JarvisInAppNoticeCenter()
    static let lifetime: Duration = .seconds(5)

    struct Notice: Identifiable, Equatable {
        let id = UUID()
        let text: String
        let kind: JarvisNotificationKind
    }

    @Published private(set) var current: Notice?
    /// True while Home is uncovered, so a toast can be seen. Set by the gate; anything else gets the iPhone banner.
    private(set) var isHostAvailable = false
    private var dismissal: Task<Void, Never>?

    private init() {}

    func setHostAvailable(_ available: Bool) {
        isHostAvailable = available
        if !available { dismiss() }
    }

    func post(text: String, kind: JarvisNotificationKind) {
        let notice = Notice(text: text, kind: kind)
        current = notice
        AccessibilityNotification.Announcement(text).post()
        dismissal?.cancel()
        dismissal = Task { [weak self] in
            try? await Task.sleep(for: Self.lifetime)
            guard !Task.isCancelled, self?.current?.id == notice.id else { return }
            self?.current = nil
        }
    }

    func dismiss() {
        dismissal?.cancel()
        current = nil
    }
}

/// Shows the current in-app notice at the bottom, above the navigation, with the shared toast.
struct JarvisInAppNoticeHost: View {
    @ObservedObject var center: JarvisInAppNoticeCenter

    var body: some View {
        ZStack {
            if let notice = center.current {
                JarvisToast(text: notice.text, systemImage: icon(for: notice.kind))
                    .contentShape(Rectangle())
                    .onTapGesture { center.dismiss() }
                    .accessibilityAction(named: Text("Dismiss")) { center.dismiss() }
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .id(notice.id)
            }
        }
        .padding(.bottom, JarvisBottomStack.shared.height)
        .jarvisAnimation(.easeOut(duration: 0.2), value: center.current)
    }

    private func icon(for kind: JarvisNotificationKind) -> String {
        switch kind {
        case .reply: JarvisIconName.textBubble.rawValue
        case .needsYou, .reminder: JarvisIconName.bell.rawValue
        }
    }
}
