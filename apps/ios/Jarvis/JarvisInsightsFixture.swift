import CryptoKit
import Foundation
import JarvisCore

/// A deterministic backend for the Usage, Status and Proactive pages, used by the UI tests (`--ui-test-navigation`).
/// It answers by route, not in order, so the pages can reload, change period and poll freely. Settings edits are
/// kept for the life of the process so a saved change shows on the page afterwards.
/// `--ui-test-insights=error|offline|empty` makes every read fail, fail offline or come back empty;
/// `--ui-test-insights-save-fails-once` makes the first settings save fail so the retry can be exercised.
/// `--ui-test-device-data` answers as the server does for a signed-in owner (#2435): an ETag on every read and 304
/// when the app already holds that body, a Usage report at the server's 1,000-entry cap and a long Proactive log.
actor JarvisInsightsFixtureTransport: HTTPTransport {
    enum Mode: String {
        case normal
        case empty
        case error
        case offline
        case loading
    }

    static let now = ISO8601DateFormatter().date(from: "2026-10-31T12:00:00Z")!

    private let mode: Mode
    private let failStatusOnly: Bool
    private let failUsageRefreshOnce: Bool
    private var usageReads = 0
    private var failNextSave: Bool
    private var revision = 1
    private var paused = false
    private var budget = 50
    private var backgroundEnabled = true
    private var backgroundTurns = 12
    private var scope = "all"
    private var feeds: [String] = []
    private var sourceEnabled: [String: Bool] = [
        "todos": true, "calendar": true, "mail": true, "weather": true,
        "factory": true, "news": false, "travel": true, "x": false,
        "health": true, "nutrition": true, "notes": true, "memory": true, "location": true,
    ]
    private var categoryEnabled: [String: Bool] = [
        "deadline": true, "clash": true, "travel": true, "todo": true, "prep": true,
        "news": false, "weather": true, "status": true, "suggestion": true,
    ]
    private var fewerIDs: Set<String> = []
    private var feedbackByID: [String: String] = [:]
    private var itemStates: [String: String] = [:]
    private var extraRuns: [[String: Any]] = []
    private let deviceData: Bool

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        let raw = arguments.first { $0.hasPrefix("--ui-test-insights=") }?
            .dropFirst("--ui-test-insights=".count)
        mode = raw.flatMap { Mode(rawValue: String($0)) } ?? .normal
        failStatusOnly = arguments.contains("--ui-test-insights-status-only-fails")
        failUsageRefreshOnce = arguments.contains("--ui-test-insights-usage-refresh-fails-once")
        failNextSave = arguments.contains("--ui-test-insights-save-fails-once")
        deviceData = arguments.contains("--ui-test-device-data")
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let response = try await respond(request)
        guard deviceData, request.method == .get, response.statusCode == 200 else { return response }
        // Stable across launches, as the server's is, so the on-device cache revalidates after a relaunch too.
        let etag = "\"" + SHA256.hash(data: response.body).prefix(12).map { String(format: "%02x", $0) }.joined() + "\""
        if request.headers.first(where: { $0.key.caseInsensitiveCompare("If-None-Match") == .orderedSame })?.value == etag {
            return HTTPResponse(statusCode: 304, headers: ["ETag": etag])
        }
        var headers = response.headers
        headers["ETag"] = etag
        return HTTPResponse(statusCode: 200, headers: headers, body: response.body)
    }

    private func respond(_ request: HTTPRequest) async throws -> HTTPResponse {
        if mode == .loading { try await Task.sleep(for: .seconds(60)) }
        if mode == .offline { throw HTTPTransportFailure.network }
        if mode == .error { return Self.response(500, ["error": "internal_error"]) }
        let components = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
        let path = (components?.path ?? "").replacingOccurrences(of: "/api", with: "", options: .anchored)
        if failStatusOnly, path == "/proactive/status" {
            return Self.response(500, ["error": "internal_error"])
        }
        if request.method == .get, path == "/usage" {
            usageReads += 1
            if failUsageRefreshOnce, usageReads == 2 {
                return Self.response(500, ["error": "internal_error"])
            }
        }
        let query = Dictionary(
            (components?.queryItems ?? []).map { ($0.name, $0.value ?? "") },
            uniquingKeysWith: { first, _ in first }
        )
        switch (request.method, path) {
        case (.get, "/usage"): return Self.response(200, usage(period: query["period"] ?? JarvisUsagePeriod.default.rawValue))
        case (.get, "/status"): return Self.response(200, Self.status())
        case (.get, "/proactive/status"): return Self.response(200, proactiveStatus())
        case (.get, "/proactive/items"): return Self.response(200, ["items": items(state: query["state"] ?? "open")])
        case (.get, "/proactive/runs"): return Self.response(200, ["runs": runs()])
        case (.post, "/proactive/runs"): return startRun()
        case (.get, "/proactive/settings"): return Self.response(200, settings())
        case (.patch, "/proactive/settings"): return patchSettings(request.body)
        case (.get, "/pi/brain"): return Self.response(200, backgroundStatus())
        case (.put, "/pi/brain"):
            if let body = request.body,
               let value = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
               let enabled = value["enabled"] as? Bool {
                backgroundEnabled = enabled
                return Self.response(200, backgroundStatus())
            }
            return Self.response(400, ["error": "invalid_request"])
        default:
            if request.method == .post, path.hasPrefix("/proactive/items/"), path.hasSuffix("/conversation") {
                let parts = path.split(separator: "/")
                guard parts.count == 4, Self.itemIDs.contains(String(parts[2])) else {
                    return Self.response(404, ["error": "not_found"])
                }
                return Self.response(204, [:])
            }
            if request.method == .get, path.hasPrefix("/proactive/items/"),
               let id = path.split(separator: "/").last,
               let index = Self.itemIDs.firstIndex(of: String(id)) {
                var found = item(index)
                found["outreachRevision"] = NSNull()
                return Self.response(200, found)
            }
            if request.method == .post, path.hasPrefix("/proactive/items/"), path.hasSuffix("/feedback") {
                return feedback(path: path, body: request.body)
            }
            return Self.response(404, ["error": "not_found"])
        }
    }

    // MARK: Helpers

    private static func response(_ status: Int, _ object: Any) -> HTTPResponse {
        let body = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
        return HTTPResponse(statusCode: status, headers: ["content-type": "application/json"], body: body)
    }

    private static func iso(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: date)
    }

    private static func ago(days: Double = 0, hours: Double = 0, minutes: Double = 0) -> String {
        iso(now.addingTimeInterval(-(days * 86_400 + hours * 3_600 + minutes * 60)))
    }

    // MARK: Usage

    private func usage(period: String) -> [String: Any] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let thisMonth = calendar.dateInterval(of: .month, for: Self.now)!
        let end: Date
        let start: Date
        switch period {
        case "last_month":
            end = thisMonth.start.addingTimeInterval(-1)
            start = calendar.dateInterval(of: .month, for: end)!.start
        case "current_month":
            end = Self.now
            start = thisMonth.start
        default:
            end = Self.now
            let days = period == "all" ? 150 : (Int(period.dropLast()) ?? 30)
            start = calendar.date(byAdding: .day, value: 1 - days, to: calendar.startOfDay(for: end))!
        }
        let days = calendar.dateComponents([.day], from: start, to: calendar.startOfDay(for: end)).day! + 1
        var entries: [[String: Any]] = []
        var dailyTotals: [String: (dkk: Double, usd: Double, estimated: Int)] = [:]
        var monthlyTotals: [String: (dkk: Double, usd: Double, estimated: Int)] = [:]
        if mode != .empty {
            for day in 0..<days {
                let dayDate = calendar.date(byAdding: .day, value: -day, to: end)!
                let at = Self.iso(dayDate)
                let dayParts = calendar.dateComponents([.year, .month, .day], from: dayDate)
                let dayKey = String(format: "%04d-%02d-%02d", dayParts.year ?? 0, dayParts.month ?? 0, dayParts.day ?? 0)
                let monthKey = String(dayKey.prefix(7))
                func recordCost(dkk: Double, usd: Double, estimated: Bool) {
                    var d = dailyTotals[dayKey] ?? (0, 0, 0)
                    d.dkk += dkk; d.usd += usd; if estimated { d.estimated += 1 }
                    dailyTotals[dayKey] = d
                    var m = monthlyTotals[monthKey] ?? (0, 0, 0)
                    m.dkk += dkk; m.usd += usd; if estimated { m.estimated += 1 }
                    monthlyTotals[monthKey] = m
                }
                let project: (String, String) = day % 3 == 0 ? ("p-ios", "Jarvis iOS") : ("p-web", "Jarvis web")
                let sandboxDkk = 1.5 + Double(day % 4) * 0.5
                let sandboxUsd = (sandboxDkk / 7.0 * 100).rounded() / 100
                entries.append([
                    "taskId": "task-\(day % 4)", "taskTitle": "Task \(day % 4 + 1)",
                    "projectId": project.0, "projectName": project.1,
                    "agent": "codex", "source": "sandbox", "metric": "minutes",
                    "quantity": Double(10 + day % 5),
                    "costUsd": sandboxUsd,
                    "costDkk": sandboxDkk,
                    "role": "chat", "model": "gpt-5-mini",
                    "at": at, "estimated": false,
                ])
                recordCost(dkk: sandboxDkk, usd: sandboxUsd, estimated: false)
                if day % 2 == 0 {
                    entries.append([
                        "taskId": NSNull(), "taskTitle": NSNull(), "projectId": NSNull(), "projectName": NSNull(),
                        "agent": "jarvis", "source": "jarvis_model", "metric": "input_tokens",
                        "quantity": 20_000.0, "costUsd": 0.11, "costDkk": 0.8,
                        "role": "chat", "model": "gpt-5",
                        "at": at, "estimated": true,
                    ])
                    recordCost(dkk: 0.8, usd: 0.11, estimated: true)
                    entries.append([
                        "taskId": NSNull(), "taskTitle": NSNull(), "projectId": NSNull(), "projectName": NSNull(),
                        "agent": "jarvis", "source": "jarvis_model", "metric": "output_tokens",
                        "quantity": 4_200.0, "costUsd": 0.06, "costDkk": 0.42,
                        "role": "chat", "model": "gpt-5",
                        "at": at, "estimated": false,
                    ])
                    recordCost(dkk: 0.42, usd: 0.06, estimated: false)
                }
                if day % 3 == 1 {
                    entries.append([
                        "taskId": "task-1", "taskTitle": "Task 2", "projectId": "p-ios", "projectName": "Jarvis iOS",
                        "agent": "copilot", "source": "copilot", "metric": "premium_requests",
                        "quantity": 4.0, "costUsd": 0.17, "costDkk": 1.2,
                        "role": "research", "model": "gpt-5-mini",
                        "at": at, "estimated": false,
                    ])
                    recordCost(dkk: 1.2, usd: 0.17, estimated: false)
                }
                // A signed-in owner's month: many model calls a day across tasks and models.
                for call in 0..<(deviceData ? 40 : 0) {
                    let model = ["gpt-5", "gpt-5-mini", "claude-sonnet", "o4-mini"][call % 4]
                    entries.append([
                        "taskId": "task-\(call % 9)", "taskTitle": "Synthetic task \(call % 9)",
                        "projectId": project.0, "projectName": project.1,
                        "agent": call % 3 == 0 ? "codex" : "jarvis", "source": call % 3 == 0 ? "sandbox" : "jarvis_model",
                        "metric": call % 2 == 0 ? "input_tokens" : "output_tokens",
                        "quantity": Double(1_000 + call * 37), "costUsd": 0.01, "costDkk": 0.07,
                        "role": "chat", "model": model,
                        "at": Self.iso(dayDate.addingTimeInterval(-Double(call) * 60)), "estimated": call % 5 == 0,
                    ])
                    recordCost(dkk: 0.07, usd: 0.01, estimated: call % 5 == 0)
                }
            }
        }
        // The server sends at most 1,000 entries and says how many there were.
        let recorded = entries.count
        if deviceData, entries.count > 1_000 { entries = Array(entries.prefix(1_000)) }
        let healthCostTotals: [[String: Any]] = dailyTotals.keys.sorted().map { key in
            let v = dailyTotals[key]!
            return [
                "period": key,
                "dkk": (v.dkk * 100).rounded() / 100,
                "usd": (v.usd * 100).rounded() / 100,
                "estimatedEntries": v.estimated,
            ]
        }
        let monthlyCostTotals: [[String: Any]] = monthlyTotals.keys.sorted().map { key in
            let v = monthlyTotals[key]!
            return [
                "period": key,
                "dkk": (v.dkk * 100).rounded() / 100,
                "usd": (v.usd * 100).rounded() / 100,
                "estimatedEntries": v.estimated,
            ]
        }
        var from: Any = NSNull()
        if period != "all" { from = Self.iso(start) }
        var payload: [String: Any] = [
            "period": period,
            "from": from,
            "to": Self.iso(end),
            "codexToolCallsToday": mode == .empty ? [] : [["tool": "web_research", "count": "3"]],
            "entries": entries,
            "totalEntries": String(recorded),
            "truncated": recorded > entries.count,
            "toolCalls": mode == .empty ? [] : [["tool": "web_research", "count": "5", "costStatus": "unverified"], ["tool": "image_generation", "count": "2", "costStatus": "unverified"]],
            "healthToolUsage": [
                "date": "2026-10-31",
                "tools": mode == .empty ? [] : [["tool": "web_search", "count": "5"], ["tool": "calendar", "count": "2"]],
            ],
        ]
        if period == "all" {
            payload["monthlyCostTotals"] = monthlyCostTotals
        } else {
            payload["healthCostTotals"] = healthCostTotals
        }
        return payload
    }

    // MARK: Status

    private static func status() -> [String: Any] {
        func entry(_ id: String, _ status: String, _ details: [String: Any]? = nil) -> [String: Any] {
            var value: [String: Any] = ["id": id, "status": status, "checkedAt": ago(minutes: 2)]
            if let details { value["details"] = details }
            return value
        }
        return [
            "checkedAt": ago(minutes: 2),
            "entries": [
                entry("database", "ok", ["region": "swedencentral"]),
                entry("foundry.chat", "ok", ["deployment": "gpt-5", "evidence": "runtime-turn"]),
                entry("foundry.voice", "degraded", ["catalogue": "fallback", "deployment": "gpt-realtime"]),
                entry("foundry.embeddings", "ok", ["deployment": "text-embedding-3-large"]),
                entry("vault_index", "ok", [
                    "notes": 248, "chunks": 1_840, "embeddedChunks": 1_840,
                    "embeddingCoveragePercent": 100, "syncOutcome": "ok",
                    "lastSuccessfulSyncAt": ago(minutes: 9),
                ]),
                entry("github_app", "ok"),
                entry("google", "down", ["reason": "token_expired"]),
                entry("pc_bridge", "unknown", ["configured": false]),
                entry("runner", "ok", ["healthProbe": "ok"]),
                entry("deployed_commit", "ok", ["commit": "a1b2c3d"]),
                entry("last_error", "ok"),
            ],
            "smoke": [
                "checkedAt": ago(hours: 1),
                "entries": [
                    ["id": "chat", "status": "ok", "checkedAt": ago(hours: 1)],
                    ["id": "voice", "status": "ok", "checkedAt": ago(hours: 1)],
                    ["id": "vault", "status": "degraded", "checkedAt": ago(hours: 1), "reason": "slow"],
                ],
            ],
            "vaultMirror": [
                "state": "healthy",
                "lastSuccessAt": ago(minutes: 10),
                "writeBack": "dry-run",
                "counts": [
                    "approved": 12, "pushed": 4, "writtenBack": 0, "deleted": 1, "conflicts": 0,
                    "skipped": 2, "credentialMatches": 0, "pendingWriteBack": 0, "consecutiveFailures": 0,
                ],
                "conflictPaths": [],
            ],
        ]
    }

    // MARK: Proactive

    private static let itemIDs = [
        "6f1c0d5a-0b0e-4d6b-9d0e-000000000001",
        "6f1c0d5a-0b0e-4d6b-9d0e-000000000002",
        "6f1c0d5a-0b0e-4d6b-9d0e-000000000003",
        "6f1c0d5a-0b0e-4d6b-9d0e-000000000004",
        "6f1c0d5a-0b0e-4d6b-9d0e-000000000005",
    ]

    private func item(_ index: Int) -> [String: Any] {
        let definitions: [(String, String, String, String, String?, String)] = [
            ("Flight departs tomorrow 07:40", "Check in opens in two hours. Bring your passport.", "travel", "time_critical",
             "2026-11-01T06:40:00Z", "new"),
            ("Weekly report is due Friday", "The report has no draft yet.", "deadline", "normal", "2026-11-06T15:00:00Z", "seen"),
            ("Rain this afternoon", "Rain from 15:00. Take a jacket.", "weather", "fyi", nil, "new"),
            ("Old calendar clash", "Two meetings overlapped last week.", "clash", "normal", nil, "dismissed"),
            ("Renew library card", "Expires next month.", "todo", "fyi", nil, "snoozed"),
        ]
        let definition = definitions[index]
        let id = Self.itemIDs[index]
        let state = itemStates[id] ?? definition.5
        return [
            "id": id, "kind": "finding", "title": definition.0, "body": definition.1,
            "category": definition.2, "urgency": definition.3,
            "dueAt": definition.4.map { $0 as Any } ?? NSNull(),
            "evidence": [["source": "calendar", "label": "Calendar event", "observedAt": Self.ago(minutes: 20)]],
            "state": state,
            "snoozedUntil": (state == "snoozed" ? "2026-11-02T06:00:00Z" : nil).map { $0 as Any } ?? NSNull(),
            "fewerLikeThis": fewerIDs.contains(id), "feedback": feedbackByID[id].map { $0 as Any } ?? NSNull(), "runId": NSNull(), "todoAdded": false, "language": "en",
            "createdAt": Self.ago(hours: Double(index) + 2),
        ]
    }

    /// An older finding of a long Proactive log (`--ui-test-device-data`), one every six hours going back.
    private func olderItem(_ index: Int) -> [String: Any] {
        [
            "id": String(format: "6f1c0d5a-0b0e-4d6b-9d0e-%012d", 1_000 + index), "kind": "finding",
            "title": "Synthetic finding \(index)", "body": "An older synthetic finding.",
            "category": ["todo", "deadline", "weather", "travel"][index % 4], "urgency": "fyi",
            "dueAt": NSNull(), "evidence": [], "state": index % 3 == 0 ? "dismissed" : "seen",
            "snoozedUntil": NSNull(), "fewerLikeThis": false, "feedback": NSNull(), "runId": NSNull(),
            "todoAdded": false, "language": "en", "createdAt": Self.ago(hours: Double(index) * 6 + 30),
        ]
    }

    private func items(state: String) -> [[String: Any]] {
        if mode == .empty { return [] }
        let open = Set(["new", "seen"])
        let older = deviceData ? (0..<300).map(olderItem) : []
        return ((0..<Self.itemIDs.count).map(item) + older).filter {
            let isOpen = open.contains($0["state"] as? String ?? "")
            return state == "all" || (state == "earlier" ? !isOpen : isOpen)
        }
    }

    private func budgetState() -> (spend: Double, state: String) {
        let spend = 12.5
        let limit = Double(budget)
        if limit <= 0 || spend >= limit { return (spend, "exhausted") }
        return (spend, spend >= limit * 0.8 ? "warn" : "ok")
    }

    private func proactiveStatus() -> [String: Any] {
        let order = ["todos", "calendar", "mail", "weather", "factory", "news", "travel", "x", "health", "nutrition", "notes", "memory", "location"]
        let sources: [[String: Any]] = order.map { id in
            let enabled = sourceEnabled[id] ?? false
            var value: [String: Any] = ["id": id, "enabled": enabled]
            if !enabled {
                value["state"] = "disabled"
            } else if id == "mail" {
                value["state"] = "unavailable"
                value["reason"] = "not_connected"
            } else if id == "travel" {
                value["state"] = "not_run"
            } else {
                value["state"] = "ok"
                value["observedAt"] = Self.ago(minutes: 8)
            }
            return value
        }
        let budgetInfo = budgetState()
        return [
            "paused": paused,
            "quietNow": false,
            "nextSlotAt": "2026-10-31T13:00:00Z",
            "lastRun": runs().first.map { $0 as Any } ?? NSNull(),
            "budget": [
                "month": "2026-10", "monthlyLimitDkk": Double(budget),
                "estimatedSpendDkk": budgetInfo.spend, "state": budgetInfo.state,
            ],
            "sources": sources,
            "background": backgroundStatus(),
        ]
    }

    private func runs() -> [[String: Any]] {
        let seeded: [[String: Any]] = [
            [
                "id": "run-2", "trigger": "scheduled", "slot": "2026-10-31T11:00:00Z", "status": "done",
                "reason": NSNull(), "startedAt": Self.ago(hours: 1), "finishedAt": Self.ago(hours: 1), "findingCount": 3,
            ],
            [
                "id": "run-1", "trigger": "scheduled", "slot": "2026-10-31T09:00:00Z", "status": "done",
                "reason": NSNull(), "startedAt": Self.ago(hours: 3), "finishedAt": Self.ago(hours: 3), "findingCount": 1,
            ],
        ]
        return extraRuns.reversed() + seeded
    }

    private func startRun() -> HTTPResponse {
        if paused { return Self.response(409, ["error": "paused"]) }
        if !backgroundEnabled { return Self.response(409, ["error": "background_off"]) }
        let run: [String: Any] = [
            "id": "run-manual-\(extraRuns.count + 1)", "trigger": "manual", "slot": NSNull(), "status": "done",
            "reason": NSNull(), "startedAt": Self.iso(Self.now), "finishedAt": Self.iso(Self.now), "findingCount": 0,
        ]
        extraRuns.append(run)
        return Self.response(202, ["run": run])
    }

    private func settings() -> [String: Any] {
        let sources = ["todos", "calendar", "mail", "weather", "factory", "news", "travel", "x", "health", "nutrition", "notes", "memory", "location"]
        let categories = ["deadline", "clash", "travel", "todo", "prep", "news", "weather", "status", "suggestion"]
        return [
            "paused": paused,
            "monthlyBudgetDkk": budget,
            "monthlyBudgetMaxDkk": 1000,
            "backgroundTurnsPerDay": backgroundTurns,
            "sources": sources.map { ["id": $0, "enabled": sourceEnabled[$0] ?? false] },
            "categories": categories.map { ["id": $0, "enabled": categoryEnabled[$0] ?? false] },
            "suggestionScope": scope,
            "newsFeeds": feeds,
            "revision": String(format: "%064x", revision),
            "preferences": ["Prefers short summaries", "Do not suggest anything before 08:00"],
        ]
    }

    private func patchSettings(_ body: Data?) -> HTTPResponse {
        if failNextSave {
            failNextSave = false
            return Self.response(500, ["error": "internal_error"])
        }
        guard let body, let patch = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              patch["expectedRevision"] as? String == String(format: "%064x", revision) else {
            return Self.response(409, ["error": "settings_changed"])
        }
        if let value = patch["paused"] as? Bool { paused = value }
        if let value = patch["monthlyBudgetDkk"] as? Int {
            guard (0...1000).contains(value) else { return Self.response(400, ["error": "invalid_budget"]) }
            budget = value
        }
        if let value = patch["backgroundTurnsPerDay"] as? Int { backgroundTurns = value }
        if let value = patch["suggestionScope"] as? String { scope = value }
        if let value = patch["newsFeeds"] as? [String] { feeds = value }
        for toggle in patch["sources"] as? [[String: Any]] ?? [] {
            if let id = toggle["id"] as? String, let enabled = toggle["enabled"] as? Bool { sourceEnabled[id] = enabled }
        }
        for toggle in patch["categories"] as? [[String: Any]] ?? [] {
            if let id = toggle["id"] as? String, let enabled = toggle["enabled"] as? Bool { categoryEnabled[id] = enabled }
        }
        revision += 1
        return Self.response(200, settings())
    }

    private func backgroundStatus() -> [String: Any] {
        [
            "available": true,
            "enabled": backgroundEnabled,
            "updatedAt": Self.ago(minutes: 4),
            "paused": paused,
            "budget": ["limitDkk": Double(budget), "spentDkk": 12.5, "state": "ok"],
            "month": ["wakes": 2, "costDkk": 0.34],
            "today": ["messages": 0, "usedTurns": 2, "allowedTurns": backgroundTurns],
            "lastWake": [
                "at": Self.ago(minutes: 20), "totalMs": 4100, "inputTokens": 12_000,
                "cachedTokens": 9_000, "outputTokens": 300, "costDkk": 0.17, "outcome": "ok",
            ],
            "lastDigest": [
                "at": Self.ago(hours: 2), "outcome": "held", "reason": "nothing_urgent",
            ],
            "lastReflection": [
                "at": Self.ago(hours: 14), "messages": 18, "profileChanged": true, "memoriesSaved": 2,
            ],
            "logPending": 0,
            "slots": [
                "used": 2, "allowed": backgroundTurns, "remaining": max(0, backgroundTurns - 2),
                "lastAt": Self.ago(minutes: 20), "nextAllowedAt": NSNull(), "quiet": false,
                "queue": ["pending": 0, "leased": 0, "retrying": 0],
            ],
            "situation": [
                "revision": 3, "asOf": Self.ago(minutes: 20), "updatedAt": Self.ago(minutes: 4),
                "staleSources": [], "missingSources": ["travel"], "disabledSources": ["x"],
            ],
            "cost": [
                "coldSweepMinDkk": 0.14, "coldSweepMaxDkk": 0.28,
                "representativeToolTurnDkk": 0.17, "preflightWorstCaseDkk": 0.79,
                "estimatedDayMinDkk": Double(backgroundTurns) * 0.14,
                "estimatedDayMaxDkk": Double(backgroundTurns) * 0.28,
                "estimatedThirtyDayMinDkk": Double(backgroundTurns) * 0.14 * 30,
                "estimatedThirtyDayMaxDkk": min(100, Double(backgroundTurns) * 0.28 * 30),
            ],
        ]
    }

    private func feedback(path: String, body: Data?) -> HTTPResponse {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count == 4, let index = Self.itemIDs.firstIndex(of: parts[2]),
              let body, let payload = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              let action = payload["action"] as? String else {
            return Self.response(404, ["error": "not_found"])
        }
        switch action {
        case "fewer": fewerIDs.insert(parts[2])
        case "useful": feedbackByID[parts[2]] = "useful"
        case "wrong": feedbackByID[parts[2]] = "wrong"
        case "undo_fewer": fewerIDs.remove(parts[2])
        case "seen": itemStates[parts[2]] = "seen"
        case "dismiss": itemStates[parts[2]] = "dismissed"
        case "snooze": itemStates[parts[2]] = "snoozed"
        default: break
        }
        return Self.response(200, item(index))
    }
}

enum JarvisInsightsFixture {
    /// One client over one fixture backend, shared by the three pages so edits made in one place show in the others.
    static func makeClient() -> JarvisClient? {
        try? JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://fixture.invalid/api")!,
                retryPolicy: RetryPolicy(maximumRetries: 0)
            ),
            transport: JarvisInsightsFixtureTransport(),
            tokenStore: JarvisInsightsFixtureTokenStore(),
            accessTokenProvider: JarvisInsightsFixtureTokenProvider()
        )
    }
}

private actor JarvisInsightsFixtureTokenStore: TokenStore {
    func read() async throws -> String? { "fixture.owner.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
    func delete(matching _: String) async throws -> Bool { true }
}

private struct JarvisInsightsFixtureTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "fixture.entra.token" }
    func requestSignIn() async {}
}
