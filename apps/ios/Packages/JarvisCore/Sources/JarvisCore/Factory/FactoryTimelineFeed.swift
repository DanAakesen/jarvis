import Foundation

/// One project's timeline as kept for the session (#3005): shown at once on return, read again only when it is old,
/// something changed or Dan pulls. Older pages stay while they connect to the newest one.
public struct FactoryTimelineFeed: Equatable, Sendable {
    /// `legacy` is the releases list as before, only for a server without the timeline. `failed` is a first read that
    /// did not answer.
    public enum Display: Equatable, Sendable { case timeline, loading, failed, legacy }

    public private(set) var timeline: FactoryReleaseTimeline?
    /// When the request behind the newest page began.
    public private(set) var askedAt: Date?
    public private(set) var isUnsupported = false
    public private(set) var earlierFailed = false
    private var changedAt: Date?
    private var failedSince: Date?
    /// The server no longer knows a loaded page, so the next newest page stands alone.
    private var replacesPages = false

    public init() {}

    public var failed: Bool { failedSince != nil }

    public var display: Display {
        if timeline != nil { return .timeline }
        if isUnsupported { return .legacy }
        return failed ? .failed : .loading
    }

    public func required(now: Date) -> Date {
        max(FactoryReadPolicy.visitSince(now), changedAt ?? .distantPast)
    }

    public mutating func changed(at date: Date) {
        changedAt = changedAt.map { max($0, date) } ?? date
    }

    /// Ids of loaded releases changed: what is shown stays until a new first page replaces all of it.
    public mutating func dropPages(at date: Date) {
        replacesPages = true
        changed(at: date)
    }

    public mutating func accept(_ value: FactoryReleaseTimeline, askedAt date: Date?) {
        if let shown = askedAt, let date, date < shown { return }
        // A copy from before the ids changed is only kept, never merged in.
        let isNewer = date.map { $0 >= (changedAt ?? .distantPast) } ?? false
        if replacesPages && isNewer {
            timeline = value
            replacesPages = false
        } else {
            timeline = timeline.map { value.merged(over: $0) } ?? value
        }
        askedAt = date ?? askedAt
        isUnsupported = false
        if let failedSince, let date, date >= failedSince { self.failedSince = nil }
    }

    /// The page asked for before `cursor`, ignored once the loaded list has moved on.
    public mutating func append(_ page: FactoryReleaseTimeline, before cursor: String) {
        guard let loaded = timeline, loaded.nextBefore == cursor, loaded.project == page.project else { return }
        timeline = loaded.appending(page)
        earlierFailed = false
    }

    public mutating func failEarlier() { earlierFailed = true }

    public mutating func retryEarlier() { earlierFailed = false }

    public mutating func fail(asked: Date) {
        failedSince = failedSince.map { max($0, asked) } ?? asked
    }

    /// The server has no timeline, so nothing kept from one is shown.
    public mutating func markUnsupported() {
        self = FactoryTimelineFeed()
        isUnsupported = true
    }
}

/// One point's detail, read when it is opened.
public struct FactoryTimelineDetailFeed: Equatable, Sendable {
    /// `expired`: the server no longer keeps that observation or release, so the timeline has to be read again and
    /// this id is not asked for again. `tooLarge`: the answer is over what the server sends.
    public enum Failure: Equatable, Sendable { case failed, expired, tooLarge }

    public private(set) var detail: FactoryTimelineDetail?
    public private(set) var askedAt: Date?
    public private(set) var failure: Failure?

    public init() {}

    /// Now is one observation; an answer for another is never mixed in, and an older read never replaces a newer one.
    public mutating func accept(_ value: FactoryTimelineDetail, pointID: String, askedAt date: Date) {
        if let shown = askedAt, date < shown { return }
        guard (value.point?.id ?? value.now?.id) == pointID else {
            failure = value.point == nil ? .expired : .failed
            return
        }
        detail = value
        askedAt = date
        failure = nil
    }

    public mutating func fail(_ reason: Failure, askedAt date: Date? = nil) {
        if let shown = askedAt, let date, date < shown { return }
        failure = reason
    }

    public mutating func retry() { failure = nil }

    /// Later items of the detail shown; a page for another point or an earlier read is ignored.
    public mutating func appendItems(_ page: FactoryTimelineDetail, askedAt date: Date? = nil) {
        guard date == nil || date == askedAt, let shown = detail,
              (page.point?.id ?? page.now?.id) == (shown.point?.id ?? shown.now?.id) else { return }
        detail = shown.appendingItems(page)
    }

    /// Something moved after this was read, so where its items are now is not certain.
    public func isOutdated(changedAt: Date?) -> Bool {
        guard let askedAt, let changedAt else { return false }
        return askedAt < changedAt
    }
}
