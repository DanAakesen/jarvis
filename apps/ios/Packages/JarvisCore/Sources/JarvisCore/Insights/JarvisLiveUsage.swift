import Foundation

/// GPT-Live 1.2 voice usage as `GET /usage` carries it in the optional `liveUsage` key (the shared contract's
/// `LiveUsage`). It is kept apart from `entries`, so a report without the key, an older server's, decodes and
/// validates exactly as before.
///
/// Four things are never one number here: the provider's reported duration (`providerSeconds`, not billed time),
/// the server's list-price estimate (`estimate`, never a charge), the actual charge (`cost` is unverified with no
/// amount; `azure` and the Azure tab are the only evidence) and whether the provider confirmed it closed each call
/// (`closure`). A figure the server does not know is `nil`, never zero.
public struct JarvisLiveUsage: Codable, Equatable, Sendable {
    /// Per call: whether the provider's own receipt said it stopped. The host's "ended" never confirms.
    public enum Closure: String, Codable, Equatable, Sendable {
        case confirmed
        case unconfirmed
    }

    /// One provider (Foundry) session. `jarvisSessionId` plus `epoch` is not a unique key, so lists key by position.
    public struct Call: Codable, Equatable, Sendable {
        public let jarvisSessionId: String
        /// The broker's connection epoch; nil for a provider session the broker never made ready (an orphan).
        public let epoch: Int?
        public let startedAt: String
        /// When Jarvis saw the call end; nil when it never saw an end (still open, or lost).
        public let endedAt: String?
        /// Wall-clock seconds Jarvis measured, for comparison only; never added to `providerSeconds`.
        public let elapsedSeconds: Double?
        /// The provider's cumulative `usage.seconds`: its reported duration, not billed time. Nil when none was reported.
        public let providerSeconds: Double?
        /// True when `providerSeconds` is the provider's final figure; false is a mid-call snapshot or none.
        public let providerSecondsFinal: Bool
        public let closure: Closure
        /// Nil when this call could not be priced, or from a server that does not estimate.
        public let estimate: CallEstimate?
    }

    /// One call's list-price estimate: `usd`/`dkk` count the time as active, `lowUsd`/`lowDkk` as standby.
    public struct CallEstimate: Codable, Equatable, Sendable {
        public let usd: Double
        public let dkk: Double
        public let lowUsd: Double
        public let lowDkk: Double
        /// The provider's seconds, raised to the session minimum.
        public let billedSeconds: Double
    }

    /// The same estimate over every call in the period that could be priced, with the rate it used.
    public struct Estimate: Codable, Equatable, Sendable {
        public struct Rate: Codable, Equatable, Sendable {
            public let activeUsdPerHour: Double
            public let standbyUsdPerHour: Double
            public let dkkPerUsd: Double
            public let minimumSeconds: Double
        }

        public let usd: Double
        public let dkk: Double
        public let lowUsd: Double
        public let lowDkk: Double
        public let pricedCalls: Int
        /// Calls left out: no provider seconds, or before the first known price.
        public let unpricedCalls: Int
        /// Priced calls with a mid-call reading only, so their amount may still grow.
        public let notFinalCalls: Int
        public let rate: Rate
    }

    /// The Live lines of the last stored Azure cost reading for the period, in Azure's currency. Never per call.
    public struct AzureBill: Codable, Equatable, Sendable {
        public let scope: String?
        public let partial: Bool?
        public let delayed: Bool?
        public let billedThrough: String?
        public let currency: String?
        public let stale: Bool
        /// Nil when the reading has no Live line; never zero for an absent one.
        public let total: Double?
        public let standby: Double?
    }

    public struct Cost: Codable, Equatable, Sendable {
        public enum Status: String, Codable, Equatable, Sendable {
            case unverified
            case estimated
            case measured
        }

        public let status: Status
        public let usd: Double?
        public let dkk: Double?
    }

    /// No real total comes near this many seconds (about 31 years); the bound keeps formatting safe against a
    /// corrupt number.
    static let maximumSeconds = 1_000_000_000.0
    /// The contract sends the newest 20; the bound is looser so a longer list is still read.
    static let recentLimit = 100

    public let model: String
    public let calls: Int
    /// Sum of each call's latest provider-reported seconds. Nil when no call reported any; a lower bound while
    /// `unreportedCalls` is above zero.
    public let providerSeconds: Double?
    /// Calls with no provider seconds: their usage is unknown, not zero.
    public let unreportedCalls: Int
    /// Sum of the calls' Jarvis-measured seconds, for comparison only; nil when no call has one.
    public let elapsedSeconds: Double?
    public let cost: Cost
    /// Calls with no provider closure receipt.
    public let unconfirmedCalls: Int
    /// A possibility drawn from a missing receipt, not a charge.
    public let mayStillBeCharging: Bool
    /// Newest first. The totals above count every call; this lists only the newest ones.
    public let recent: [Call]
    /// Nil when no call could be priced, or from a server that does not estimate.
    public let estimate: Estimate?
    /// Nil when the report carries no Azure reading for the period.
    public let azure: AzureBill?

    /// Mirrors the report validator: negative or non-finite numbers, counts that do not add up and bad dates are
    /// rejected. An unknown `closure` or cost `status` already failed to decode.
    public var isValid: Bool {
        !model.isEmpty && model.count <= 64
            && calls >= 0 && unreportedCalls >= 0 && unreportedCalls <= calls
            && unconfirmedCalls >= 0 && unconfirmedCalls <= calls
            && Self.validSeconds(providerSeconds) && Self.validSeconds(elapsedSeconds)
            && Self.validAmount(cost.usd) && Self.validAmount(cost.dkk)
            && recent.count <= min(calls, Self.recentLimit)
            && recent.allSatisfy(\.isValid)
            && (estimate.map(\.isValid) ?? true)
            // Azure lines are signed: a credit is negative.
            && [azure?.total, azure?.standby].allSatisfy { $0?.isFinite ?? true }
    }

    static func validSeconds(_ value: Double?) -> Bool {
        value.map { $0.isFinite && $0 >= 0 && $0 <= maximumSeconds } ?? true
    }

    static func validAmount(_ value: Double?) -> Bool {
        value.map { $0.isFinite && $0 >= 0 } ?? true
    }
}

extension JarvisLiveUsage.Estimate {
    var isValid: Bool {
        [usd, dkk, lowUsd, lowDkk, rate.activeUsdPerHour, rate.standbyUsdPerHour, rate.dkkPerUsd]
            .allSatisfy { JarvisLiveUsage.validAmount($0) }
            && JarvisLiveUsage.validSeconds(rate.minimumSeconds)
            && pricedCalls >= 0 && unpricedCalls >= 0 && notFinalCalls >= 0
    }
}

extension JarvisLiveUsage.Call {
    var isValid: Bool {
        !jarvisSessionId.isEmpty && jarvisSessionId.count <= 64
            && (epoch.map { $0 >= 0 } ?? true)
            && JarvisInsightsDates.parse(startedAt) != nil
            && (endedAt.map { JarvisInsightsDates.parse($0) != nil } ?? true)
            && JarvisLiveUsage.validSeconds(elapsedSeconds) && JarvisLiveUsage.validSeconds(providerSeconds)
            && (estimate.map { value in
                [value.usd, value.dkk, value.lowUsd, value.lowDkk].allSatisfy { JarvisLiveUsage.validAmount($0) }
                    && JarvisLiveUsage.validSeconds(value.billedSeconds)
            } ?? true)
    }
}

/// What the report said about Live. A section that was sent but cannot be read is its own state: it is told as
/// unreadable and never as "no Live usage", and it never fails the rest of the report.
public enum JarvisLiveUsageSection: Codable, Equatable, Sendable {
    case reported(JarvisLiveUsage)
    case unreadable
    /// The server said it could not query Live usage for this request (the top-level `liveUsageUnavailable`). It is
    /// told as unavailable, never as "no calls" or zero, and the rest of the report stays readable. It comes from
    /// `JarvisUsageReport.liveSection`; the `liveUsage` key itself never decodes to it.
    case unavailable
    /// The report had neither the section nor the flag: the server reported no Live calls, which is not the same as
    /// an explicit zero (an older server leaves it out too), so actual usage is unknown. It also comes only from
    /// `JarvisUsageReport.liveSection`.
    case notReported

    public init(from decoder: Decoder) throws {
        if let live = try? JarvisLiveUsage(from: decoder), live.isValid {
            self = .reported(live)
        } else {
            self = .unreadable
        }
    }

    /// An unreadable section is kept in the cache as an empty object, which decodes back to `unreadable`.
    public func encode(to encoder: Encoder) throws {
        switch self {
        case .reported(let live):
            try live.encode(to: encoder)
        case .unreadable, .unavailable, .notReported:
            var container = encoder.singleValueContainer()
            try container.encode([String: String]())
        }
    }

    var isValid: Bool {
        if case .reported(let live) = self { return live.isValid }
        return true
    }
}

/// The optional top-level `liveUsageUnavailable` on `GET /usage`, sent as `true` only when the Live query failed.
/// Only `true` says Live is unavailable. `false` makes no claim, and a value that is not a Boolean is kept as
/// unreadable instead of failing the report, so the ordinary usage stays readable either way.
public enum JarvisLiveUsageFlag: Codable, Equatable, Sendable {
    case unavailable
    case clear
    case unreadable

    public init(from decoder: Decoder) throws {
        if let value = try? decoder.singleValueContainer().decode(Bool.self) {
            self = value ? .unavailable : .clear
        } else {
            self = .unreadable
        }
    }

    /// An unreadable flag is kept in the cache as an empty object, which is not a Boolean and decodes back to it.
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .unavailable: try container.encode(true)
        case .clear: try container.encode(false)
        case .unreadable: try container.encode([String: String]())
        }
    }
}

/// What the Live panel shows, decided apart from the drawing so it can be checked offline.
///
/// Provider duration, measured time, estimated cost, actual charge and closure are separate statements. Duration is
/// the provider's own figure, called "reported", never "billed", and it is a lower bound while some calls reported
/// none. The estimate is the server's list-price figure, always marked "est." or "so far" and never a charge. The
/// actual charge is the Azure bill's Live line for the period when the report carries it, or a server-verified
/// amount (which it does not send today); otherwise "Not known", never zero. A missing closure receipt is a
/// possibility ("may still be charging"), never a charge and never "stopped".
public struct JarvisLiveUsageModel: Equatable, Sendable {
    public enum ProviderFigure: Equatable, Sendable {
        /// No call reported a figure: unknown, not zero.
        case noFigure
        /// Every call reported a final one.
        case complete(seconds: Double)
        /// Every call reported one, but some listed calls only have a mid-call reading.
        case notFinal(seconds: Double, notFinalCalls: Int)
        /// Every listed figure is final, but the list leaves calls out.
        case finalityUnknown(seconds: Double)
        /// Some calls reported none, so the total is at least this much.
        case atLeast(seconds: Double, reportedCalls: Int, calls: Int)
    }

    public enum Cost: Equatable, Sendable {
        /// No amount: the only state the server sends today.
        case unverified
        case amount(value: Double, currencyCode: String, isEstimate: Bool)
    }

    public enum CallState: Equatable, Sendable {
        /// The provider's own receipt said it closed.
        case closed
        /// Jarvis saw it end; the provider has not confirmed.
        case endedNotConfirmed
        /// Jarvis never saw it end: open or lost.
        case noEndSeen
        /// A provider session the host took over and could not close.
        case orphan

        public var words: String {
            switch self {
            case .closed: JarvisLiveUsageModel.closedWords
            case .endedNotConfirmed: JarvisLiveUsageModel.endedNotConfirmedWords
            case .noEndSeen: JarvisLiveUsageModel.noEndSeenWords
            case .orphan: JarvisLiveUsageModel.orphanWords
            }
        }
    }

    public struct Row: Equatable, Identifiable, Sendable {
        /// The row's position: a session id with an epoch is not unique.
        public let id: Int
        public let state: CallState
        public let startedAt: String
        public let providerSeconds: Double?
        public let providerSecondsFinal: Bool
        public let elapsedSeconds: Double?
        public let estimate: JarvisLiveUsage.CallEstimate?

        /// The note with this call's estimate first, so it is not the part a narrow row cuts off.
        public func estimatedNote(money: (Double, String?) -> String) -> String {
            guard let estimate else { return note }
            let kind = providerSecondsFinal ? "est." : "so far"
            return "\(money(estimate.dkk, "DKK")) · \(money(estimate.usd, "USD")) \(kind) · \(note)"
        }

        /// `startedAt`, or nil for a 1970 value: some calls were dated by the server's uptime clock, so their date
        /// was never recorded. Their durations are unaffected.
        public var recordedStart: String? {
            guard let date = JarvisInsightsDates.parse(startedAt), date.timeIntervalSince1970 >= 365 * 86_400 else {
                return nil
            }
            return startedAt
        }

        /// The provider's figure for this call, or that it gave none.
        public var figure: String {
            guard let providerSeconds else { return JarvisLiveUsageModel.noFigure }
            let seconds = JarvisLiveUsageModel.format(providerSeconds)
            return providerSecondsFinal ? "\(seconds) · final" : "\(seconds) so far"
        }

        public var note: String {
            guard let elapsedSeconds else { return state.words }
            return "\(state.words) · Jarvis time \(JarvisLiveUsageModel.format(elapsedSeconds))"
        }
    }

    public static let title = "Live voice"
    public static let callsLabel = "Calls"
    public static let durationLabel = "Provider-reported duration"
    public static let elapsedLabel = "Measured by Jarvis"
    public static let elapsedNote = "For comparison only. Never added to the provider's figure."
    public static let allFinalNote = "Final for every call."
    public static let estimateLabel = "Estimated cost"
    public static let noEstimateNote = "The server sent no estimate for these calls. That is not zero."
    public static let costLabel = "Actual charge"
    public static let unverifiedCost = "Not known"
    public static let unverifiedCostNote = "Seconds are not a charge. The Azure bill is the only evidence of an actual charge: see the Azure tab."
    public static let amountCostNote = "The Azure bill is the only evidence of an actual charge: see the Azure tab."
    public static let azureLagNote = "Azure posts charges after the call, so a recent call may not show there yet, and a charge is never tied to a single Live call."
    public static let endedHereNote = "Ending a call on this iPhone does not confirm it closed. Only the provider's own receipt does."
    public static let recentTitle = "Recent Live calls"
    public static let dateNotRecorded = "Date not recorded"
    public static let noFigure = "No figure"
    public static let noFigureNote = "No call reported a figure. Usage is unknown, not zero."
    public static let closureLabel = "Provider closure"
    public static let allConfirmed = "Confirmed for every call"
    public static let mayStillBeChargingTitle = "May still be charging."
    public static let mayStillBeChargingNote = "No provider closure receipt. This is a possibility, not a charge."
    public static let noCalls = "No Live calls in this period"
    public static let unreadableTitle = "Live usage could not be read"
    public static let unreadableNote = "The server sent it in a form this version of the app does not know, so nothing is assumed. See the Azure tab for actual charges."
    public static let notReportedTitle = "No Live voice reported"
    public static let notReportedNote = "The server reported no Live calls for this period. Actual usage is unknown."
    public static let unavailableTitle = "Live usage is unavailable right now"
    public static let unavailableNote = "The server could not read it for this request. No Live figure is assumed, not even zero, and the rest of Usage is unaffected. Refresh to try again. See the Azure tab for actual charges."
    /// Calls saved before their date was recorded are dated 1970, so only the period with no start date holds them.
    public static func notReportedMessage(period: JarvisUsagePeriod, allPeriodTitle: String) -> String {
        guard period != .all else { return notReportedNote }
        return "\(notReportedNote) Earlier calls whose date was not recorded may appear only under “\(allPeriodTitle)”."
    }

    static let closedWords = "Closed by the provider"
    static let endedNotConfirmedWords = "Ended in Jarvis, provider has not confirmed"
    static let noEndSeenWords = "No end seen: open or lost"
    static let orphanWords = "Provider session Jarvis could not close"

    public let model: String
    public let calls: Int
    public let duration: ProviderFigure
    /// Jarvis's own measure, shown beside the provider's and never added to it; nil when no call has one.
    public let elapsedSeconds: Double?
    public let cost: Cost
    public let unconfirmedCalls: Int
    public let mayStillBeCharging: Bool
    public let rows: [Row]
    public let estimate: JarvisLiveUsage.Estimate?
    public let azure: JarvisLiveUsage.AzureBill?

    public init(_ live: JarvisLiveUsage) {
        model = live.model
        calls = live.calls
        let listed = live.recent.enumerated().map { index, call in
            Row(
                id: index,
                state: Self.callState(call),
                startedAt: call.startedAt,
                providerSeconds: call.providerSeconds,
                providerSecondsFinal: call.providerSeconds != nil && call.providerSecondsFinal,
                elapsedSeconds: call.elapsedSeconds,
                estimate: call.estimate
            )
        }
        rows = listed
        estimate = live.estimate
        azure = live.azure
        if let seconds = live.providerSeconds {
            let notFinalCalls = listed.filter { !$0.providerSecondsFinal }.count
            if live.unreportedCalls > 0 {
                duration = .atLeast(seconds: seconds, reportedCalls: live.calls - live.unreportedCalls, calls: live.calls)
            } else if notFinalCalls > 0 {
                duration = .notFinal(seconds: seconds, notFinalCalls: notFinalCalls)
            } else if listed.count < live.calls {
                duration = .finalityUnknown(seconds: seconds)
            } else {
                duration = .complete(seconds: seconds)
            }
        } else {
            duration = .noFigure
        }
        elapsedSeconds = live.elapsedSeconds
        cost = Self.makeCost(live.cost)
        unconfirmedCalls = live.unconfirmedCalls
        // Either word keeps the warning: a missing receipt is never read as stopped.
        mayStillBeCharging = live.mayStillBeCharging || live.unconfirmedCalls > 0
    }

    /// Calls the totals count that the list does not show.
    public var hiddenCalls: Int { max(calls - rows.count, 0) }

    /// "newest 20 of 31" when the list is shorter than the totals; nil when it shows every call.
    public var recentSubtitle: String? {
        hiddenCalls > 0 ? "newest \(rows.count) of \(calls)" : nil
    }

    /// Listed calls Jarvis has no time for. The server's elapsed total adds only the calls that have one.
    private var unmeasuredCalls: Int { rows.filter { $0.elapsedSeconds == nil }.count }

    public var elapsedValue: String {
        guard let elapsedSeconds else { return Self.noFigure }
        let seconds = Self.format(elapsedSeconds)
        return unmeasuredCalls > 0 ? "At least \(seconds)" : seconds
    }

    /// Why the elapsed total is, or may be, short of every call; nil when it covers them all or there is none.
    public var elapsedCompletenessNote: String? {
        guard elapsedSeconds != nil else { return nil }
        if unmeasuredCalls > 0 {
            return "\(callsHave(unmeasuredCalls)) no Jarvis time, so the total is incomplete."
        }
        guard hiddenCalls > 0 else { return nil }
        return "Only the newest \(rows.count) of \(calls) calls are listed, so it is not known whether this total covers every call."
    }

    /// "1 of 2 calls has", with "At least" when the list leaves calls out and more could be in the same state.
    private func callsHave(_ count: Int) -> String {
        let words = "\(count) of \(calls) \(calls == 1 ? "call" : "calls") \(count == 1 ? "has" : "have")"
        return hiddenCalls > 0 ? "At least \(words)" : words
    }

    private static func callState(_ call: JarvisLiveUsage.Call) -> CallState {
        if call.closure == .confirmed { return .closed }
        if call.endedAt != nil { return .endedNotConfirmed }
        return call.epoch == nil ? .orphan : .noEndSeen
    }

    /// An amount is shown only for a verified or estimated rate and only when the server sent one; a null amount is
    /// never zero, and an amount beside "unverified" is not trusted.
    private static func makeCost(_ cost: JarvisLiveUsage.Cost) -> Cost {
        guard cost.status != .unverified else { return .unverified }
        let isEstimate = cost.status == .estimated
        if let dkk = cost.dkk { return .amount(value: dkk, currencyCode: "DKK", isEstimate: isEstimate) }
        if let usd = cost.usd { return .amount(value: usd, currencyCode: "USD", isEstimate: isEstimate) }
        return .unverified
    }

    public func estimateValue(money: (Double, String?) -> String) -> String {
        if let estimate { return "\(money(estimate.dkk, "DKK")) est." }
        if case .amount(let value, let currency, true) = cost { return "\(money(value, currency)) est." }
        return Self.noFigure
    }

    /// The same estimate in USD, its all-standby floor, and what it leaves out or may still add.
    public func estimateNote(money: (Double, String?) -> String) -> String {
        guard let estimate else {
            if case .amount(_, _, true) = cost { return "Jarvis estimate" }
            return Self.noEstimateNote
        }
        var parts = [money(estimate.usd, "USD"), "\(money(estimate.lowDkk, "DKK")) if all standby"]
        if estimate.notFinalCalls > 0 { parts.append("so far") }
        if estimate.unpricedCalls > 0 { parts.append("\(estimate.pricedCalls) of \(calls) calls priced") }
        return parts.joined(separator: " · ")
    }

    public var estimateBasis: String? {
        guard let rate = estimate?.rate else { return nil }
        let active = String(format: "%.2f", rate.activeUsdPerHour), standby = String(format: "%.2f", rate.standbyUsdPerHour)
        return "Azure list price, not a charge: USD \(active) per active hour (\(standby) standby), "
            + "\(Int(rate.minimumSeconds)) s minimum per session, DKK at \(rate.dkkPerUsd) per USD, all time as active. "
            + "Excludes video surcharge and delegated model or tool cost."
    }

    public func actualValue(money: (Double, String?) -> String) -> String {
        if let azure {
            guard let total = azure.total, let currency = azure.currency, !currency.isEmpty else { return Self.unverifiedCost }
            return money(total, currency)
        }
        if case .amount(let value, let currency, false) = cost { return money(value, currency) }
        return Self.unverifiedCost
    }

    public func actualNote(money: (Double, String?) -> String) -> String {
        guard let azure else {
            if case .amount(_, _, false) = cost { return Self.amountCostNote }
            return Self.unverifiedCostNote
        }
        let through = azure.billedThrough.map { " to \($0)" } ?? ""
        let bill = "\(azure.scope ?? "Resource group") Azure bill\(through)"
        var note = azure.total == nil ? "No Live line on the \(bill)" : bill
        if azure.delayed == true { note += " · posting delayed" }
        else if azure.partial == true { note += " · partial" }
        if azure.total != nil, let standby = azure.standby, standby != 0, let currency = azure.currency, !currency.isEmpty {
            note += ", of which standby \(money(standby, currency))"
        }
        return azure.stale ? "\(note) · old reading" : note
    }

    public var closureValue: String {
        guard mayStillBeCharging else { return Self.allConfirmed }
        return unconfirmedCalls > 0 ? "\(unconfirmedCalls) of \(calls) not confirmed" : "Not confirmed"
    }

    public var durationValue: String {
        switch duration {
        case .noFigure: Self.noFigure
        case .complete(let seconds), .finalityUnknown(let seconds): Self.format(seconds)
        case .notFinal(let seconds, _): "\(Self.format(seconds)) so far"
        case .atLeast(let seconds, _, _): "At least \(Self.format(seconds))"
        }
    }

    public var durationNote: String {
        switch duration {
        case .noFigure: Self.noFigureNote
        case .complete: Self.allFinalNote
        case .notFinal(_, let count):
            "\(callsHave(count)) no final provider figure, so the actual duration may be longer."
        case .finalityUnknown:
            "Only the newest \(rows.count) of \(calls) calls are listed, so it is not known whether every figure is final."
        case .atLeast(_, let reported, let calls):
            "\(reported) of \(calls) calls reported a figure. The rest are unknown, not zero."
        }
    }

    /// `262` as "4 min 22 s". Under a second but above zero reads "<1 s", so a small figure is not shown as none.
    public static func format(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds >= 0 else { return noFigure }
        if seconds > 0, seconds < 1 { return "<1 s" }
        let total = Int(min(seconds, JarvisLiveUsage.maximumSeconds).rounded())
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let rest = total % 60
        var parts: [String] = []
        if hours > 0 { parts.append("\(hours) h") }
        if minutes > 0 { parts.append("\(minutes) min") }
        if rest > 0 || parts.isEmpty { parts.append("\(rest) s") }
        return parts.joined(separator: " ")
    }
}
