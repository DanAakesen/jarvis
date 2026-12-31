import Foundation

public enum JarvisStatusValue: String, Codable, CaseIterable, Sendable {
    case ok
    case degraded
    case down
    case unknown

    /// Problems sort first: failing, then degraded, then unknown, then OK.
    var rank: Int {
        switch self {
        case .down: 0
        case .degraded: 1
        case .unknown: 2
        case .ok: 3
        }
    }

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .ok: .statusOk
        case .degraded: .statusDegraded
        case .down: .statusDown
        case .unknown: .statusUnknown
        }
    }

    public var isIssue: Bool { self == .down || self == .degraded }
}

public enum JarvisStatusCheckID: String, CaseIterable, Sendable {
    case database
    case foundryChat = "foundry.chat"
    case foundryVoice = "foundry.voice"
    case foundryEmbeddings = "foundry.embeddings"
    case vaultIndex = "vault_index"
    case githubApp = "github_app"
    case google
    case pcBridge = "pc_bridge"
    case runner
    case deployedCommit = "deployed_commit"
    case lastError = "last_error"

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .database: .statusCheckDatabase
        case .foundryChat: .statusCheckChat
        case .foundryVoice: .statusCheckVoice
        case .foundryEmbeddings: .statusCheckEmbeddings
        case .vaultIndex: .statusCheckVault
        case .githubApp: .statusCheckGitHub
        case .google: .statusCheckGoogle
        case .pcBridge: .statusCheckBridge
        case .runner: .statusCheckRunner
        case .deployedCommit: .statusCheckCommit
        case .lastError: .statusCheckError
        }
    }
}

public struct JarvisStatusEntry: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let status: JarvisStatusValue
    public let checkedAt: String
    public let details: [String: JSONValue]?

    public init(id: String, status: JarvisStatusValue, checkedAt: String, details: [String: JSONValue]? = nil) {
        self.id = id
        self.status = status
        self.checkedAt = checkedAt
        self.details = details
    }

    public var check: JarvisStatusCheckID? { JarvisStatusCheckID(rawValue: id) }
}

public struct JarvisStatusSmokeEntry: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let status: JarvisStatusValue
    public let checkedAt: String
    public let reason: String?

    public init(id: String, status: JarvisStatusValue, checkedAt: String, reason: String? = nil) {
        self.id = id
        self.status = status
        self.checkedAt = checkedAt
        self.reason = reason
    }
}

public struct JarvisStatusSmoke: Codable, Equatable, Sendable {
    public let checkedAt: String
    public let entries: [JarvisStatusSmokeEntry]

    public init(checkedAt: String, entries: [JarvisStatusSmokeEntry]) {
        self.checkedAt = checkedAt
        self.entries = entries
    }

    public var okCount: Int { entries.filter { $0.status == .ok }.count }
}

public enum JarvisVaultMirrorState: String, Codable, Sendable {
    case notSetUp = "not-set-up"
    case healthy
    case stale
    case needsAttention = "needs-attention"
    case failed
    case readError = "read-error"

    public var localizationKey: JarvisInsightsLocalizationKey {
        switch self {
        case .notSetUp: .statusMirrorNotSetUp
        case .healthy: .statusMirrorHealthy
        case .stale: .statusMirrorStale
        case .needsAttention: .statusMirrorNeedsAttention
        case .failed: .statusMirrorFailed
        case .readError: .statusMirrorReadError
        }
    }

    /// The tone the row shares with the check rows.
    public var tone: JarvisStatusValue {
        switch self {
        case .healthy: .ok
        case .stale, .needsAttention: .degraded
        case .failed, .readError: .down
        case .notSetUp: .unknown
        }
    }
}

public struct JarvisVaultMirrorCounts: Codable, Equatable, Sendable {
    public let approved: Int
    public let pushed: Int
    public let writtenBack: Int
    public let deleted: Int
    public let conflicts: Int
    public let skipped: Int
    public let credentialMatches: Int
    public let pendingWriteBack: Int
    public let consecutiveFailures: Int

    public init(
        approved: Int = 0, pushed: Int = 0, writtenBack: Int = 0, deleted: Int = 0, conflicts: Int = 0,
        skipped: Int = 0, credentialMatches: Int = 0, pendingWriteBack: Int = 0, consecutiveFailures: Int = 0
    ) {
        self.approved = approved
        self.pushed = pushed
        self.writtenBack = writtenBack
        self.deleted = deleted
        self.conflicts = conflicts
        self.skipped = skipped
        self.credentialMatches = credentialMatches
        self.pendingWriteBack = pendingWriteBack
        self.consecutiveFailures = consecutiveFailures
    }

    /// Label key and value pairs in display order.
    public var rows: [(JarvisInsightsLocalizationKey, Int)] {
        [
            (.statusMirrorApproved, approved), (.statusMirrorPushed, pushed),
            (.statusMirrorWrittenBack, writtenBack), (.statusMirrorDeleted, deleted),
            (.statusMirrorConflicts, conflicts), (.statusMirrorSkipped, skipped),
            (.statusMirrorCredentialMatches, credentialMatches),
            (.statusMirrorPendingWriteBack, pendingWriteBack),
            (.statusMirrorConsecutiveFailures, consecutiveFailures),
        ]
    }
}

public struct JarvisVaultMirror: Codable, Equatable, Sendable {
    public let state: JarvisVaultMirrorState
    public let lastSuccessAt: String?
    public let lastRunAt: String?
    public let outcome: String?
    public let readReason: String?
    public let guardReasons: [String]?
    public let changedOnGitHub: Int?
    public let changedOnObsidian: Int?
    public let deletedOnGitHub: Int?
    public let deletedOnObsidian: Int?
    public let deferredOnGitHub: Int?
    public let deferredOnObsidian: Int?
    public let writeBack: String?
    public let reason: String?
    public let counts: JarvisVaultMirrorCounts?
    public let conflictPaths: [String]?

    public init(
        state: JarvisVaultMirrorState,
        lastSuccessAt: String? = nil,
        lastRunAt: String? = nil,
        outcome: String? = nil,
        readReason: String? = nil,
        guardReasons: [String]? = nil,
        changedOnGitHub: Int? = nil,
        changedOnObsidian: Int? = nil,
        deletedOnGitHub: Int? = nil,
        deletedOnObsidian: Int? = nil,
        deferredOnGitHub: Int? = nil,
        deferredOnObsidian: Int? = nil,
        writeBack: String? = nil,
        reason: String? = nil,
        counts: JarvisVaultMirrorCounts? = nil,
        conflictPaths: [String]? = nil
    ) {
        self.state = state
        self.lastSuccessAt = lastSuccessAt
        self.lastRunAt = lastRunAt
        self.outcome = outcome
        self.readReason = readReason
        self.guardReasons = guardReasons
        self.changedOnGitHub = changedOnGitHub
        self.changedOnObsidian = changedOnObsidian
        self.deletedOnGitHub = deletedOnGitHub
        self.deletedOnObsidian = deletedOnObsidian
        self.deferredOnGitHub = deferredOnGitHub
        self.deferredOnObsidian = deferredOnObsidian
        self.writeBack = writeBack
        self.reason = reason
        self.counts = counts
        self.conflictPaths = conflictPaths
    }

    public static let conflictPathLimit = 10
    public static let staleAfter: TimeInterval = 30 * 60

    /// A healthy mirror whose last success is older than 30 minutes is shown as stale.
    public func displayState(now: Date) -> JarvisVaultMirrorState {
        guard state == .healthy, let last = lastSuccessAt.flatMap(JarvisInsightsDates.parse),
              now.timeIntervalSince(last) > Self.staleAfter else { return state }
        return .stale
    }

    public var visibleConflictPaths: [String] {
        Array((conflictPaths ?? []).prefix(Self.conflictPathLimit))
    }
}

public struct JarvisStatusSnapshot: Codable, Equatable, Sendable {
    public let checkedAt: String
    public let entries: [JarvisStatusEntry]
    public let smoke: JarvisStatusSmoke?
    public let vaultMirror: JarvisVaultMirror?

    public init(
        checkedAt: String,
        entries: [JarvisStatusEntry],
        smoke: JarvisStatusSmoke? = nil,
        vaultMirror: JarvisVaultMirror? = nil
    ) {
        self.checkedAt = checkedAt
        self.entries = entries
        self.smoke = smoke
        self.vaultMirror = vaultMirror
    }

    public static let checkCount = JarvisStatusCheckID.allCases.count

    /// All 11 checks present once, with valid timestamps, as the web page requires.
    public var isValid: Bool {
        JarvisInsightsDates.parse(checkedAt) != nil
            && entries.count == Self.checkCount
            && Set(entries.map(\.id)).count == Self.checkCount
            && entries.allSatisfy { $0.check != nil && JarvisInsightsDates.parse($0.checkedAt) != nil }
            && (smoke.map { $0.entries.count <= 32 && JarvisInsightsDates.parse($0.checkedAt) != nil } ?? true)
    }
}

public enum JarvisStatusFilter: String, CaseIterable, Identifiable, Sendable {
    case all
    case issues

    public var id: String { rawValue }

    public var localizationKey: JarvisInsightsLocalizationKey {
        self == .all ? .statusFilterAll : .statusFilterIssues
    }
}

/// A sentence for one check: a localized sentence, or the backend's own reason made readable.
public enum JarvisStatusReason: Equatable, Sendable {
    case key(JarvisInsightsLocalizationKey)
    case text(String)
}

public struct JarvisStatusFact: Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let value: String
    public let isMono: Bool

    public init(id: String, label: String, value: String, isMono: Bool = false) {
        self.id = id
        self.label = label
        self.value = value
        self.isMono = isMono
    }
}

public enum JarvisStatusLogic {
    public static let staleAfter: TimeInterval = 5 * 60
    /// Older snapshots used unknown for idle services and kept the actual outcome in lastRuntimeStatus.
    public static func displayStatus(for entry: JarvisStatusEntry, now: Date? = nil) -> JarvisStatusValue {
        let details = entry.details ?? [:]
        if text(details["runtimeProbe"]) == "runtime", let now,
           let checkedAt = JarvisInsightsDates.parse(entry.checkedAt), checkedAt.timeIntervalSince(now) > 30 { return .unknown }
        guard entry.status == .unknown, isRuntimeService(entry.check) else { return entry.status }
        guard flag(details["configured"]) != false else { return .unknown }
        if text(details["runtimeProbe"]) == "stale" {
            guard let checkedAt = JarvisInsightsDates.parse(entry.checkedAt),
                  now.map({ checkedAt.timeIntervalSince($0) <= 30 }) ?? true else { return .unknown }
            return text(details["lastRuntimeStatus"]).flatMap(JarvisStatusValue.init(rawValue:)) ?? .unknown
        }
        guard flag(details["configured"]) == true, details["reason"] == nil else { return .unknown }
        if text(details["runtimeProbe"]) == "not_run" || text(details["healthProbe"]) == "not_run" ||
            (text(details["catalogue"]) == "live" && flag(details["deploymentAvailable"]) == true) { return .ok }
        return .unknown
    }

    private static func isRuntimeService(_ check: JarvisStatusCheckID?) -> Bool {
        check == .foundryChat || check == .foundryVoice || check == .foundryEmbeddings || check == .runner
    }

    public static func ordered(_ entries: [JarvisStatusEntry], now: Date? = nil) -> [JarvisStatusEntry] {
        entries.enumerated()
            .sorted { (displayStatus(for: $0.element, now: now).rank, $0.offset)
                < (displayStatus(for: $1.element, now: now).rank, $1.offset) }
            .map(\.element)
    }

    public static func visible(
        _ entries: [JarvisStatusEntry], filter: JarvisStatusFilter, now: Date? = nil
    ) -> [JarvisStatusEntry] {
        let ordered = ordered(entries, now: now)
        return filter == .issues ? ordered.filter { reportedIssue(for: $0, now: now) != nil } : ordered
    }

    public static func isStale(checkedAt: String, now: Date) -> Bool {
        guard let date = JarvisInsightsDates.parse(checkedAt) else { return false }
        return date.timeIntervalSince(now) > 30 || now.timeIntervalSince(date) >= staleAfter
    }

    public static func issueCount(_ entries: [JarvisStatusEntry], now: Date? = nil) -> Int {
        entries.filter { reportedIssue(for: $0, now: now) != nil }.count
    }

    public static func reportedIssue(for entry: JarvisStatusEntry, now: Date? = nil) -> JarvisStatusValue? {
        let status = displayStatus(for: entry, now: now)
        return status.isIssue ? status : nil
    }

    public static func smokeStatus(_ smoke: JarvisStatusSmoke?, now: Date) -> JarvisStatusValue {
        guard let smoke, !smoke.entries.isEmpty,
              !isStale(checkedAt: smoke.checkedAt, now: now) else { return .unknown }
        if smoke.entries.contains(where: { $0.status == .down }) { return .down }
        if smoke.entries.contains(where: { $0.status == .degraded }) { return .degraded }
        return smoke.okCount == smoke.entries.count ? .ok : .unknown
    }

    /// The plain reason sentence for a check, or `nil` when the check needs none.
    public static func reason(for entry: JarvisStatusEntry, now: Date? = nil) -> JarvisStatusReason? {
        let details = entry.details ?? [:]
        if text(details["reason"]) == "status_history_unavailable" { return .key(.statusReasonHistoryUnavailable) }
        if text(details["reason"]) == "active_engine_unconfigured" { return .key(.statusReasonActiveEngineMissing) }
        if flag(details["configured"]) == false { return .key(.statusReasonNotConfigured) }
        if entry.check == .lastError {
            if flag(details["recent"]) == true { return .key(.statusReasonLastErrorRecent) }
            if text(details["occurredAt"]) != nil { return .key(.statusReasonLastErrorHistorical) }
            return .key(.statusReasonNoBackendError)
        }
        if text(details["reason"]) == "embedding_request_failed" {
            return .key(.statusReasonEmbeddingFailed)
        }
        if text(details["reason"]) == "budget_exhausted" { return .key(.statusReasonPiBudgetExhausted) }
        if text(details["reason"]) == "busy" { return .key(.statusReasonPiBusy) }
        if text(details["reason"]) == "preflight_failed" { return .key(.statusReasonPiPreflightFailed) }
        if let reason = text(details["reason"]),
           !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .text(readable(reason))
        }
        if ["runtime-turn", "voice-turn"].contains(text(details["evidence"]) ?? ""), text(details["outcome"]) != "ok" {
            let interrupted = ["cancelled", "superseded"].contains(text(details["outcome"]) ?? "")
            return .key(interrupted ? .statusReasonNotEstablished : .statusReasonPiFailed)
        }
        let id = entry.check
        let status = displayStatus(for: entry, now: now)
        if isRuntimeService(id), status == .ok { return nil }
        if (id == .foundryChat || id == .foundryVoice || id == .foundryEmbeddings),
           details["evidence"] == nil, text(details["runtimeProbe"]) != "stale" {
            let catalogue = text(details["catalogue"])
            let available = flag(details["deploymentAvailable"])
            if catalogue == "fallback" { return .key(.statusReasonCatalogueFallback) }
            if catalogue == "live", available == false { return .key(.statusReasonNoDeployment) }
            if catalogue == "live", available == true { return .key(.statusReasonDeploymentListed) }
            if flag(details["configured"]) == true { return .key(.statusReasonDeploymentUnconfirmed) }
        }
        if id == .vaultIndex {
            let outcome = text(details["syncOutcome"])
            if outcome == "error" { return .key(.statusReasonVaultSyncFailed) }
            if outcome == "pending", entry.status != .ok || details["lastSuccessfulSyncAt"] == nil {
                return .key(.statusReasonVaultSyncPending)
            }
            if entry.status == .unknown, number(details["chunks"]) == 0 { return .key(.statusReasonVaultEmpty) }
            if entry.status == .degraded, flag(details["syncFresh"]) == false {
                return .key(.statusReasonVaultSyncStale)
            }
        }
        switch displayStatus(for: entry, now: now) {
        case .unknown: return .key(.statusReasonNotEstablished)
        case .down:
            if id == .pcBridge, flag(details["connected"]) == false {
                return .key(.statusReasonBridgeDisconnected)
            }
            return .key(.statusReasonFailed)
        case .degraded: return .key(.statusReasonDegraded)
        case .ok: return nil
        }
    }

    /// A short detail for an expanded row. It describes evidence rather than repeating the row's reason/subtitle.
    public static func detailEvidence(for entry: JarvisStatusEntry) -> String? {
        let details = entry.details ?? [:]
        if let evidence = text(details["evidence"]) {
            return readable(evidence)
        }
        if let runtimeProbe = text(details["runtimeProbe"]),
           runtimeProbe != "runtime" && runtimeProbe != "stale" && runtimeProbe != "not_run" {
            return readable(runtimeProbe)
        }
        if let syncOutcome = text(details["syncOutcome"]) {
            return "Vault sync " + syncOutcome
        }
        if let healthProbe = text(details["healthProbe"]), healthProbe != "not_run" {
            return "Runner health " + readable(healthProbe)
        }
        return nil
    }

    public static func healthyCount(_ entries: [JarvisStatusEntry], now: Date? = nil) -> Int {
        entries.filter { displayStatus(for: $0, now: now) == .ok }.count
    }

    /// Structured key-value facts carried on a status entry's `details` object, excluding internal flags and the
    /// reason line already shown separately.
    public static func facts(for entry: JarvisStatusEntry) -> [JarvisStatusFact] {
        guard let details = entry.details else { return [] }
        let orderedKeys: [(key: String, label: String, mono: Bool)] = [
            ("commit", "Commit", true),
            ("attempts", "Attempts", true),
            ("region", "Region", false),
            ("deployment", "Deployment", true),
            ("catalogue", "Catalogue", false),
            ("evidence", "Evidence", false),
            ("outcome", "Outcome", false),
            ("notes", "Notes", true),
            ("chunks", "Chunks", true),
            ("embeddedChunks", "Embedded", true),
            ("embeddingCoveragePercent", "Coverage", true),
            ("syncOutcome", "Vault sync", false),
            ("route", "Route", true),
            ("statusCode", "HTTP status", true),
            ("healthProbe", "Health probe", false),
        ]
        var result: [JarvisStatusFact] = []
        for spec in orderedKeys {
            guard let raw = details[spec.key] else { continue }
            let rendered: String?
            switch raw {
            case .string(let value):
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty || (spec.key == "healthProbe" && trimmed == "not_run") {
                    rendered = nil
                } else if spec.key == "commit" {
                    rendered = String(trimmed.prefix(12))
                } else {
                    rendered = spec.mono ? trimmed : readable(trimmed)
                }
            case .number(let number):
                if spec.key == "embeddingCoveragePercent" {
                    rendered = "\(Int(number.rounded()))%"
                } else if number.rounded() == number {
                    rendered = String(Int(number))
                } else {
                    rendered = String(format: "%.1f", number)
                }
            case .bool(let flag):
                rendered = flag ? "Yes" : "No"
            case .null, .array, .object:
                rendered = nil
            }
            if let rendered {
                result.append(JarvisStatusFact(id: spec.key, label: spec.label, value: rendered, isMono: spec.mono))
            }
        }
        return result
    }

    public static func deployedRevision(in snapshot: JarvisStatusSnapshot) -> (commit: String, checkedAt: String)? {
        guard let entry = snapshot.entries.first(where: { $0.check == .deployedCommit }),
              let commit = text(entry.details?["commit"])?.trimmingCharacters(in: .whitespacesAndNewlines),
              !commit.isEmpty else { return nil }
        return (commit: commit, checkedAt: entry.checkedAt)
    }

    /// Maps a smoke check ID to its corresponding service entry ID when one exists.
    public static func serviceID(forSmokeID id: String) -> String? {
        let lower = id.lowercased()
        if lower == "database" || lower == "db" { return JarvisStatusCheckID.database.rawValue }
        if lower.hasPrefix("chat") || lower.contains("foundry.chat") { return JarvisStatusCheckID.foundryChat.rawValue }
        if lower.hasPrefix("voice") || lower.contains("foundry.voice") { return JarvisStatusCheckID.foundryVoice.rawValue }
        if lower.hasPrefix("embed") { return JarvisStatusCheckID.foundryEmbeddings.rawValue }
        if lower.hasPrefix("vault") { return JarvisStatusCheckID.vaultIndex.rawValue }
        if lower.hasPrefix("github") { return JarvisStatusCheckID.githubApp.rawValue }
        if lower.hasPrefix("google") { return JarvisStatusCheckID.google.rawValue }
        if lower.hasPrefix("bridge") || lower.hasPrefix("pc_bridge") { return JarvisStatusCheckID.pcBridge.rawValue }
        if lower.hasPrefix("runner") { return JarvisStatusCheckID.runner.rawValue }
        return nil
    }

    private static func flag(_ value: JSONValue?) -> Bool? {
        guard case .bool(let flag)? = value else { return nil }
        return flag
    }

    private static func text(_ value: JSONValue?) -> String? {
        guard case .string(let text)? = value else { return nil }
        return text
    }

    private static func number(_ value: JSONValue?) -> Double? {
        guard case .number(let number)? = value else { return nil }
        return number
    }

    /// "sync_failed" becomes "Sync failed".
    public static func readable(_ key: String) -> String {
        var text = ""
        var previous: Character?
        for character in key {
            if let previous, previous.isLowercase, character.isUppercase { text.append(" ") }
            text.append(character == "_" || character == "." || character == "-" ? " " : character)
            previous = character
        }
        return text.prefix(1).uppercased() + text.dropFirst()
    }
}

/// What the Status page shows. A failed refresh keeps the last snapshot visible, so the page can say it is partial.
public struct JarvisStatusViewState: Equatable, Sendable {
    public private(set) var snapshot: JarvisStatusSnapshot?
    public private(set) var failure: JarvisInsightsFailure?
    public private(set) var isLoading: Bool

    public init(snapshot: JarvisStatusSnapshot? = nil, failure: JarvisInsightsFailure? = nil, isLoading: Bool = true) {
        self.snapshot = snapshot
        self.failure = failure
        self.isLoading = isLoading
    }

    public var isPartial: Bool { snapshot != nil && failure != nil }
    public var showsFullError: Bool { snapshot == nil && failure != nil }

    public mutating func begin() {
        isLoading = true
    }

    public mutating func succeeded(_ snapshot: JarvisStatusSnapshot) {
        self.snapshot = snapshot
        failure = nil
        isLoading = false
    }

    public mutating func failed(_ error: Error) {
        if JarvisReadFailure.withdrawsValue(error) { snapshot = nil }
        failure = JarvisInsightsFailure(error)
        isLoading = false
    }
}

public final class JarvisStatusClient: Sendable {
    private let client: JarvisClient
    private static let responseLimit = 1024 * 1024
    /// The backend allows up to 30 seconds for a status read.
    public static let timeout = Duration.seconds(30)

    public init(client: JarvisClient) {
        self.client = client
    }

    public func snapshot() async throws -> JarvisStatusSnapshot {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["status"],
            headers: ["Cache-Control": "no-cache"],
            idempotent: true,
            timeout: Self.timeout
        )
        return try Self.parse(response)
    }

    private static func parse(_ response: HTTPResponse) throws -> JarvisStatusSnapshot {
        guard response.statusCode == 200, response.body.count <= Self.responseLimit,
              let snapshot = try? JSONDecoder().decode(JarvisStatusSnapshot.self, from: response.body),
              snapshot.isValid else {
            throw JarvisInsightsError.invalidResponse
        }
        return snapshot
    }
}
