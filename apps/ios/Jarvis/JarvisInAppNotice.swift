import JarvisCore
import SwiftUI
import UIKit

extension Notification.Name {
    static let jarvisReminderAnswered = Notification.Name("JarvisReminderAnswered")
}

/// Owned by the unlock gate. The tap is consumed once, even if the shell is recreated.
@MainActor @Observable
final class JarvisNotificationResponses {
    struct UndoPreview: Identifiable {
        let id = UUID()
        let title: String
        let confirm: () -> Void
    }

    var preview: UndoPreview?
    struct Receipt: Identifiable {
        let id = UUID()
        let text: String
        let retry: (() -> Void)?
        var transient = false
        var openTasks = false
    }

    private(set) var receipt: Receipt?
    private var running: [String: Task<Void, Never>] = [:]
    private var latestID: String?
    private var awaitingReminder = Set<String>()
    // Nothing identifying the item, owner or requested action crosses a lost session.
    // Keep only the generic uncertainty through a process exit while sign-in is required.
    private var lostResult: Bool {
        get { UserDefaults.standard.bool(forKey: "jarvis.notification.unconfirmedReminder") }
        set { UserDefaults.standard.set(newValue, forKey: "jarvis.notification.unconfirmedReminder") }
    }
    private var lostResponse: Bool {
        get { UserDefaults.standard.bool(forKey: "jarvis.notification.unconfirmedAction") }
        set { UserDefaults.standard.set(newValue, forKey: "jarvis.notification.unconfirmedAction") }
    }

    func sessionExpired() {
        if !awaitingReminder.isEmpty { lostResult = true }
        if running.count > awaitingReminder.count { lostResponse = true }
    }

    func restoreAfterSignIn() {
        guard lostResult || lostResponse else { return }
        let task = lostResult
        lostResult = false
        lostResponse = false
        receipt = Receipt(text: task ? "Couldn’t confirm the reminder change. Check Tasks." :
                          JarvisNotificationResult.unverified.message, retry: nil, openTasks: task)
    }

    func reset(signingOut: Bool = false) {
        preview = nil
        if signingOut { lostResult = false; lostResponse = false }
        awaitingReminder.removeAll()
        for task in running.values { task.cancel() }
        running.removeAll()
        latestID = nil
        receipt = nil
    }

    func dismiss(_ id: UUID) {
        guard receipt?.id == id else { return }
        latestID = nil
        receipt = nil
    }

    func answer(_ action: JarvisReminderAction, client: JarvisClient?) {
        guard let client, !JarvisComposition.accountAccessSuspended else { return }
        let key = action.id.lowercased()
        guard running[key] == nil else { return }
        preview = nil
        latestID = key
        awaitingReminder.insert(key)
        receipt = Receipt(text: "Updating reminder…", retry: nil)
        running[key] = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            let result: JarvisReminderOutcome
            var retryable = false
            do {
                result = try await JarvisApprovalsClient(client: client).answerReminder(action)
                retryable = result.canRetry
            } catch {
                result = .unverified
                switch error as? JarvisClientError {
                case .networkFailure, .timedOut, .serviceUnavailable, .rateLimited, .httpStatus(502...504): retryable = true
                case .signInRequired where !Task.isCancelled: lostResult = true
                default: break
                }
            }
            guard !Task.isCancelled else { return }
            awaitingReminder.remove(key)
            running[key] = nil
            if latestID == key {
                let retry: (() -> Void)? = retryable ? { [weak self] in
                    self?.answer(action, client: client)
                } : nil
                let transient: Bool = switch result {
                case .moved, .done, .alreadyDone: true
                default: false
                }
                receipt = Receipt(text: result.message, retry: retry, transient: transient,
                                  openTasks: !retryable && result.shouldOpenTasks)
            }
            await refreshTasks()
        }
    }

    func respond(_ action: JarvisNotificationAction, client: JarvisClient?, confirmDelete: Bool = false) {
        guard let client, !JarvisComposition.accountAccessSuspended else { return }
        let key = action.key
        guard running[key] == nil else { return }
        latestID = key
        preview = nil
        receipt = Receipt(text: "Checking with Jarvis…", retry: nil)
        running[key] = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            let result: JarvisNotificationResult
            var retryable = false
            do {
                result = try await JarvisApprovalsClient(client: client).respond(to: action, confirmDelete: confirmDelete)
                retryable = result == .busy
            } catch {
                result = .unverified
                retryable = JarvisReplyNotificationTarget.isPassingSelectionFailure(error)
                if !Task.isCancelled, error as? JarvisClientError == .signInRequired { lostResponse = true }
            }
            guard !Task.isCancelled else { return }
            running[key] = nil
            guard !JarvisComposition.accountAccessSuspended else { return }
            if latestID == key {
                if case .undoPreview(let title) = result {
                    receipt = nil
                    preview = UndoPreview(title: title) { [weak self] in
                        guard let self, latestID == key else { return }
                        respond(action, client: client, confirmDelete: true)
                    }
                } else {
                    // A retry starts Undo at a fresh preview, never at the delete step.
                    let retry: (() -> Void)? = retryable ? { [weak self] in self?.respond(action, client: client) } : nil
                    let transient = result == .answerSaved || result == .correctionSent || result == .undone
                    receipt = Receipt(text: result.message, retry: retry, transient: transient)
                }
            }
            switch action {
            case .undo:
                if case .undoPreview = result { return }
                await refreshTasks()
            case .answer, .change:
                await JarvisAppCache.invalidateAll(.notifications)
                guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended else { return }
                NotificationCenter.default.post(name: .jarvisApprovalActionCompleted, object: nil)
            }
        }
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
