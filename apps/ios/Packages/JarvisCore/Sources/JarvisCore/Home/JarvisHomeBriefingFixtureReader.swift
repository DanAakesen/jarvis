import Foundation

/// A briefing that never touches a server, for the fixture and UI-test builds of Home. It answers reads and receipts
/// like the backend.
public actor JarvisHomeBriefingFixtureReader: JarvisHomeBriefingReading {
    private var briefing: JarvisHomeBriefing

    public init(now: Date, state: JarvisHomeBriefing.State = .ready) {
        briefing = Self.make(now: now, state: state)
    }

    public static func make(now: Date, state: JarvisHomeBriefing.State = .ready) -> JarvisHomeBriefing {
        guard state == .ready else { return JarvisHomeBriefing(state: state, generatedAt: now, items: []) }
        func item(_ id: String, _ headline: String, _ body: String, _ highlights: [String], hours: Double) -> JarvisHomeBriefingItem {
            JarvisHomeBriefingItem(
                id: id, revision: "\(id)-1", headline: headline, body: body, highlights: highlights,
                expiresAt: now.addingTimeInterval(hours * 3_600), seen: false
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
}
