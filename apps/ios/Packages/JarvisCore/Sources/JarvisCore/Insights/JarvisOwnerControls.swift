import Foundation

// Owner controls that live inside existing pages: PI watches, spending, the conversation summary, Inbox follow-ups,
// reminders, outreach history, the PI monthly budget and this iPhone's voice settings. Every model decodes
// leniently: a missing or malformed value is nil ("not offered" or "unknown"), never zero, so a screen cannot show
// a number the backend did not send. Reads never write.

// MARK: - Watches

public struct JarvisWatchCoverage: Decodable, Equatable, Sendable {
    public let text: String?
    /// When the server last confirmed the watched page (an ISO timestamp), nil when it sent none. Not a flag.
    public let verifiedAt: String?
    public let gap: String?

    /// A gap always wins: a watch with a recorded gap is never shown as confirmed, whatever else was sent.
    public var isConfirmed: Bool { verifiedAt != nil && (gap ?? "").isEmpty }

    private enum CodingKeys: String, CodingKey { case url, verified, gap }

    public init(from decoder: Decoder) throws {
        if let plain = try? decoder.singleValueContainer().decode(String.self) {
            text = plain
            verifiedAt = nil
            gap = nil
            return
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        text = try? container.decodeIfPresent(String.self, forKey: .url)
        let stamp = try? container.decodeIfPresent(String.self, forKey: .verified)
        verifiedAt = stamp.flatMap { $0.isEmpty ? nil : $0 }
        gap = try? container.decodeIfPresent(String.self, forKey: .gap)
    }
}

public struct JarvisLastTold: Decodable, Equatable, Sendable {
    public let at: String
    public let kind: String?
    public let messageId: String?
    public let link: String?
}

public struct JarvisDerivedWatch: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let why: String?
    public let change: String?
    public let stop: String?
    public let address: String?
    public let checkedAt: String?
    public let nextCheckAt: String?
    public let coverage: JarvisWatchCoverage?
    public let lastTold: JarvisLastTold?
    public let looksToday: Int?
    public let costMonthDkk: Double?
}

public struct JarvisStandingWatch: Decodable, Equatable, Sendable, Identifiable {
    public let name: String
    public let title: String
    public let excerpt: String?
    public let nextLook: String?
    public let lastLook: String?
    public let looksToday: Int?
    public let costMonthDkk: Double?
    public var id: String { name }
}

public struct JarvisStoppedWatch: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let closedAt: String?
    public let reason: String?
    public let byOwner: Bool?
}

public enum JarvisPriorityCoverage: String, Equatable, Sendable {
    case covered, uncovered, unknown
}

public struct JarvisWatchPriority: Decodable, Equatable, Sendable, Identifiable {
    public let section: String?
    public let text: String
    public let coverageStatus: String?
    public let covered: Bool?
    public var id: String { "\(section ?? "")|\(text)" }

    /// A priority is "uncovered" only when the backend says so; anything unclear stays "unknown".
    public var coverage: JarvisPriorityCoverage {
        switch coverageStatus {
        case "covered": .covered
        case "uncovered": .uncovered
        default: .unknown
        }
    }
}

public struct JarvisWatchTotals: Decodable, Equatable, Sendable {
    public let activeCount: Int?
    public let uncoveredPriorityCount: Int?
    public let unknownPriorityCount: Int?
    public let looksToday: Int?
    public let costTodayDkk: Double?
    public let costMonthDkk: Double?
}

public struct JarvisWatchesSnapshot: Decodable, Equatable, Sendable {
    public let asOf: String?
    public let paused: Bool?
    public let priorityCoverageStatus: String?
    public let pictureUnavailable: Bool?
    public let standingUnavailable: Bool?
    public let prioritiesUnavailable: Bool?
    public let costBasis: String?
    public let derived: [JarvisDerivedWatch]
    public let standing: [JarvisStandingWatch]
    public let stopped: [JarvisStoppedWatch]
    public let priorities: [JarvisWatchPriority]
    public let totals: JarvisWatchTotals?

    private enum CodingKeys: String, CodingKey {
        case asOf, paused, priorityCoverageStatus, pictureUnavailable, standingUnavailable, prioritiesUnavailable
        case costBasis, derived, standing, stopped, priorities, totals
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        asOf = try? c.decodeIfPresent(String.self, forKey: .asOf)
        paused = try? c.decodeIfPresent(Bool.self, forKey: .paused)
        priorityCoverageStatus = try? c.decodeIfPresent(String.self, forKey: .priorityCoverageStatus)
        pictureUnavailable = try? c.decodeIfPresent(Bool.self, forKey: .pictureUnavailable)
        standingUnavailable = try? c.decodeIfPresent(Bool.self, forKey: .standingUnavailable)
        prioritiesUnavailable = try? c.decodeIfPresent(Bool.self, forKey: .prioritiesUnavailable)
        costBasis = try? c.decodeIfPresent(String.self, forKey: .costBasis)
        derived = (try? c.decodeIfPresent(JarvisLossyArray<JarvisDerivedWatch>.self, forKey: .derived))?.elements ?? []
        standing = (try? c.decodeIfPresent(JarvisLossyArray<JarvisStandingWatch>.self, forKey: .standing))?.elements ?? []
        stopped = (try? c.decodeIfPresent(JarvisLossyArray<JarvisStoppedWatch>.self, forKey: .stopped))?.elements ?? []
        priorities = (try? c.decodeIfPresent(JarvisLossyArray<JarvisWatchPriority>.self, forKey: .priorities))?.elements ?? []
        totals = try? c.decodeIfPresent(JarvisWatchTotals.self, forKey: .totals)
    }

    public var uncoveredCount: Int { priorities.filter { $0.coverage == .uncovered }.count }
    public var unknownCount: Int { priorities.filter { $0.coverage == .unknown }.count }
    /// True when the backend could not read the picture, so "no watches" would be a guess.
    public var isIncomplete: Bool { pictureUnavailable == true || standingUnavailable == true }
}

// MARK: - Spending

public struct JarvisSpendSurface: Decodable, Equatable, Sendable {
    public let spentDkk: Double?
    public let turns: Int?
    public let wakes: Int?
    public let entries: Int?
    public let unverifiedTurns: Int?
    public let unverifiedEntries: Int?
    public let conservativeCapReserveDkk: Double?
    public let verified: Bool?
    public let basis: String?
    public let note: String?

    public var unverifiedCount: Int? { unverifiedTurns ?? unverifiedEntries }
}

/// The calendar month one ledger is counted in, and the zone whose midnight starts it.
public struct JarvisSpendPeriod: Decodable, Equatable, Sendable {
    public let key: String
    public let timeZone: String?

    /// "Copenhagen" for "Europe/Copenhagen"; "UTC" stays as is.
    public var zoneName: String? {
        guard let timeZone, !timeZone.isEmpty else { return nil }
        return timeZone.split(separator: "/").last.map { $0.replacingOccurrences(of: "_", with: " ") }
    }
}

public struct JarvisSpendingBreakdown: Decodable, Equatable, Sendable {
    public static let surfaceOrder = ["pi", "proactive", "realtime", "mai"]

    public let period: String?
    /// Each ledger's own month: `pi` (PI chat), `usage` (Voice) and `proactive` (Copenhagen month). Absent on an older server.
    public let periods: [String: JarvisSpendPeriod]
    public let effectiveCapDkk: Double?
    public let defaultCapDkk: Double?
    public let capOverridden: Bool?
    public let overlapNote: String?
    public let surfaces: [String: JarvisSpendSurface]

    private enum CodingKeys: String, CodingKey {
        case period, periods, effectiveCapDkk, defaultCapDkk, capOverridden, overlapNote, surfaces
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        period = try? c.decodeIfPresent(String.self, forKey: .period)
        var ledgers: [String: JarvisSpendPeriod] = [:]
        if let raw = try? c.decodeIfPresent([String: JarvisLossyOne<JarvisSpendPeriod>].self, forKey: .periods) {
            for (key, value) in raw { if let period = value.value { ledgers[key] = period } }
        }
        periods = ledgers
        effectiveCapDkk = try? c.decodeIfPresent(Double.self, forKey: .effectiveCapDkk)
        defaultCapDkk = try? c.decodeIfPresent(Double.self, forKey: .defaultCapDkk)
        capOverridden = try? c.decodeIfPresent(Bool.self, forKey: .capOverridden)
        overlapNote = try? c.decodeIfPresent(String.self, forKey: .overlapNote)
        var out: [String: JarvisSpendSurface] = [:]
        if let raw = try? c.decodeIfPresent([String: JarvisLossyOne<JarvisSpendSurface>].self, forKey: .surfaces) {
            for (key, value) in raw { if let surface = value.value { out[key] = surface } }
        }
        surfaces = out
    }

    /// Voice (Realtime) and MAI are summed by the server from the same `/usage` entries as the Tasks report, so they
    /// carry the same stored estimates. PI chat and Proactive come from their own turn ledgers, which the monthly
    /// caps count against, and stay as the server counted them.
    public static let usageLedgerSurfaces: Set<String> = ["realtime", "mai"]

    /// Whether a surface's amount may be shown. A usage-ledger surface follows the Tasks report: while the server
    /// does not vouch for its stored costs (`JarvisUsagePricing.vouchesForHistory`) the amount is withheld.
    public static func showsAmount(forSurface key: String, usageCostsVouched: Bool) -> Bool {
        usageCostsVouched || !usageLedgerSurfaces.contains(key)
    }

    /// Only the surfaces the backend sent, in a fixed order.
    public var orderedSurfaces: [(key: String, surface: JarvisSpendSurface)] {
        Self.surfaceOrder.compactMap { key in surfaces[key].map { (key, $0) } }
    }

    /// The month a surface was counted in. Without `periods` every surface falls back to `period` and no zone is claimed.
    public func period(forSurface key: String) -> JarvisSpendPeriod? {
        let ledger = key == "proactive" ? "proactive" : (key == "pi" ? "pi" : "usage")
        if let own = periods[ledger] { return own }
        return period.map { JarvisSpendPeriod(key: $0, timeZone: nil) }
    }

    /// The month every shown surface agrees on; nil when they sit in different months (a month boundary that has
    /// passed in Copenhagen but not yet in UTC), so no single month may be claimed for the panel.
    public var commonPeriodKey: String? {
        let keys = Set(orderedSurfaces.compactMap { period(forSurface: $0.key)?.key })
        if keys.isEmpty { return period }
        return keys.count == 1 ? keys.first : nil
    }
}

/// One value that may fail to decode without failing its container.
struct JarvisLossyOne<Value: Decodable>: Decodable {
    let value: Value?
    init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
}

// MARK: - Conversation memory summary status

public struct JarvisConversationSummaryStatus: Decodable, Equatable, Sendable {
    public enum State: String, Equatable, Sendable { case empty, current, outdated, unverified, unavailable }

    public struct Budget: Decodable, Equatable, Sendable {
        public let limit: Int?
        public let usedLast24h: Int?
    }

    public let stateRaw: String?
    public let updatedAt: String?
    public let latestMessageAt: String?
    public let freshnessVerified: Bool?
    public let budget: Budget?
    public let hasSummary: Bool

    /// An unknown or missing state is never shown as "current".
    public var state: State { stateRaw.flatMap(State.init(rawValue:)) ?? .unverified }

    private enum CodingKeys: String, CodingKey {
        case summary, state, updatedAt, latestMessageAt, freshnessVerified, budget
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        stateRaw = try? c.decodeIfPresent(String.self, forKey: .state)
        updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
        latestMessageAt = try? c.decodeIfPresent(String.self, forKey: .latestMessageAt)
        freshnessVerified = try? c.decodeIfPresent(Bool.self, forKey: .freshnessVerified)
        budget = try? c.decodeIfPresent(Budget.self, forKey: .budget)
        hasSummary = ((try? c.decodeIfPresent(String.self, forKey: .summary)) ?? nil).map { !$0.isEmpty } ?? false
    }
}

// MARK: - Inbox follow-ups

public struct JarvisInboxStatus: Decodable, Equatable, Sendable {
    public struct Items: Decodable, Equatable, Sendable {
        public let live: Int?
        public let nudgedLast7Days: Int?
        public let thumbsUp: Int?
        public let thumbsDown: Int?
    }

    public struct Spend: Decodable, Equatable, Sendable {
        public let dailyCeiling: Double?
        public let today: Double?
        public let last30Days: Double?
        public let basis: String?
    }

    public struct Resurfaced: Decodable, Equatable, Sendable, Identifiable {
        public let itemId: String
        public let path: String
        public let lastNudgedAt: String
        public let lastFeedback: String?
        public var id: String { itemId }
    }

    public struct Rating: Decodable, Equatable, Sendable, Identifiable {
        public let itemId: String
        public let path: String
        public let rating: String
        public let ratedAt: String
        public var id: String { itemId }
    }

    public let nudgesEnabled: Bool?
    public let items: Items?
    public let spend: Spend?
    public let resurfaced: [Resurfaced]
    public let recentRatings: [Rating]
    public let lastAuditDay: String?
    public let lastWeeklyReviewDay: String?

    private enum CodingKeys: String, CodingKey {
        case nudgesEnabled, items, spend, activity, lastAuditDay, lastWeeklyReviewDay
    }

    private enum ActivityKeys: String, CodingKey { case resurfaced, recentRatings }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nudgesEnabled = try? c.decodeIfPresent(Bool.self, forKey: .nudgesEnabled)
        items = try? c.decodeIfPresent(Items.self, forKey: .items)
        spend = try? c.decodeIfPresent(Spend.self, forKey: .spend)
        lastAuditDay = try? c.decodeIfPresent(String.self, forKey: .lastAuditDay)
        lastWeeklyReviewDay = try? c.decodeIfPresent(String.self, forKey: .lastWeeklyReviewDay)
        if let a = try? c.nestedContainer(keyedBy: ActivityKeys.self, forKey: .activity) {
            resurfaced = (try? a.decodeIfPresent(JarvisLossyArray<Resurfaced>.self, forKey: .resurfaced))?.elements ?? []
            recentRatings = (try? a.decodeIfPresent(JarvisLossyArray<Rating>.self, forKey: .recentRatings))?.elements ?? []
        } else {
            resurfaced = []
            recentRatings = []
        }
    }
}

// MARK: - Reminders

public struct JarvisReminder: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let revision: String
    public let title: String
    public let state: String
    public let fireAt: String?
    public let localTime: String?
    public let cadence: String?
    public let recurring: Bool
    public let untilTaskDone: Bool
    public let nextOccurrenceAt: String?
    public let deliveryStatus: String?
    public let sendAttempts: Int?
    public let canCancel: Bool
    public let requiresSeriesConfirmation: Bool
    public let supportedScopes: [String]
    public let reason: String?

    private enum CodingKeys: String, CodingKey {
        case id, revision, title, state, schedule, delivery, cancelGuard, reason
    }

    private enum ScheduleKeys: String, CodingKey {
        case fireAt, localTime, cadence, recurring, untilTaskDone, nextOccurrenceAt
    }

    private enum DeliveryKeys: String, CodingKey { case status, sendAttempts }
    private enum GuardKeys: String, CodingKey { case canCancel, requiresSeriesConfirmation, supportedScopes }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        revision = try c.decode(String.self, forKey: .revision)
        title = try c.decode(String.self, forKey: .title)
        state = try c.decode(String.self, forKey: .state)
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? nil
        let s = try? c.nestedContainer(keyedBy: ScheduleKeys.self, forKey: .schedule)
        fireAt = (try? s?.decodeIfPresent(String.self, forKey: .fireAt)) ?? nil
        localTime = (try? s?.decodeIfPresent(String.self, forKey: .localTime)) ?? nil
        cadence = (try? s?.decodeIfPresent(String.self, forKey: .cadence)) ?? nil
        recurring = ((try? s?.decodeIfPresent(Bool.self, forKey: .recurring)) ?? nil) ?? false
        untilTaskDone = ((try? s?.decodeIfPresent(Bool.self, forKey: .untilTaskDone)) ?? nil) ?? false
        nextOccurrenceAt = (try? s?.decodeIfPresent(String.self, forKey: .nextOccurrenceAt)) ?? nil
        let d = try? c.nestedContainer(keyedBy: DeliveryKeys.self, forKey: .delivery)
        deliveryStatus = (try? d?.decodeIfPresent(String.self, forKey: .status)) ?? nil
        sendAttempts = (try? d?.decodeIfPresent(Int.self, forKey: .sendAttempts)) ?? nil
        let g = try? c.nestedContainer(keyedBy: GuardKeys.self, forKey: .cancelGuard)
        // Without a guard the app cannot know cancelling is safe, so it never offers it.
        canCancel = ((try? g?.decodeIfPresent(Bool.self, forKey: .canCancel)) ?? nil) ?? false
        requiresSeriesConfirmation = ((try? g?.decodeIfPresent(Bool.self, forKey: .requiresSeriesConfirmation)) ?? nil) ?? false
        supportedScopes = ((try? g?.decodeIfPresent([String].self, forKey: .supportedScopes)) ?? nil) ?? []
    }

    public var isActive: Bool { ["scheduled", "sending", "retrying"].contains(state) }
}

public struct JarvisReminderList: Decodable, Equatable, Sendable {
    public let available: Bool
    public let reminders: [JarvisReminder]

    public init(available: Bool, reminders: [JarvisReminder]) {
        self.available = available
        self.reminders = reminders
    }

    private enum CodingKeys: String, CodingKey { case available, reminders }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        available = (try? c.decodeIfPresent(Bool.self, forKey: .available)) ?? true
        reminders = (try? c.decodeIfPresent(JarvisLossyArray<JarvisReminder>.self, forKey: .reminders))?.elements ?? []
    }
}

public enum JarvisReminderCancelScope: String, Sendable { case single, series }

public enum JarvisReminderCancelResult: Equatable, Sendable {
    case cancelled(JarvisReminder?)
    /// The reminder changed or cannot be cancelled any more; the newest copy (when sent) replaces the listed one.
    case rejected(code: String, current: JarvisReminder?)
}

// MARK: - Outreach history

public struct JarvisOutreachRecord: Decodable, Equatable, Sendable, Identifiable {
    /// How one channel handled the message: `sent`, `failed` or `skipped`, with the server's reason.
    public struct Delivery: Decodable, Equatable, Sendable {
        public let channel: String
        public let status: String
        public let reason: String?

        public init(channel: String, status: String, reason: String? = nil) {
            self.channel = channel
            self.status = status
            self.reason = reason
        }
    }

    public let id: String
    public let title: String
    public let body: String?
    public let why: String?
    public let category: String?
    public let tier: String?
    public let pushedAt: String?
    public let createdAt: String
    public let rating: String?
    public let ratingNote: String?
    public let ratedAt: String?
    /// The Proactive finding this message came from; the server keeps its rating and the finding's in step.
    public let itemId: String?
    public let messageId: String?
    public let delivery: [Delivery]
    /// The server's version of this vote (its rating and note), when it supplies one. Sent back as `expectedRevision` so a
    /// write never replaces a vote or note it has not seen; nil from an older server, which keeps last-writer-wins.
    public let revision: String?

    public static let noteLimit = 400
    /// The server returns at most this many messages, from the last 90 days.
    public static let listLimit = 50

    private enum CodingKeys: String, CodingKey {
        case id, title, body, why, category, tier, pushedAt, createdAt, rating, ratingNote, ratedAt, itemId, messageId, delivery, revision
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        body = (try? c.decodeIfPresent(String.self, forKey: .body)) ?? nil
        why = (try? c.decodeIfPresent(String.self, forKey: .why)) ?? nil
        category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? nil
        tier = (try? c.decodeIfPresent(String.self, forKey: .tier)) ?? nil
        pushedAt = (try? c.decodeIfPresent(String.self, forKey: .pushedAt)) ?? nil
        createdAt = try c.decode(String.self, forKey: .createdAt)
        rating = (try? c.decodeIfPresent(String.self, forKey: .rating)) ?? nil
        ratingNote = (try? c.decodeIfPresent(String.self, forKey: .ratingNote)) ?? nil
        ratedAt = (try? c.decodeIfPresent(String.self, forKey: .ratedAt)) ?? nil
        itemId = (try? c.decodeIfPresent(String.self, forKey: .itemId)) ?? nil
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId)
        delivery = (try? c.decodeIfPresent(JarvisLossyArray<Delivery>.self, forKey: .delivery))?.elements ?? []
        revision = (try? c.decodeIfPresent(String.self, forKey: .revision)).flatMap { $0?.isEmpty == false ? $0 : nil }
    }

    public init(
        id: String, title: String, body: String? = nil, why: String? = nil, category: String? = nil, tier: String? = nil,
        pushedAt: String? = nil, createdAt: String, rating: String? = nil, ratingNote: String? = nil,
        ratedAt: String? = nil, itemId: String? = nil, messageId: String? = nil, delivery: [Delivery] = [], revision: String? = nil
    ) {
        self.id = id; self.title = title; self.body = body; self.why = why; self.category = category; self.tier = tier
        self.pushedAt = pushedAt; self.createdAt = createdAt; self.rating = rating; self.ratingNote = ratingNote
        self.ratedAt = ratedAt; self.itemId = itemId; self.messageId = messageId; self.delivery = delivery; self.revision = revision
    }

    public var isRated: Bool { rating == "up" || rating == "down" }

    /// This message as the backend holds it after a save whose linked mirror failed. The rated time and the revision are not
    /// known, so they are left empty instead of invented.
    public func rated(up: Bool, note: String?) -> JarvisOutreachRecord {
        JarvisOutreachRecord(
            id: id, title: title, body: body, why: why, category: category, tier: tier, pushedAt: pushedAt,
            createdAt: createdAt, rating: up ? "up" : "down", ratingNote: note, ratedAt: nil, itemId: itemId,
            messageId: messageId, delivery: delivery
        )
    }

    /// A note the server accepts: at most 400 characters (counted as code points, as the server does) and no control or
    /// format characters, which are invisible. Pass the note as it will be sent.
    public static func noteProblem(_ note: String) -> NoteProblem? {
        if note.unicodeScalars.count > noteLimit { return .tooLong }
        let hidden = note.unicodeScalars.contains { [.control, .format].contains($0.properties.generalCategory) }
        return hidden ? .hiddenCharacter : nil
    }

    public enum NoteProblem: Equatable, Sendable { case tooLong, hiddenCharacter }

    /// Whether `other` is this message as the server stored it after a rating: same id, same rating.
    public func confirms(rating up: Bool, from other: JarvisOutreachRecord) -> Bool {
        other.id == id && other.rating == (up ? "up" : "down")
    }

    /// The reason to show: nothing when the server sent the stock sentence, repeated the title or repeated the body.
    public var reasonToShow: String? {
        guard let reason = why?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty else { return nil }
        let lowered = reason.lowercased()
        let stock = "sent by pi after its own review of what matters now."
        if lowered == stock || lowered == title.lowercased() { return nil }
        if let body, body.lowercased().contains(lowered) { return nil }
        return reason
    }

    /// A server word as a label, as on Windows: `_`, `.` and `-` runs become one space and the first letter is capital.
    public static func label(_ value: String?) -> String {
        guard let value else { return "" }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var text = ""
        var inSeparator = false
        for character in trimmed {
            if "_.-".contains(character) {
                if !inSeparator { text.append(" ") }
                inSeparator = true
            } else {
                text.append(character)
                inSeparator = false
            }
        }
        return text.prefix(1).uppercased() + text.dropFirst()
    }

    public enum DeliveryState: Equatable, Sendable { case sent, failed, none }

    public struct DeliverySummary: Equatable, Sendable {
        public let state: DeliveryState
        public let text: String
    }

    /// What happened to the message, said once and the same as on Windows: each channel and its outcome joined by " · ",
    /// the push time on a push channel that sent, the reason for a failure or a skip, and the push time again when the
    /// server recorded it but no push channel reports it. `pushedTime` is the push time as the owner reads it, or nil.
    public func deliverySummary(pushedTime: String?) -> DeliverySummary {
        let pushed = pushedTime.flatMap { $0.isEmpty ? nil : $0 }
        guard !delivery.isEmpty else {
            return pushed.map { DeliverySummary(state: .sent, text: "Sent at \($0)") }
                ?? DeliverySummary(state: .none, text: "No delivery was recorded.")
        }
        func isPush(_ channel: String) -> Bool { channel.lowercased().hasPrefix("push") }
        let parts = delivery.map { entry -> String in
            let channel = Self.label(entry.channel).isEmpty ? "Delivery" : Self.label(entry.channel)
            let reason = Self.label(entry.reason).lowercased()
            switch entry.status {
            case "sent": return channel + " sent" + (pushed != nil && isPush(channel) ? " at \(pushed!)" : "")
            case "failed": return channel + " failed" + (reason.isEmpty ? "" : ": \(reason)")
            case "skipped": return channel + " skipped" + (reason.isEmpty ? "" : ": \(reason)")
            default: return entry.status.isEmpty ? channel : "\(channel) \(entry.status)"
            }
        }
        let failed = delivery.contains { $0.status == "failed" }
        let sent = delivery.contains { $0.status == "sent" }
        let unplaced = pushed != nil && !delivery.contains { isPush($0.channel) && $0.status == "sent" }
        let text = parts.joined(separator: " · ") + (unplaced && sent ? " · Pushed at \(pushed!)" : "")
        return DeliverySummary(state: failed ? .failed : (sent ? .sent : .none), text: text)
    }

    /// The push time as it reads next to the message: a clock time on the day the message was created, else the day and
    /// time. Nil when the server sent none or it cannot be read; never a guess.
    public func pushedMoment(language: JarvisAppLanguage, calendar: Calendar = .current) -> String? {
        moment(pushedAt, language: language, calendar: calendar)
    }

    /// The time the row shows on its right: the push time, else the creation time, in the device's zone.
    public func rowMoment(language: JarvisAppLanguage, calendar: Calendar = .current) -> String? {
        moment(pushedAt ?? createdAt, language: language, calendar: calendar)
    }

    /// When the owner rated it, read like the push time.
    public func ratedMoment(language: JarvisAppLanguage, calendar: Calendar = .current) -> String? {
        moment(ratedAt, language: language, calendar: calendar)
    }

    private func moment(_ value: String?, language: JarvisAppLanguage, calendar: Calendar) -> String? {
        guard let value, let at = JarvisInsightsDates.parse(value) else { return nil }
        if let created = JarvisInsightsDates.parse(createdAt),
           JarvisInsightsDates.dayKey(created, in: calendar) == JarvisInsightsDates.dayKey(at, in: calendar) {
            return JarvisInsightsDates.template(at, "jmm", language: language, in: calendar)
        }
        return JarvisInsightsDates.template(at, "d MMM jmm", language: language, in: calendar)
    }
}

/// Which messages the Log lists: ones still waiting for a rating, or ones already rated. The same two lists as on
/// Windows, from the same server rows.
public enum JarvisOutreachFilter: String, CaseIterable, Sendable, Identifiable {
    case toReview
    case reviewed

    public var id: String { rawValue }

    public func matches(_ record: JarvisOutreachRecord) -> Bool {
        switch self {
        case .toReview: !record.isRated
        case .reviewed: record.isRated
        }
    }

    public static func counts(_ records: [JarvisOutreachRecord]) -> (toReview: Int, reviewed: Int) {
        let reviewed = records.filter(\.isRated).count
        return (records.count - reviewed, reviewed)
    }

    /// Newest first, grouped by the day on this phone each message was created (Today, Yesterday, then the date), as on
    /// Windows. A message with no readable time sorts last under "Undated".
    public static func dayGroups(
        _ records: [JarvisOutreachRecord], now: Date, language: JarvisAppLanguage, calendar: Calendar = .current
    ) -> [JarvisOutreachDayGroup] {
        let todayKey = JarvisInsightsDates.dayKey(now, in: calendar)
        let yesterdayKey = JarvisInsightsDates.dayKey(
            calendar.date(byAdding: .day, value: -1, to: now) ?? now.addingTimeInterval(-86_400), in: calendar
        )
        let dated = records.enumerated().map { ($0.offset, $0.element, JarvisInsightsDates.parse($0.element.createdAt)) }
        let ordered = dated.sorted { left, right in
            let l = left.2?.timeIntervalSince1970 ?? 0
            let r = right.2?.timeIntervalSince1970 ?? 0
            return l == r ? left.0 < right.0 : l > r
        }
        var groups: [JarvisOutreachDayGroup] = []
        for (_, record, date) in ordered {
            let key = date.map { JarvisInsightsDates.dayKey($0, in: calendar) } ?? "undated"
            if let last = groups.last, last.id == key {
                groups[groups.count - 1].records.append(record)
                continue
            }
            let title: String
            if key == todayKey {
                title = JarvisInsightsLocalization.string(.today, language: language)
            } else if key == yesterdayKey {
                title = JarvisInsightsLocalization.string(.yesterday, language: language)
            } else if let date {
                title = JarvisInsightsDates.template(date, "EEE d MMM", language: language, in: calendar)
            } else {
                title = "Undated"
            }
            groups.append(JarvisOutreachDayGroup(id: key, title: title, records: [record]))
        }
        return groups
    }
}

public struct JarvisOutreachDayGroup: Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public internal(set) var records: [JarvisOutreachRecord]
}

// MARK: - PI monthly budget

public struct JarvisPiBudget: Decodable, Equatable, Sendable {
    public struct Spend: Decodable, Equatable, Sendable {
        public let period: String?
        public let spentDkk: Double?
        public let conservativeReserveDkk: Double?
        public let remainingDkk: Double?
        public let turns: Int?
        public let unverifiedTurns: Int?
        public let verified: Bool?
    }

    /// DKK with up to two decimals: the backend accepts 125.50.
    public let effectiveCapDkk: Double
    public let defaultCapDkk: Double
    public let overrideCapDkk: Double?
    public let overridden: Bool
    public let revision: String
    public let minimumDkk: Double
    public let maximumDkk: Double
    /// `nil` when the ledger could not be read: never shown as zero spent.
    public let spend: Spend?

    private enum CodingKeys: String, CodingKey {
        case effectiveCapDkk, defaultCapDkk, overrideCapDkk, overridden, revision, bounds, spend
    }

    private enum BoundsKeys: String, CodingKey { case minimumDkk, maximumDkk }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        effectiveCapDkk = try c.decode(Double.self, forKey: .effectiveCapDkk)
        defaultCapDkk = try c.decode(Double.self, forKey: .defaultCapDkk)
        overrideCapDkk = (try? c.decodeIfPresent(Double.self, forKey: .overrideCapDkk)) ?? nil
        overridden = (try? c.decodeIfPresent(Bool.self, forKey: .overridden)) ?? (overrideCapDkk != nil)
        revision = try c.decode(String.self, forKey: .revision)
        let b = try c.nestedContainer(keyedBy: BoundsKeys.self, forKey: .bounds)
        minimumDkk = try b.decode(Double.self, forKey: .minimumDkk)
        maximumDkk = try b.decode(Double.self, forKey: .maximumDkk)
        spend = (try? c.decodeIfPresent(Spend.self, forKey: .spend)) ?? nil
    }

    public var range: ClosedRange<Double> { minimumDkk...max(minimumDkk, maximumDkk) }

    /// A cap the backend accepts: finite, inside the bounds and at most two decimals. Returns it rounded to cents.
    public func validCap(_ value: Double) -> Double? {
        guard value.isFinite else { return nil }
        let cents = (value * 100).rounded()
        guard abs(value * 100 - cents) < 1e-6 else { return nil }
        let normalized = cents / 100
        return range.contains(normalized) ? normalized : nil
    }

    /// "125.50" or "100": whole amounts stay whole.
    public static func display(_ dkk: Double) -> String {
        dkk.rounded() == dkk ? String(Int(dkk)) : String(format: "%.2f", dkk)
    }
}

public enum JarvisPiBudgetWrite: Equatable, Sendable {
    case saved(JarvisPiBudget)
    case conflict(JarvisPiBudget?)
}

// MARK: - Voice settings (this iPhone, scope=iphone, contract v3; v1 only against a server that does not know v3)

/// One entry of `options.voiceModels`: a voice model the server knows and whether this backend can start it now.
public struct JarvisVoiceModelOffer: Equatable, Sendable {
    public let id: VoiceModelChoice
    public let available: Bool

    public init(id: VoiceModelChoice, available: Bool) {
        self.id = id
        self.available = available
    }
}

/// One voice Live 1.2 can speak with, as the server labels it.
public struct JarvisLiveVoiceOption: Decodable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let detail: String?
}

/// The Live 1.2 choices, shared with Windows and never taken from the Realtime settings.
public struct JarvisLiveVoiceValues: Equatable, Sendable {
    public var voice: String
    public var startupGreetingEnabled: Bool
    /// Nil is the service default. Reasoning and verbosity apply to the background work Live delegates.
    public var reasoningEffort: String?
    public var verbosity: String?

    public init(voice: String, startupGreetingEnabled: Bool, reasoningEffort: String? = nil, verbosity: String? = nil) {
        self.voice = voice
        self.startupGreetingEnabled = startupGreetingEnabled
        self.reasoningEffort = reasoningEffort
        self.verbosity = verbosity
    }
}

/// The Live 1.2 block of a v4 answer: the saved choices and what the server can apply to the next call.
public struct JarvisLiveVoiceSettings: Equatable, Sendable {
    public let values: JarvisLiveVoiceValues
    public let voices: [JarvisLiveVoiceOption]
    public let reasoningEfforts: [String]
    public let verbosities: [String]
    public let offersStartupGreeting: Bool
}

/// Changed Live 1.2 fields only.
public struct JarvisLiveVoicePatch: Equatable, Sendable {
    public var voice: String?
    public var startupGreetingEnabled: Bool?
    /// `.some(nil)` sends null, which returns the field to the service default.
    public var reasoningEffort: String??
    public var verbosity: String??

    public init() {}

    public var isEmpty: Bool {
        voice == nil && startupGreetingEnabled == nil && reasoningEffort == nil && verbosity == nil
    }

    var body: [String: JarvisJSONValue] {
        var body: [String: JarvisJSONValue] = [:]
        if let voice { body["voice"] = .string(voice) }
        if let startupGreetingEnabled { body["startupGreetingEnabled"] = .bool(startupGreetingEnabled) }
        if let reasoningEffort { body["reasoningEffort"] = reasoningEffort.map { .string($0) } ?? .null }
        if let verbosity { body["verbosity"] = verbosity.map { .string($0) } ?? .null }
        return body
    }
}

public struct JarvisVoiceSettings: Decodable, Equatable, Sendable {
    public let revision: String
    public let voice: String
    public let turnDetectionEagerness: String
    public let startupGreetingEnabled: Bool
    public let noiseReduction: String
    public let interruptResponse: Bool
    public let speed: Double
    /// The voice model the next call uses, one choice shared with Windows. Nil when an answer carries none, or one this build does not know.
    public let voiceModel: VoiceModelChoice?
    /// False while iPhone and Windows still hold different earlier choices (a new choice from either sets both). Nil on a server that keeps a model per device.
    public let voiceModelShared: Bool?
    /// `options.voiceModels`. Nil when an answer carries none. Models this build does not know are left out.
    public let voiceModels: [JarvisVoiceModelOffer]?
    public let voices: [String]
    public let eagernessChoices: [String]
    public let noiseReductionChoices: [String]
    public let speedRange: ClosedRange<Double>
    public let speedStep: Double
    /// The Live 1.2 choices this iPhone's calls use. Nil on a server without contract v4.
    public let live: JarvisLiveVoiceSettings?
    /// What iPhone and Windows still read differently (`unsharedSettings`, and `voiceModelShared` for the model).
    public let unshared: Set<JarvisVoiceField>

    private enum CodingKeys: String, CodingKey {
        case revision, scope, voice, turnDetectionEagerness, startupGreetingEnabled, noiseReduction, interruptResponse
        case speed, voiceModel, voiceModelShared, unsharedSettings, options, live
    }

    private enum OptionKeys: String, CodingKey { case voices, turnDetectionEagerness, noiseReduction, speed, voiceModels, live }
    private struct SpeedBounds: Decodable { let min: Double; let max: Double; let step: Double }
    private struct RawOffer: Decodable { let id: String; let available: Bool }
    private struct RawLive: Decodable {
        let voice: String
        let startupGreetingEnabled: Bool
        let reasoningEffort: String?
        let verbosity: String?
    }
    private struct RawLiveOptions: Decodable {
        let voices: [JarvisLiveVoiceOption]
        let reasoningEfforts: [String]
        let verbosities: [String]
        let startupGreeting: Bool
    }

    /// Live 1.2 can be started now: the server lists it as available. A list without Live means it is not offered.
    public var liveIsAvailable: Bool { voiceModels?.first { $0.id == .live }?.available ?? false }

    /// True when the answer speaks the voice model contract (v3). A read without it is refused.
    public var choosesVoiceModel: Bool { voiceModel != nil && voiceModels != nil }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // The server echoes the scope it answered for. Another device's settings are never shown or saved as this one's.
        if let scope = try c.decodeIfPresent(String.self, forKey: .scope), scope != "iphone" {
            throw DecodingError.dataCorruptedError(forKey: .scope, in: c, debugDescription: "voice settings of another scope")
        }
        revision = try c.decode(String.self, forKey: .revision)
        voice = try c.decode(String.self, forKey: .voice)
        turnDetectionEagerness = try c.decode(String.self, forKey: .turnDetectionEagerness)
        startupGreetingEnabled = try c.decode(Bool.self, forKey: .startupGreetingEnabled)
        noiseReduction = try c.decode(String.self, forKey: .noiseReduction)
        interruptResponse = try c.decode(Bool.self, forKey: .interruptResponse)
        speed = try c.decode(Double.self, forKey: .speed)
        voiceModel = ((try? c.decodeIfPresent(String.self, forKey: .voiceModel)) ?? nil).flatMap(VoiceModelChoice.init(rawValue:))
        voiceModelShared = (try? c.decodeIfPresent(Bool.self, forKey: .voiceModelShared)) ?? nil
        let names = ((try? c.decodeIfPresent([String].self, forKey: .unsharedSettings)) ?? nil) ?? []
        unshared = Set(names.compactMap(JarvisVoiceField.init(rawValue:)) + (voiceModelShared == false ? [.voiceModel] : []))
        let o = try? c.nestedContainer(keyedBy: OptionKeys.self, forKey: .options)
        voiceModels = ((try? o?.decodeIfPresent([RawOffer].self, forKey: .voiceModels)) ?? nil).map { offers in
            offers.compactMap { offer in
                VoiceModelChoice(rawValue: offer.id).map { JarvisVoiceModelOffer(id: $0, available: offer.available) }
            }
        }
        voices = ((try? o?.decodeIfPresent([String].self, forKey: .voices)) ?? nil) ?? Self.fallbackVoices
        eagernessChoices = ((try? o?.decodeIfPresent([String].self, forKey: .turnDetectionEagerness)) ?? nil)
            ?? ["auto", "low", "medium", "high"]
        noiseReductionChoices = ((try? o?.decodeIfPresent([String].self, forKey: .noiseReduction)) ?? nil)
            ?? ["near_field", "far_field", "off"]
        let bounds = ((try? o?.decodeIfPresent(SpeedBounds.self, forKey: .speed)) ?? nil)
        speedRange = bounds.map { $0.min...max($0.min, $0.max) } ?? 0.25...1.5
        speedStep = bounds?.step ?? 0.05
        let saved = (try? c.decodeIfPresent(RawLive.self, forKey: .live)) ?? nil
        let offered = (try? o?.decodeIfPresent(RawLiveOptions.self, forKey: .live)) ?? nil
        live = saved.flatMap { saved in
            offered.map { offered in
                JarvisLiveVoiceSettings(
                    values: JarvisLiveVoiceValues(
                        voice: saved.voice, startupGreetingEnabled: saved.startupGreetingEnabled,
                        reasoningEffort: saved.reasoningEffort, verbosity: saved.verbosity
                    ),
                    voices: offered.voices, reasoningEfforts: offered.reasoningEfforts,
                    verbosities: offered.verbosities, offersStartupGreeting: offered.startupGreeting
                )
            }
        }
    }

    static let fallbackVoices = ["cedar", "marin", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"]
}

/// Changed fields only: the iPhone sends exactly what the owner edited, never the whole form.
public struct JarvisVoiceSettingsPatch: Equatable, Sendable {
    public var voice: String?
    public var turnDetectionEagerness: String?
    public var startupGreetingEnabled: Bool?
    public var noiseReduction: String?
    public var interruptResponse: Bool?
    public var speed: Double?
    public var voiceModel: VoiceModelChoice?
    public var live: JarvisLiveVoicePatch?

    public init() {}

    public var isEmpty: Bool {
        voice == nil && turnDetectionEagerness == nil && startupGreetingEnabled == nil && noiseReduction == nil
            && interruptResponse == nil && speed == nil && voiceModel == nil && (live?.isEmpty ?? true)
    }

    /// Drops every edit that equals the saved value, so only real changes are ever sent.
    public func normalized(against saved: JarvisVoiceSettings) -> JarvisVoiceSettingsPatch {
        var patch = self
        if patch.voice == saved.voice { patch.voice = nil }
        if patch.turnDetectionEagerness == saved.turnDetectionEagerness { patch.turnDetectionEagerness = nil }
        if patch.startupGreetingEnabled == saved.startupGreetingEnabled { patch.startupGreetingEnabled = nil }
        if patch.noiseReduction == saved.noiseReduction { patch.noiseReduction = nil }
        if patch.interruptResponse == saved.interruptResponse { patch.interruptResponse = nil }
        if let speed = patch.speed, abs(speed - saved.speed) <= 0.0001 { patch.speed = nil }
        if patch.voiceModel == saved.voiceModel { patch.voiceModel = nil }
        if var live = patch.live, let values = saved.live?.values {
            if live.voice == values.voice { live.voice = nil }
            if live.startupGreetingEnabled == values.startupGreetingEnabled { live.startupGreetingEnabled = nil }
            if let effort = live.reasoningEffort, effort == values.reasoningEffort { live.reasoningEffort = nil }
            if let verbosity = live.verbosity, verbosity == values.verbosity { live.verbosity = nil }
            patch.live = live.isEmpty ? nil : live
        }
        return patch
    }

    func body(expectedRevision: String) -> [String: JarvisJSONValue] {
        var body: [String: JarvisJSONValue] = [
            "scope": .string("iphone"), "expectedRevision": .string(expectedRevision),
        ]
        if let voice { body["voice"] = .string(voice) }
        if let turnDetectionEagerness { body["turnDetectionEagerness"] = .string(turnDetectionEagerness) }
        if let startupGreetingEnabled { body["startupGreetingEnabled"] = .bool(startupGreetingEnabled) }
        if let noiseReduction { body["noiseReduction"] = .string(noiseReduction) }
        if let interruptResponse { body["interruptResponse"] = .bool(interruptResponse) }
        if let speed { body["speed"] = .number(speed) }
        if let voiceModel { body["voiceModel"] = .string(voiceModel.rawValue) }
        if let live, !live.isEmpty { body["live"] = .object(live.body) }
        return body
    }
}

public enum JarvisVoiceSettingsWrite: Equatable, Sendable {
    case saved(JarvisVoiceSettings)
    case conflict(JarvisVoiceSettings?)
    /// The server cannot start the chosen voice model. Nothing was saved; `current` is what the server has now.
    case unavailable(message: String, current: JarvisVoiceSettings?)
}

/// The monthly PI cap the owner is choosing: their own amount, or the standard one from the server.
public enum JarvisBudgetCap: Equatable, Sendable {
    case custom(Double)
    case standard
}

extension JarvisPiBudget {
    public var capValue: JarvisBudgetCap { overridden ? .custom(effectiveCapDkk) : .standard }
}

/// One setting of the voice form. The names are the server's, as `unsharedSettings` lists them.
public enum JarvisVoiceField: String, CaseIterable, Sendable {
    case voice, turnDetectionEagerness, startupGreetingEnabled, noiseReduction, interruptResponse, speed, voiceModel
    case liveVoice, liveStartupGreeting, liveReasoningEffort, liveVerbosity
}

/// The whole voice form as one comparable value. The patch sent to the server holds the fields that differ and the
/// fields picked here: the server drops Windows' own earlier value of a sent setting, so picking the shown value
/// again shares it.
public struct JarvisVoiceValues: Equatable, Sendable {
    public var voice: String
    public var turnDetectionEagerness: String
    public var startupGreetingEnabled: Bool
    public var noiseReduction: String
    public var interruptResponse: Bool
    public var speed: Double
    /// Nil only for an answer that carries no voice model.
    public var voiceModel: VoiceModelChoice?
    /// Nil against a server without contract v4.
    public var live: JarvisLiveVoiceValues?
    /// Fields picked here and not yet saved. Empty in anything read from the server.
    public var chosen: Set<JarvisVoiceField> = []
    /// What the two devices still read differently. Only in a value read from the server: it is not part of the form,
    /// so `==` leaves it out.
    var unshared: Set<JarvisVoiceField> = []
    /// Only on the answer to a save: settings its refused attempts showed as set elsewhere. A choice waiting behind
    /// that save is compared with what was sent, which cannot tell: the other device may have set that same value,
    /// and naming a setting does not mean the server accepted it. Not part of `==` either.
    private(set) var setElsewhere: Set<JarvisVoiceField> = []

    public static func == (lhs: JarvisVoiceValues, rhs: JarvisVoiceValues) -> Bool {
        lhs.chosen == rhs.chosen && !JarvisVoiceField.allCases.contains { lhs.differs($0, from: rhs) }
    }

    public init(
        voice: String, turnDetectionEagerness: String, startupGreetingEnabled: Bool,
        noiseReduction: String, interruptResponse: Bool, speed: Double, voiceModel: VoiceModelChoice? = nil,
        live: JarvisLiveVoiceValues? = nil
    ) {
        self.voice = voice
        self.turnDetectionEagerness = turnDetectionEagerness
        self.startupGreetingEnabled = startupGreetingEnabled
        self.noiseReduction = noiseReduction
        self.interruptResponse = interruptResponse
        self.speed = Self.quantized(speed)
        self.voiceModel = voiceModel
        self.live = live
    }

    public init(_ settings: JarvisVoiceSettings) {
        self.init(
            voice: settings.voice, turnDetectionEagerness: settings.turnDetectionEagerness,
            startupGreetingEnabled: settings.startupGreetingEnabled, noiseReduction: settings.noiseReduction,
            interruptResponse: settings.interruptResponse, speed: settings.speed,
            voiceModel: settings.choosesVoiceModel ? settings.voiceModel : nil,
            live: settings.live?.values
        )
        unshared = settings.unshared
    }

    /// Speed compares to four places, so a slider value and the saved value are equal when they should be.
    public static func quantized(_ speed: Double) -> Double { (speed * 10_000).rounded() / 10_000 }

    /// Only the fields that differ from `saved`, and the ones picked here.
    public func patch(against saved: JarvisVoiceValues) -> JarvisVoiceSettingsPatch {
        func sends(_ field: JarvisVoiceField) -> Bool { chosen.contains(field) || differs(field, from: saved) }
        var patch = JarvisVoiceSettingsPatch()
        if sends(.voice) { patch.voice = voice }
        if sends(.turnDetectionEagerness) { patch.turnDetectionEagerness = turnDetectionEagerness }
        if sends(.startupGreetingEnabled) { patch.startupGreetingEnabled = startupGreetingEnabled }
        if sends(.noiseReduction) { patch.noiseReduction = noiseReduction }
        if sends(.interruptResponse) { patch.interruptResponse = interruptResponse }
        if sends(.speed) { patch.speed = speed }
        if let voiceModel, sends(.voiceModel) { patch.voiceModel = voiceModel }
        if let live, saved.live != nil {
            var change = JarvisLiveVoicePatch()
            if sends(.liveVoice) { change.voice = live.voice }
            if sends(.liveStartupGreeting) { change.startupGreetingEnabled = live.startupGreetingEnabled }
            if sends(.liveReasoningEffort) { change.reasoningEffort = .some(live.reasoningEffort) }
            if sends(.liveVerbosity) { change.verbosity = .some(live.verbosity) }
            if !change.isEmpty { patch.live = change }
        }
        return patch
    }

    func differs(_ field: JarvisVoiceField, from other: JarvisVoiceValues) -> Bool {
        switch field {
        case .voice: voice != other.voice
        case .turnDetectionEagerness: turnDetectionEagerness != other.turnDetectionEagerness
        case .startupGreetingEnabled: startupGreetingEnabled != other.startupGreetingEnabled
        case .noiseReduction: noiseReduction != other.noiseReduction
        case .interruptResponse: interruptResponse != other.interruptResponse
        case .speed: speed != other.speed
        case .voiceModel: voiceModel != other.voiceModel
        case .liveVoice: live?.voice != other.live?.voice
        case .liveStartupGreeting: live?.startupGreetingEnabled != other.live?.startupGreetingEnabled
        case .liveReasoningEffort: live?.reasoningEffort != other.live?.reasoningEffort
        case .liveVerbosity: live?.verbosity != other.live?.verbosity
        }
    }

    private mutating func take(_ field: JarvisVoiceField, from other: JarvisVoiceValues) {
        switch field {
        case .voice: voice = other.voice
        case .turnDetectionEagerness: turnDetectionEagerness = other.turnDetectionEagerness
        case .startupGreetingEnabled: startupGreetingEnabled = other.startupGreetingEnabled
        case .noiseReduction: noiseReduction = other.noiseReduction
        case .interruptResponse: interruptResponse = other.interruptResponse
        case .speed: speed = other.speed
        case .voiceModel: voiceModel = other.voiceModel
        case .liveVoice: if let source = other.live { live?.voice = source.voice }
        case .liveStartupGreeting:
            if let source = other.live { live?.startupGreetingEnabled = source.startupGreetingEnabled }
        case .liveReasoningEffort: if let source = other.live { live?.reasoningEffort = source.reasoningEffort }
        case .liveVerbosity: if let source = other.live { live?.verbosity = source.verbosity }
        }
    }

    /// This server read as the answer to a save, replacing any marks an earlier answer left.
    func marking(_ elsewhere: Set<JarvisVoiceField>) -> JarvisVoiceValues {
        var answer = self
        answer.setElsewhere = elsewhere
        return answer
    }

    func settingsSet(since base: JarvisVoiceValues) -> [JarvisVoiceField] {
        JarvisVoiceField.allCases.filter { wasSet($0, since: base) }
    }

    /// Set elsewhere after `base` was read: the value moved, or one the two devices read differently is now shared.
    /// The latter is a new choice even when this iPhone reads the same value as before.
    private func wasSet(_ field: JarvisVoiceField, since base: JarvisVoiceValues) -> Bool {
        setElsewhere.contains(field) || differs(field, from: base)
            || (base.unshared.contains(field) && !unshared.contains(field))
    }

    /// The fields picked or edited here since `base` that another device has set to something else in `latest`. The
    /// newer value stays: they are not written over it.
    func superseded(by latest: JarvisVoiceValues, since base: JarvisVoiceValues) -> [JarvisVoiceField] {
        JarvisVoiceField.allCases.filter {
            (chosen.contains($0) || differs($0, from: base))
                && latest.wasSet($0, since: base) && latest.differs($0, from: self)
        }
    }

    /// Rebases a draft built on `from` onto `next`. A field set elsewhere takes the newer value and is no longer
    /// sent; every other field keeps what the owner did here.
    public static func merged(draft: JarvisVoiceValues, from: JarvisVoiceValues, onto next: JarvisVoiceValues) -> JarvisVoiceValues {
        var result = next
        result.unshared = []
        for field in JarvisVoiceField.allCases where !next.wasSet(field, since: from) {
            if draft.differs(field, from: from) { result.take(field, from: draft) }
            if draft.chosen.contains(field), !from.chosen.contains(field) { result.chosen.insert(field) }
        }
        return result
    }
}

/// A tiny encodable JSON value for request bodies that mix types.
enum JarvisJSONValue: Encodable, Equatable, Sendable {
    case string(String)
    case bool(Bool)
    case number(Double)
    case null
    case object([String: JarvisJSONValue])

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .null: try container.encodeNil()
        case .object(let value): try container.encode(value)
        }
    }
}

// MARK: - Daily limit usage

public struct JarvisDailyLimitUsage: Decodable, Equatable, Sendable {
    public struct Stream: Decodable, Equatable, Sendable {
        public let used: Int?
        public let limit: Int?
        public let remaining: Int?
        public let disabledByLimit: Bool?
    }

    public let outreach: Stream?
    public let xWatchChecks: Stream?
}

public struct JarvisDailyLimits: Decodable, Equatable, Sendable {
    public let resetAt: String?
    public let usage: JarvisDailyLimitUsage?
}

// MARK: - Client

public final class JarvisOwnerControlsClient: Sendable {
    private let client: JarvisClient
    static let responseLimit = 1_000_000

    public init(client: JarvisClient) {
        self.client = client
    }

    public func watches() async throws -> JarvisWatchesSnapshot {
        try await get(["pi", "watches"])
    }

    public func spending() async throws -> JarvisSpendingBreakdown? {
        struct Envelope: Decodable { let spending: JarvisSpendingBreakdown? }
        let envelope: Envelope = try await get(["pi", "status"])
        return envelope.spending
    }

    /// Reads the saved summary only. It never asks the backend to write a new one.
    public func conversationSummary() async throws -> JarvisConversationSummaryStatus {
        try await get(["conversation", "summary"])
    }

    public func inboxStatus() async throws -> JarvisInboxStatus {
        try await get(["inbox", "status"])
    }

    public func dailyLimits() async throws -> JarvisDailyLimits {
        try await get(["proactive", "limits"])
    }

    public func reminders() async throws -> JarvisReminderList {
        try await get(["proactive", "reminders"])
    }

    public func cancelReminder(
        _ reminder: JarvisReminder,
        scope: JarvisReminderCancelScope
    ) async throws -> JarvisReminderCancelResult {
        guard reminder.canCancel, reminder.supportedScopes.contains(scope.rawValue),
              let id = reminder.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed), !reminder.id.contains("/") else {
            throw JarvisInsightsError.invalidRequest
        }
        struct Body: Encodable { let expectedRevision: String; let scope: String; let confirmSeries: Bool? }
        let body = Body(
            expectedRevision: reminder.revision,
            scope: scope.rawValue,
            confirmSeries: scope == .series ? true : nil
        )
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["proactive", "reminders", id, "cancel"],
            body: try JSONEncoder().encode(body),
            idempotent: false,
            additionalSuccessStatuses: [409]
        )
        struct Reply: Decodable { let error: String?; let reminder: JarvisReminder? }
        let reply = try? JSONDecoder().decode(Reply.self, from: response.body)
        if response.statusCode == 409 {
            return .rejected(code: reply?.error ?? "reminder_changed", current: reply?.reminder)
        }
        guard response.statusCode == 200 else { throw JarvisInsightsError.invalidResponse }
        return .cancelled(reply?.reminder)
    }

    public func outreach(limit: Int = JarvisOutreachRecord.listLimit) async throws -> [JarvisOutreachRecord] {
        guard (1...JarvisOutreachRecord.listLimit).contains(limit) else { throw JarvisInsightsError.invalidRequest }
        struct Envelope: Decodable { let outreach: JarvisLossyArray<JarvisOutreachRecord> }
        let envelope: Envelope = try await get(["proactive", "outreach"], query: [URLQueryItem(name: "limit", value: String(limit))])
        return envelope.outreach.elements
    }

    /// Rates one outreach message and saves the note with it. Sending the same rating and note again is harmless on
    /// the backend. The answer counts only when the server returns the same message with the rating that was sent;
    /// anything else is `invalidResponse`, so a rating is never shown as saved on a guess.
    /// The write is always guarded: it carries `expectedRevision` (the message's `revision` as it was read), and the server
    /// writes only while the vote is still that, or already what is asked for, and otherwise answers 409:
    /// `JarvisInsightsError/outreachRatingChanged`. There is no unguarded form, so a server that gives no revision can
    /// never be written blind.
    public func rateOutreach(id: String, up: Bool, note: String?, expectedRevision: String) async throws -> JarvisOutreachRecord {
        guard let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed), !id.contains("/") else {
            throw JarvisInsightsError.invalidRequest
        }
        let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed, JarvisOutreachRecord.noteProblem(trimmed) != nil { throw JarvisInsightsError.invalidRequest }
        struct Body: Encodable { let rating: String; let note: String?; let expectedRevision: String }
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["proactive", "outreach", encoded, "feedback"],
            body: try JSONEncoder().encode(Body(
                rating: up ? "up" : "down", note: (trimmed?.isEmpty ?? true) ? nil : trimmed, expectedRevision: expectedRevision
            )),
            idempotent: true,
            additionalSuccessStatuses: [503, 409]
        )
        try JarvisLinkedFeedback.check(response)
        let record: JarvisOutreachRecord = try decode(response)
        guard record.id.lowercased() == id.lowercased(), record.rating == (up ? "up" : "down") else {
            throw JarvisInsightsError.invalidResponse
        }
        return record
    }

    public func piBudget() async throws -> JarvisPiBudget {
        try await get(["settings", "pi-budget"])
    }

    /// `monthlyCapDkk == nil` resets to the default cap. A stale revision is `.conflict` with the newest values.
    public func updatePiBudget(monthlyCapDkk: Double?, expectedRevision: String) async throws -> JarvisPiBudgetWrite {
        struct Body: Encodable {
            let monthlyCapDkk: Double?
            let expectedRevision: String
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: Keys.self)
                if let monthlyCapDkk { try c.encode(monthlyCapDkk, forKey: .monthlyCapDkk) } else { try c.encodeNil(forKey: .monthlyCapDkk) }
                try c.encode(expectedRevision, forKey: .expectedRevision)
            }
            enum Keys: String, CodingKey { case monthlyCapDkk, expectedRevision }
        }
        let response = try await client.performAuthenticatedRequest(
            method: .patch,
            path: ["settings", "pi-budget"],
            body: try JSONEncoder().encode(Body(monthlyCapDkk: monthlyCapDkk, expectedRevision: expectedRevision)),
            idempotent: false,
            additionalSuccessStatuses: [409]
        )
        if response.statusCode == 409 {
            struct Conflict: Decodable { let current: JarvisPiBudget? }
            return .conflict((try? JSONDecoder().decode(Conflict.self, from: response.body))?.current)
        }
        return .saved(try decode(response))
    }

    // MARK: Home briefing

    /// The status, ceiling and "ask again" requests live on `JarvisHomeBriefingClient` (Insights/JarvisHomeBriefingStatus.swift),
    /// which shares the transport of this client.
    var homeBriefing: JarvisHomeBriefingClient { JarvisHomeBriefingClient(client: client) }

    /// The server's wording when it does not know `version=4` yet. Only this exact refusal is asked again as v3;
    /// any other 400, a 404, a timeout or a malformed answer is a failure the caller must show.
    static let version3VoiceRefusal =
        "version must be 1, 2 or 3; version 2 requires scope=windows and version 3 requires scope=windows or iphone"

    private static func isVoiceRefusal(_ body: Data, _ wording: String) -> Bool {
        struct Refusal: Decodable { let error: String }
        guard body.count <= 4_096, let refusal = try? JSONDecoder().decode(Refusal.self, from: body) else { return false }
        return refusal.error == wording
    }

    private static func voiceQuery(version: Int) -> [URLQueryItem] {
        [URLQueryItem(name: "scope", value: "iphone"), URLQueryItem(name: "version", value: String(version))]
    }

    /// Reads this iPhone's voice settings. Settings asks for contract v4 (the Live 1.2 choices) and takes v3 from a
    /// server that does not know it. A server without a voice model is a failure: nothing older is read in its place.
    /// `fresh` is the read made when a call starts, which needs only the model and so asks for v3: no cache, one
    /// bounded attempt and no retries, so Dan's tap never waits long.
    public func voiceSettings(fresh: Bool = false) async throws -> JarvisVoiceSettings {
        var response = try await readVoice(version: fresh ? 3 : 4, fresh: fresh)
        if !fresh, response.statusCode == 400, Self.isVoiceRefusal(response.body, Self.version3VoiceRefusal) {
            response = try await readVoice(version: 3, fresh: fresh)
        }
        switch response.statusCode {
        case 404:
            throw JarvisClientError.httpStatus(404)
        case 400:
            throw JarvisClientError.httpStatus(400)
        default:
            let settings: JarvisVoiceSettings = try decode(response)
            guard settings.choosesVoiceModel else { throw JarvisInsightsError.invalidResponse }
            return settings
        }
    }

    static let freshVoiceReadTimeout = Duration.seconds(8)

    private func readVoice(version: Int, fresh: Bool) async throws -> HTTPResponse {
        try await client.performAuthenticatedRequest(
            method: .get,
            path: ["settings", "voice"],
            queryItems: Self.voiceQuery(version: version),
            headers: fresh ? ["Cache-Control": "no-cache"] : [:],
            idempotent: !fresh,
            additionalSuccessStatuses: [400, 404],
            timeout: fresh ? Self.freshVoiceReadTimeout : nil
        )
    }

    /// `version4` asks for the Live 1.2 choices in the answer; a patch that changes one always does.
    public func updateVoiceSettings(
        _ patch: JarvisVoiceSettingsPatch, expectedRevision: String, version4: Bool = false
    ) async throws -> JarvisVoiceSettingsWrite {
        guard !patch.isEmpty else { throw JarvisInsightsError.invalidRequest }
        var version = version4 || patch.live != nil ? 4 : 3
        var response = try await sendVoicePatch(patch, expectedRevision: expectedRevision, version: version)
        if version == 4, response.statusCode == 400,
           Self.isVoiceRefusal(response.body, Self.version3VoiceRefusal) {
            // A server without v4 cannot save a Live choice: nothing is sent in part and reported as saved.
            guard patch.live == nil else { throw JarvisClientError.httpStatus(400) }
            version = 3
            response = try await sendVoicePatch(patch, expectedRevision: expectedRevision, version: version)
        }
        return try voiceWrite(response, version: version, changesLive: patch.live != nil)
    }

    private func sendVoicePatch(
        _ patch: JarvisVoiceSettingsPatch, expectedRevision: String, version: Int
    ) async throws -> HTTPResponse {
        try await client.performAuthenticatedRequest(
            method: .patch,
            path: ["settings", "voice"],
            queryItems: Self.voiceQuery(version: version),
            body: try JSONEncoder().encode(patch.body(expectedRevision: expectedRevision)),
            idempotent: false,
            additionalSuccessStatuses: [400, 409, 422]
        )
    }

    private func voiceWrite(_ response: HTTPResponse, version: Int, changesLive: Bool) throws -> JarvisVoiceSettingsWrite {
        // A `current` without the Live block would blank the Live rows, so it is dropped and read again instead.
        func usable(_ current: JarvisVoiceSettings?) -> JarvisVoiceSettings? {
            version == 4 && current?.live == nil ? nil : current
        }
        switch response.statusCode {
        case 400:
            throw JarvisClientError.httpStatus(400)
        case 409:
            struct Conflict: Decodable { let current: JarvisVoiceSettings? }
            return .conflict(usable((try? JSONDecoder().decode(Conflict.self, from: response.body))?.current))
        case 422:
            struct Refusal: Decodable { let error: String; let message: String?; let current: JarvisVoiceSettings? }
            guard let refusal = try? JSONDecoder().decode(Refusal.self, from: response.body) else {
                throw JarvisInsightsError.invalidResponse
            }
            let message: String
            if refusal.error == "voice_model_unavailable" {
                message = refusal.message ?? ""
            } else if changesLive {
                message = refusal.message.flatMap { $0.isEmpty ? nil : $0 } ?? VoiceModelCopy.liveSettingRefused
            } else {
                throw JarvisInsightsError.invalidResponse
            }
            return .unavailable(message: message, current: usable(refusal.current))
        default:
            return .saved(try decode(response))
        }
    }

    // 404 means "this backend does not offer it (yet)": shown as unavailable, never as an empty list. A 503 is a
    // recoverable server state: it surfaces as the retryable "offline" failure, never as a missing route.
    private func get<Value: Decodable>(_ path: [String], query: [URLQueryItem] = []) async throws -> Value {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: path,
            queryItems: query,
            idempotent: true,
            additionalSuccessStatuses: [404]
        )
        if response.statusCode == 404 { throw JarvisClientError.httpStatus(404) }
        return try decode(response)
    }

    private func decode<Value: Decodable>(_ response: HTTPResponse) throws -> Value {
        guard response.statusCode == 200, response.body.count <= Self.responseLimit,
              let value = try? JSONDecoder().decode(Value.self, from: response.body) else {
            throw JarvisInsightsError.invalidResponse
        }
        return value
    }
}
