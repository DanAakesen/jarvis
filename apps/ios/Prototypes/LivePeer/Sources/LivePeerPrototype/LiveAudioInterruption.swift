/// The system's hold on the audio, from one source in one order. Following and reporting both happen on the main actor,
/// so a follower hears the state as it is and then every report, with nothing lost between the two.
@MainActor
public final class LiveAudioInterruption {
    private var isHeld = false
    private var followers: [Int: @MainActor (Bool) -> Void] = [:]
    private var serial = 0

    public init() {}

    /// Calls `follower` now and on every later report, until the returned closure is called.
    public func follow(_ follower: @escaping @MainActor (Bool) -> Void) -> @MainActor () -> Void {
        serial += 1
        let id = serial
        followers[id] = follower
        follower(isHeld)
        return { [weak self] in self?.followers[id] = nil }
    }

    /// A repeated report is passed on too: every end can mean the voice unit restarts.
    public func report(_ held: Bool) {
        isHeld = held
        for id in followers.keys.sorted() { followers[id]?(held) }
    }
}
