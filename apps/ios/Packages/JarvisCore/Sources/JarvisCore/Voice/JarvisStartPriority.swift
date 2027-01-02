import Foundation

/// Dan's Live start goes ahead of what the app reads on its own. While a start holds it, automatic refreshes wait in
/// `clear()`; releasing the last hold lets every one of them through, once. Nothing times out: every start ends in ready,
/// failure, End or leaving Voice, and each of those releases its hold. Dan's own requests never wait here.
@MainActor
public final class JarvisStartPriority {
    /// Held until the start is over.
    public static let live = JarvisStartPriority()
    /// Held until the call itself is over or Dan leaves Voice: bulk read-ahead and the PI warm-up would otherwise start
    /// at ready, beside his first spoken ask.
    public static let liveCall = JarvisStartPriority()

    @MainActor
    public final class Hold {
        private weak var priority: JarvisStartPriority?
        private let id: Int

        fileprivate init(priority: JarvisStartPriority, id: Int) {
            self.priority = priority
            self.id = id
        }

        /// Safe to call more than once; only this hold is let go.
        public func release() {
            priority?.release(id)
            priority = nil
        }
    }

    private var holds: Set<Int> = []
    private var waiters: [Int: CheckedContinuation<Void, Never>] = [:]
    private var serial = 0

    public init() {}

    public var isHeld: Bool { !holds.isEmpty }

    public func hold() -> Hold {
        serial += 1
        holds.insert(serial)
        return Hold(priority: self, id: serial)
    }

    /// Returns at once when nothing holds, else once the last hold is released. A cancelled wait returns too, so the
    /// caller checks `Task.isCancelled` before it reads.
    public func clear() async {
        while isHeld, !Task.isCancelled {
            serial += 1
            let waiter = serial
            await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    if Task.isCancelled { return continuation.resume() }
                    waiters[waiter] = continuation
                }
            } onCancel: {
                Task { @MainActor in self.waiters.removeValue(forKey: waiter)?.resume() }
            }
        }
    }

    private func release(_ id: Int) {
        guard holds.remove(id) != nil, holds.isEmpty else { return }
        let waiting = waiters
        waiters = [:]
        waiting.sorted { $0.key < $1.key }.forEach { $0.value.resume() }
    }
}
