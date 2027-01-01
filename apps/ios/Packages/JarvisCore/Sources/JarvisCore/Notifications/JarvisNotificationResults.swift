import Foundation

/// A completed tap stays until its own notice is dismissed. Only a retry or a task preview keeps a request,
/// never a client or a previously granted deletion. All of this belongs to the current sign-in, in memory.
public struct JarvisNotificationResults {
    public struct Receipt: Identifiable {
        public let id = UUID()
        public let text: String
        public let retry: JarvisNotificationTap?
        public let preview: String?
        public let transient: Bool
        public let openTasks: Bool

        public init(_ message: String, for tap: JarvisNotificationTap? = nil, retry: Bool = false,
                    preview: String? = nil, transient: Bool = false, openTasks: Bool = false) {
            let label = tap?.label ?? ""
            text = label.isEmpty ? message : label + "\n" + message
            self.retry = retry || preview != nil ? tap : nil
            self.preview = preview
            self.transient = transient
            self.openTasks = openTasks
        }
    }

    private var waiting: [Receipt] = []
    public var first: Receipt? { waiting.first }
    public init() {}

    public mutating func append(_ receipt: Receipt) {
        waiting.append(receipt)
    }

    public func awaitingDecision(_ key: String) -> Bool {
        waiting.contains { $0.retry?.item.actionKey == key }
    }

    /// The alert's cancel, confirm and late SwiftUI callbacks can only consume the receipt they displayed.
    @discardableResult
    public mutating func take(_ id: UUID) -> Receipt? {
        guard first?.id == id else { return nil }
        return waiting.removeFirst()
    }

    public mutating func cancelPreviews() {
        for index in waiting.indices where waiting[index].preview != nil {
            waiting[index] = Receipt("Task not deleted. Review it again.", for: waiting[index].retry, retry: true)
        }
    }
}
