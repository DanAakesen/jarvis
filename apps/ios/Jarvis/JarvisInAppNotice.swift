import JarvisCore
import SwiftUI
import UIKit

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
