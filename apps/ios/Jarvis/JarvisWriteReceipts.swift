import Combine
import JarvisCore
import SwiftUI

extension Notification.Name {
    /// A waiting change was approved in Activity or from the Lock Screen. No tool call reports it.
    static let jarvisChangeApproved = Notification.Name("JarvisChangeApproved")
}

/// Takes approvals made outside a tool call and tells the shell what a confirmed write changed.
struct JarvisWriteReceiptRefresh: ViewModifier {
    let receipts: JarvisWriteReceipts
    let refresh: @MainActor (ConfirmedWriteLedger.Area) -> Void

    func body(content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: .jarvisChangeApproved)) { note in
                guard let id = note.userInfo?["id"] as? String else { return }
                receipts.approved(note.userInfo?["kind"] as? ConfirmationActionKind, id: id)
            }
            .onReceive(receipts.changes) { refresh($0) }
    }
}

/// The session's confirmed Calendar and Mail writes from Chat and Voice: the kept Calendar and Mail read again, once per
/// write. `changes` tells the shell, so a page on screen refreshes at once.
@MainActor
final class JarvisWriteReceipts {
    let changes = PassthroughSubject<ConfirmedWriteLedger.Area, Never>()
    private var ledger = ConfirmedWriteLedger(since: Date())
    private let mailStore: JarvisMailStore?

    init(mailStore: JarvisMailStore?) {
        self.mailStore = mailStore
    }

    func observe(_ activity: ChatToolActivity) {
        if let area = ledger.record(activity) { apply(area) }
    }

    func observe(_ messages: [ChatHistoryMessage]) {
        ledger.record(messages).forEach(apply)
    }

    func approved(_ kind: ConfirmationActionKind?, id: String) {
        ledger.recordApproval(kind, id: id).forEach(apply)
    }

    /// A new sign-in starts its own count.
    func reset() {
        ledger = ConfirmedWriteLedger(since: Date())
    }

    private func apply(_ area: ConfirmedWriteLedger.Area) {
        switch area {
        case .calendar:
            Task {
                await JarvisAppCache.invalidateAll(.calendar)
                changes.send(.calendar)
            }
        case .mail:
            mailStore?.invalidateLists()
            changes.send(.mail)
        }
    }
}
