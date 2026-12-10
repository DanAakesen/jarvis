import Foundation

/// One entry of the Watch's Up next timeline: the event it shows from `date` on, and how much the Smart Stack should
/// want it. Worked out from the agenda the Watch already holds, so no entry needs a read.
public struct WatchUpNextStep: Equatable, Sendable {
    public let date: Date
    public let event: JarvisTodayCalendarEntry?
    /// Zero to 100. Higher in the hour before the event and while it runs.
    public let relevanceScore: Float
    /// How long this score holds, from `date`.
    public let relevanceDuration: TimeInterval
}

public enum WatchUpNext {
    /// How long before an event the Smart Stack starts to raise the card.
    public static let leadTime: TimeInterval = 3600
    /// The events planned for; the snapshot carries three.
    public static let eventLimit = 3

    /// The events still to come or running, soonest first. All-day entries have no time to count to.
    public static func events(_ agenda: [JarvisTodayCalendarEntry]?, now: Date) -> [JarvisTodayCalendarEntry] {
        Array(JarvisTodayAgenda.upcoming(agenda ?? [], now: now).filter { $0.allDay != true }.prefix(eventLimit))
    }

    /// An entry now, then one where the card's content or relevance changes: an hour before each event, at its start
    /// and at its end, so a finished event is never shown as next. Never more than `3 * eventLimit + 1` entries. With
    /// `dayEnd` (midnight) nothing is planned from then on: the agenda is that day's, and the caller adds its own
    /// entry for the new day.
    public static func steps(_ agenda: [JarvisTodayCalendarEntry]?, now: Date, dayEnd: Date? = nil) -> [WatchUpNextStep] {
        let upcoming = events(agenda, now: now)
        var moments: Set<Date> = [now]
        for event in upcoming {
            for moment in [event.start.addingTimeInterval(-leadTime), event.start, event.end]
            where moment > now && moment < (dayEnd ?? .distantFuture) {
                moments.insert(moment)
            }
        }
        return moments.sorted().map { moment in
            guard let event = upcoming.first(where: { $0.end > moment }) else {
                return WatchUpNextStep(date: moment, event: nil, relevanceScore: 0, relevanceDuration: 0)
            }
            if moment >= event.start {
                return WatchUpNextStep(date: moment, event: event, relevanceScore: 100,
                                       relevanceDuration: event.end.timeIntervalSince(moment))
            }
            if moment >= event.start.addingTimeInterval(-leadTime) {
                return WatchUpNextStep(date: moment, event: event, relevanceScore: 60,
                                       relevanceDuration: event.start.timeIntervalSince(moment))
            }
            return WatchUpNextStep(date: moment, event: event, relevanceScore: 5,
                                   relevanceDuration: event.start.addingTimeInterval(-leadTime).timeIntervalSince(moment))
        }
    }

    /// Where the event sits between now and its end, for the bar under the headline: the share of the span that
    /// comes before the event starts (zero once it runs). Capped so the event keeps a visible part of the bar.
    public static func leadFraction(now: Date, event: JarvisTodayCalendarEntry) -> Double {
        let span = event.end.timeIntervalSince(now)
        guard span > 0, event.start > now else { return 0 }
        return min(event.start.timeIntervalSince(now) / span, 0.8)
    }
}
