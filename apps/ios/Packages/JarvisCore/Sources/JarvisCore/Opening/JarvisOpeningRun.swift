import Foundation

/// The things the cold-start opening waits for, one progress mark each. The marks do not keep this order: see
/// `JarvisOpeningRun.progressMarks`.
public enum JarvisOpeningStep: Int, CaseIterable, Sendable {
    case unlocked, calendar, tasks, health, briefing

    static let data: [Self] = [.calendar, .tasks, .health, .briefing]
}

/// What is actually known about one step. A tick is lit only for `fresh`.
public enum JarvisOpeningStepStatus: Equatable, Sendable {
    case pending
    /// Read during this start: the server's or the iPhone's own current answer.
    case fresh
    /// Nothing to read here (no Health access, an older server, no client).
    case unavailable
    /// Dan turned it off (the card or every calendar hidden).
    case disabled
    case failed
}

public extension JarvisOpeningStepStatus {
    /// Calendar's open view. `read` is nil while still reading and false when the read failed or left a calendar out.
    /// Without the calendar list or its permission only the main calendar is read, so that is never "ready".
    static func calendar(read: Bool?, allHidden: Bool, mainCalendarOnly: Bool) -> Self? {
        if allHidden { return .disabled }
        guard let read else { return nil }
        return read && !mainCalendarOnly ? .fresh : .failed
    }

    /// Home's briefing: the server's answer, else the read's failure, else still waiting. A hidden card is not waited for.
    static func briefing(
        server: JarvisHomeBriefing.State?, failure: JarvisHomeBriefingStore.Failure?, isShown: Bool
    ) -> Self {
        guard isShown else { return .disabled }
        if let failure { return failure == .olderServer ? .unavailable : .failed }
        switch server {
        case nil: return .pending
        case .unavailable?: return .unavailable
        case .ready?, .empty?: return .fresh
        }
    }
}

/// The real counts and name the Ready line may show. A missing value is left out, never guessed.
public struct JarvisOpeningSummary: Equatable, Sendable {
    public var ownerName: String?
    public var events: Int?
    public var tasksDue: Int?
    public var steps: Int?

    public init(ownerName: String? = nil, events: Int? = nil, tasksDue: Int? = nil, steps: Int? = nil) {
        self.ownerName = ownerName
        self.events = events
        self.tasksDue = tasksDue
        self.steps = steps
    }

    /// The given name from a directory display name, "Dan Aakesen" or "Aakesen, Dan".
    public static func givenName(_ displayName: String) -> String? {
        let parts = displayName.split(separator: ",", maxSplits: 1).map(String.init)
        let given = parts.count == 2 ? parts[1] : displayName
        return given.split(whereSeparator: \.isWhitespace).first.map(String.init)
    }

    public func title(language: JarvisAppLanguage) -> String {
        guard let ownerName, !ownerName.isEmpty else {
            return JarvisNotesLocalization.string(.openingReady, language: language)
        }
        return String(format: JarvisNotesLocalization.string(.openingReadyNamed, language: language), ownerName)
    }

    /// "3 events · 2 tasks due · 9,006 steps". Zero steps are omitted: HealthKit answers zero when reading is refused.
    public func details(language: JarvisAppLanguage) -> String? {
        func text(_ count: Int, _ none: JarvisNotesLocalizationKey, _ one: JarvisNotesLocalizationKey,
                  _ many: JarvisNotesLocalizationKey) -> String {
            if count == 0 { return JarvisNotesLocalization.string(none, language: language) }
            if count == 1 { return JarvisNotesLocalization.string(one, language: language) }
            return String(format: JarvisNotesLocalization.string(many, language: language),
                          count.formatted(.number.locale(language.locale)))
        }
        var parts: [String] = []
        if let events { parts.append(text(events, .openingNoEvents, .openingOneEvent, .openingEvents)) }
        if let tasksDue { parts.append(text(tasksDue, .openingNoTasks, .openingOneTask, .openingTasks)) }
        if let steps, steps > 0 {
            parts.append(String(format: JarvisNotesLocalization.string(.openingSteps, language: language),
                                steps.formatted(.number.locale(language.locale))))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " \u{00b7} ")
    }
}

/// The opening's clock. Times come from the approved Gravity reference at the default Motion setting; other Motion
/// settings slow or speed them like every other transition. Reduce Motion (or Motion off) uses the still timings.
public struct JarvisOpeningTiming: Equatable, Sendable {
    /// How long after authentication the opening may stay at most, whatever is still loading.
    public static let dataWait: TimeInterval = 8

    public var ready: TimeInterval
    /// Ready and the burst wait at least this long after the unlocked opening is first seen, so every source still
    /// flies in however long Face ID took.
    public var gather: TimeInterval
    /// Ready shows this long before the burst into Home.
    public var hold: TimeInterval
    public var burst: TimeInterval
    /// When a read failed there is no Ready; the burst starts no earlier than this.
    public var failedBurst: TimeInterval
    /// Real seconds per choreography second.
    public var factor: Double
    public var isStill: Bool

    public static func make(motionScale: Double, reduceMotion: Bool) -> Self {
        if reduceMotion || !motionScale.isFinite || motionScale <= 0 {
            return .init(ready: 2.0, gather: 1.5, hold: 1.2, burst: 0.4, failedBurst: 3.2, factor: 1, isStill: true)
        }
        let factor = JarvisDesignTokens.Motion.durationFactor(scale: motionScale)
            / JarvisDesignTokens.Motion.durationFactor(scale: JarvisDesignTokens.Motion.defaultScale)
        return .init(ready: 3.15, gather: 2.25, hold: 0.7, burst: 0.85, failedBurst: 3.85, factor: factor,
                     isStill: false)
    }
}

/// When the opening shows Ready, bursts into Home and ends, in real seconds since it began. A nil burst means the
/// opening is still waiting for authentication.
public struct JarvisOpeningPlan: Equatable, Sendable {
    public var ready: TimeInterval?
    public var burst: TimeInterval?
    public var finish: TimeInterval?
    public var ending: JarvisOpeningRun.Ending?

    public static let waiting = Self()
}

/// One cold start's opening: what really happened, and the plan that follows from it. It holds no timer; the owner
/// schedules from `plan(_:)` after each event.
public struct JarvisOpeningRun: Equatable, Sendable {
    public enum Ending: Equatable, Sendable {
        /// A tap after unlock.
        case skipped
        /// A link or notification opened another page, or one that records.
        case routed
        /// The gate or the first run needs Dan: the particles disperse to it.
        case attention
    }

    static let skipFade: TimeInterval = 0.2
    static let attentionFade: TimeInterval = 0.6
    /// Ready is shown only when it can stay at least this long before the burst.
    static let minimumReady: TimeInterval = 0.25

    public private(set) var startedAt: Date?
    public private(set) var unlockedAt: Date?
    public private(set) var settledAt: Date?
    public private(set) var statuses: [JarvisOpeningStep: JarvisOpeningStepStatus] = [:]
    public var summary = JarvisOpeningSummary()
    private var ended: (ending: Ending, at: Date)?
    private var routedAt: Date?
    private var committed: JarvisOpeningPlan?

    public init() {}

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.startedAt == rhs.startedAt && lhs.unlockedAt == rhs.unlockedAt && lhs.settledAt == rhs.settledAt
            && lhs.statuses == rhs.statuses && lhs.summary == rhs.summary && lhs.ended?.ending == rhs.ended?.ending
            && lhs.ended?.at == rhs.ended?.at && lhs.routedAt == rhs.routedAt && lhs.committed == rhs.committed
    }

    public func status(of step: JarvisOpeningStep) -> JarvisOpeningStepStatus {
        statuses[step] ?? .pending
    }

    public var hasFailure: Bool { JarvisOpeningStep.data.contains { status(of: $0) == .failed } }

    /// The progress marks from left to right. They fill from the left whichever read answers first: current answers,
    /// then failed reads, then those with nothing to read here, then those still waited for.
    public var progressMarks: [JarvisOpeningStepStatus] {
        let statuses = JarvisOpeningStep.allCases.map { status(of: $0) }
        let groups: [[JarvisOpeningStepStatus]] = [[.fresh], [.failed], [.unavailable, .disabled], [.pending]]
        return groups.flatMap { group in statuses.filter(group.contains) }
    }

    public func elapsed(at date: Date) -> TimeInterval {
        startedAt.map { max(0, date.timeIntervalSince($0)) } ?? 0
    }

    public mutating func begin(at date: Date) {
        if startedAt == nil { startedAt = date }
    }

    /// Unlocks the opening, but only once it can be seen: Face ID makes the app inactive and can succeed before it is
    /// back in front. Until then nothing personal joins and no timer runs; the owner calls again when the cover lifts.
    public mutating func unlock(at date: Date, isCovered: Bool = false) {
        guard unlockedAt == nil, !isCovered else { return }
        unlockedAt = date
        statuses[.unlocked] = .fresh
    }

    /// A cover hides the opening only once it has been seen unlocked. Before that it holds nothing personal and stays
    /// up, moving, through Face ID's own inactive phase.
    public func isHidden(behindCover isCovered: Bool) -> Bool {
        isCovered && unlockedAt != nil
    }

    /// One read's answer. Nothing changes once Ready is on screen or the burst has started.
    public mutating func report(
        _ step: JarvisOpeningStep, _ status: JarvisOpeningStepStatus, count: Int? = nil,
        at date: Date, timing: JarvisOpeningTiming
    ) {
        guard step != .unlocked, status != .pending, ended == nil, committed == nil else { return }
        let plan = plan(timing)
        if let ready = plan.ready, elapsed(at: date) >= ready { return }
        statuses[step] = status
        let count = status == .fresh ? count : nil
        switch step {
        case .calendar: summary.events = count
        case .tasks: summary.tasksDue = count
        case .health: summary.steps = count
        case .unlocked, .briefing: break
        }
        if settledAt == nil, JarvisOpeningStep.data.allSatisfy({ self.status(of: $0) != .pending }) {
            settledAt = date
        }
    }

    /// A deep link or notification opens something other than Home; the opening ends once authentication has passed.
    /// An opening already ending keeps its plan: the gate and the shell open the link, not this.
    public mutating func routeAway(at date: Date) {
        if ended == nil, routedAt == nil { routedAt = date }
    }

    public mutating func end(_ ending: Ending, at date: Date) {
        // A tap skips only a seen opening that a route is not already ending.
        guard ended == nil, ending != .skipped || (unlockedAt != nil && routedAt == nil) else { return }
        ended = (ending, date)
    }

    /// The burst has started: the plan stays as it is now.
    public mutating func commitBurst(timing: JarvisOpeningTiming) {
        if ended == nil, committed == nil { committed = plan(timing) }
    }

    public func plan(_ timing: JarvisOpeningTiming) -> JarvisOpeningPlan {
        guard let start = startedAt else { return .waiting }
        let relative = { (date: Date) in max(0, date.timeIntervalSince(start)) }
        let fade = { (ending: Ending) in
            (ending == .attention ? Self.attentionFade : Self.skipFade) * timing.factor
        }
        guard let ended else { return scheduledPlan(timing) }
        let at = relative(ended.at)
        var plan = JarvisOpeningPlan(finish: at + fade(ended.ending), ending: ended.ending)
        // A tap only shortens the opening: it never outlasts the finish already set, and whatever has begun to show
        // or fade carries on instead of jumping back.
        if ended.ending == .skipped {
            let scheduled = scheduledPlan(timing)
            plan.finish = min(at + fade(.skipped), scheduled.finish ?? .infinity)
            plan.ready = scheduled.ready.flatMap { $0 - JarvisOpeningFrame.readyLead * timing.factor <= at ? $0 : nil }
            plan.burst = scheduled.burst.flatMap { $0 - JarvisOpeningFrame.burstLead * timing.factor <= at ? $0 : nil }
        }
        return plan
    }

    /// The plan while nothing has ended the opening early.
    private func scheduledPlan(_ timing: JarvisOpeningTiming) -> JarvisOpeningPlan {
        guard let start = startedAt, let unlockedAt else { return .waiting }
        let relative = { (date: Date) in max(0, date.timeIntervalSince(start)) }
        let unlocked = relative(unlockedAt)
        if let routedAt {
            return .init(finish: max(unlocked, relative(routedAt)) + Self.skipFade * timing.factor, ending: .routed)
        }
        if let committed { return committed }
        let latestBurst = max(unlocked, unlocked + JarvisOpeningTiming.dataWait - timing.burst * timing.factor)
        var ready: TimeInterval?
        var burst = latestBurst
        if let settledAt {
            let settled = max(relative(settledAt), unlocked + timing.gather * timing.factor)
            if hasFailure {
                burst = min(max(settled, timing.failedBurst * timing.factor), latestBurst)
            } else {
                let candidate = max(settled, timing.ready * timing.factor)
                if candidate + Self.minimumReady * timing.factor <= latestBurst {
                    ready = candidate
                    burst = min(candidate + timing.hold * timing.factor, latestBurst)
                }
            }
        }
        return .init(ready: ready, burst: burst, finish: burst + timing.burst * timing.factor)
    }
}

/// What one drawn frame of the opening needs, in choreography seconds.
public struct JarvisOpeningFrame: Equatable, Sendable {
    public var time: Double
    public var ready: Double?
    public var burst: Double?
    /// The whole layer's fade after a skip, a route away or a gate that needs Dan.
    public var opacity: Double
    /// Above 1 only while dispersing to the gate.
    public var zoom: Double
}

/// The layers' opacities. A milestone that is not scheduled fades nothing.
public extension JarvisOpeningFrame {
    /// How long before Ready and the burst the layers start to change.
    static let readyLead = 0.2, burstLead = 0.1

    private func progress(_ milestone: Double?, from: Double, to: Double) -> Double {
        milestone.map { JarvisGravityField.phase(time, $0 + from, $0 + to) } ?? 0
    }

    /// The source cards leave as the burst starts.
    var cardsOpacity: Double { 1 - progress(burst, from: -Self.burstLead, to: 0.15) }
    /// Reduce Motion's orb and chips fade through the burst.
    var stillOpacity: Double { 1 - progress(burst, from: 0, to: 0.3) }
    /// The progress ticks or the Ready line.
    var statusOpacity: Double { JarvisGravityField.phase(time, 0.15, 0.4) * cardsOpacity }
    /// The ticks make way for Ready.
    var ticksOpacity: Double { statusOpacity * (1 - progress(ready, from: -Self.readyLead, to: 0)) }
}

public extension JarvisOpeningRun {
    func frame(at date: Date, timing: JarvisOpeningTiming) -> JarvisOpeningFrame {
        let plan = plan(timing), elapsed = elapsed(at: date), factor = timing.factor
        var fade = 0.0
        if let ending = plan.ending, let finish = plan.finish {
            // A skip fades from the tap over what is left, so a shortened fade still starts full.
            let tapped = ending == .skipped ? ended.map { self.elapsed(at: $0.at) } : nil
            let from = tapped ?? finish - (ending == .attention ? Self.attentionFade : Self.skipFade) * factor
            fade = finish > from ? JarvisGravityField.phase(elapsed, from, finish) : 1
        }
        return JarvisOpeningFrame(
            time: elapsed / factor, ready: plan.ready.map { $0 / factor }, burst: plan.burst.map { $0 / factor },
            opacity: 1 - fade,
            zoom: plan.ending == .attention && !timing.isStill ? 1 + JarvisGravityField.easeInOut(fade) * 0.55 : 1)
    }
}
