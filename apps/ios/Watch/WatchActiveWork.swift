import SwiftUI

/// What the person is in the middle of on a page that is not the chat: a form with something typed in it, or the
/// system's dictation sheet. The Home glance's idle return (`WatchGlanceReturn`) asks before it brings the glance
/// back, so a form someone walked away from mid-sentence is still there when they look again. The chat's own state
/// (Voice, the draft, a reply on its way) is read from `WatchModel`, not from here.
///
/// A page reports itself with `.watchKeepsOpen(_:when:)`; the registry holds one entry per page and drops it when
/// the page goes away, so a screen that is closed can never keep the glance from returning.
@MainActor
final class WatchActiveWork {
    static let shared = WatchActiveWork()

    enum Kind { case editing, capturing }

    private var holders: [UUID: Kind] = [:]
    /// Cancel in the system input is never reported, so Write holds for a limited time, not until a callback.
    private static let writingHold: TimeInterval = 600
    private var writingUntil = Date.distantPast

    var isEditing: Bool { holders.values.contains(.editing) || writingUntil > Date() }
    var isCapturing: Bool { holders.values.contains(.capturing) }

    func writingBegan() { writingUntil = Date().addingTimeInterval(Self.writingHold) }
    func writingEnded() { writingUntil = .distantPast }

    func set(_ kind: Kind, for token: UUID, active: Bool) {
        if active { holders[token] = kind } else { holders[token] = nil }
    }

    func release(_ token: UUID) { holders[token] = nil }

    /// Sign-out tears every page down; nothing of the last account's work may hold the next one's glance.
    func reset() { holders.removeAll(); writingEnded() }
}

extension View {
    /// While `active`, the Home glance does not return over this page after an idle pause.
    func watchKeepsOpen(_ kind: WatchActiveWork.Kind, when active: Bool) -> some View {
        modifier(WatchKeepsOpen(kind: kind, active: active))
    }
}

private struct WatchKeepsOpen: ViewModifier {
    let kind: WatchActiveWork.Kind
    let active: Bool
    @State private var token = UUID()

    func body(content: Content) -> some View {
        content
            // A page covered by another one disappears and appears again, so it reports on both.
            .onAppear { WatchActiveWork.shared.set(kind, for: token, active: active) }
            .onChange(of: active) { _, now in WatchActiveWork.shared.set(kind, for: token, active: now) }
            .onDisappear { WatchActiveWork.shared.release(token) }
    }
}
