import Foundation
import Observation

/// Which replies Dan can actually see (#2992): placed rows that lie in the room between Chat's header and composer,
/// by most of a short one or a good part of a long one. Only a change of the set is observed, so scrolling costs no
/// redraw.
@MainActor
@Observable
public final class ChatShownRows {
    public nonisolated static let contentSpace = "chat.content"
    public static let enoughFraction = 0.6
    public static let enoughPoints = 160.0

    public private(set) var ids: Set<String> = []
    /// Top and bottom in the transcript's own content, so scrolling moves only the room.
    @ObservationIgnored private var frames: [String: ClosedRange<Double>] = [:]
    @ObservationIgnored private var alive: Set<String> = []
    @ObservationIgnored private var room: ClosedRange<Double>?

    public init() {}

    public func appeared(_ id: String) {
        alive.insert(id)
        update()
    }

    public func disappeared(_ id: String) {
        alive.remove(id)
        update()
    }

    public func placed(_ id: String, _ frame: ClosedRange<Double>) {
        frames[id] = frame
        update()
    }

    public func scrolled(top: Double, bottom: Double) {
        room = top < bottom ? top...bottom : nil
        update()
    }

    private func update() {
        var next: Set<String> = []
        if let room {
            for id in alive {
                guard let frame = frames[id] else { continue }
                let visible = min(frame.upperBound, room.upperBound) - max(frame.lowerBound, room.lowerBound)
                let height = frame.upperBound - frame.lowerBound
                // A row with nothing to draw is shown wherever it lies in the room.
                if visible >= min(height * Self.enoughFraction, Self.enoughPoints) { next.insert(id) }
            }
        }
        if next != ids { ids = next }
    }
}
