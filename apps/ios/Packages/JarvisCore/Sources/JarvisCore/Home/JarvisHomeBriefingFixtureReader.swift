import Foundation

/// A briefing that never touches a server, for the fixture and UI-test builds of Home. It answers reads and feedback
/// like the backend: a vote changes the revision and stores the vote, a dismissal removes the message.
public actor JarvisHomeBriefingFixtureReader: JarvisHomeBriefingReading {
    private var briefing: JarvisHomeBriefing
    private var counter = 1

    public init(now: Date, state: JarvisHomeBriefing.State = .ready) {
        briefing = Self.make(now: now, state: state)
    }

    public static func make(now: Date, state: JarvisHomeBriefing.State = .ready) -> JarvisHomeBriefing {
        guard state == .ready else { return JarvisHomeBriefing(state: state, generatedAt: now, items: []) }
        func item(_ id: String, _ headline: String, _ body: String, _ highlights: [String], hours: Double) -> JarvisHomeBriefingItem {
            JarvisHomeBriefingItem(
                id: id, revision: "\(id)-1", headline: headline, body: body, highlights: highlights,
                expiresAt: now.addingTimeInterval(hours * 3_600)
            )
        }
        return JarvisHomeBriefing(state: .ready, generatedAt: now, items: [
            item("fixture-leave", "Leave by 14:10 for Aarhus",
                 "Your 15:00 with Mette is 45 minutes away and the E45 is slow. The train at 14:22 is the backup.",
                 ["14:10", "15:00"], hours: 3),
            item("fixture-invoice", "The Novaro invoice is due Friday",
                 "It is still unpaid and the reminder from the accountant came in this morning.",
                 ["due Friday"], hours: 8),
            item("fixture-sleep", "You slept 6 h 10 min",
                 "That is 50 minutes under your week. A lighter evening helps.",
                 ["6 h 10 min"], hours: 12)
        ])
    }

    public func read() async throws -> JarvisHomeBriefingClient.Reading {
        .briefing(briefing)
    }

    public func markSeen(id: String, expectedRevision: String) async throws -> JarvisHomeBriefingClient.Seeing {
        briefing.items.contains { $0.id == id && $0.revision == expectedRevision } ? .recorded : .stale
    }

    public func send(
        _ action: JarvisHomeBriefingAction, id: String, expectedRevision: String
    ) async throws -> JarvisHomeBriefingClient.Writing {
        guard let item = briefing.items.first(where: { $0.id == id }), item.revision == expectedRevision else {
            return .stale(current: briefing)
        }
        counter += 1
        var items = briefing.items
        switch action {
        case .dismiss:
            items.removeAll { $0.id == id }
        case .up, .down:
            let vote: JarvisHomeBriefingItem.Feedback = action == .up ? .up : .down
            items = items.map {
                $0.id == id
                    ? JarvisHomeBriefingItem(
                        id: $0.id, revision: "\($0.id)-\(counter)", headline: $0.headline, body: $0.body,
                        highlights: $0.highlights, expiresAt: $0.expiresAt, feedback: vote
                    )
                    : $0
            }
        }
        briefing = JarvisHomeBriefing(state: items.isEmpty ? .empty : .ready, generatedAt: briefing.generatedAt, items: items)
        return .briefing(briefing)
    }
}
