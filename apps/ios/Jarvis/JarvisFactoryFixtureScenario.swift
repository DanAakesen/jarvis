import Foundation
import JarvisCore

#if DEBUG
struct JarvisFactoryScreenshotConfiguration {
    let state: JarvisFactoryPreviewState

    static func parse(arguments: [String]) -> JarvisFactoryScreenshotConfiguration? {
        guard arguments.contains("--screenshot-factory-fixture"),
              let value = arguments.first(where: { $0.hasPrefix("--screenshot-factory-state=") })?
                .split(separator: "=", maxSplits: 1).last,
              let state = JarvisFactoryPreviewState(rawValue: String(value)) else {
            return nil
        }
        return JarvisFactoryScreenshotConfiguration(state: state)
    }
}

enum JarvisFactoryFixtureScenario {
    static var taskDetailLiveUpdatesEnabled: Bool {
#if DEBUG && targetEnvironment(simulator)
        let arguments = ProcessInfo.processInfo.arguments
        return ["--ui-test-navigation", "--ui-test-notification-tasks", "--ui-test-factory-long-detail"]
            .allSatisfy(arguments.contains) &&
            ["--ui-test-factory-live-replay", "--ui-test-factory-offline-replay"]
            .contains(where: arguments.contains)
#else
        return false
#endif
    }

    static func makeClient(state: JarvisFactoryPreviewState) throws -> JarvisFactoryClient {
        let scenario = Data(scenario(for: state).utf8)
        var history = Data(#"{"version":1,"interactions":[\#(taskDetailResponse)]}"#.utf8)
#if DEBUG && targetEnvironment(simulator)
        let arguments = ProcessInfo.processInfo.arguments
        if ["--ui-test-navigation", "--ui-test-notification-tasks", "--ui-test-factory-long-detail"]
            .allSatisfy(arguments.contains) {
            history = try longTaskHistory()
        }
#endif
        let transport = try TaskHistoryFixtureTransport(
            scenario: scenario,
            history: history,
            mergeable: state == .merge
        )
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://fixture.invalid/api")!,
                retryPolicy: RetryPolicy(maximumRetries: 0)
            ),
            transport: transport,
            tokenStore: FactoryScreenshotTokenStore(),
            accessTokenProvider: FactoryScreenshotTokenProvider()
        )
        return JarvisFactoryClient(client: client)
    }

    private static func scenario(for state: JarvisFactoryPreviewState) -> String {
        let projectResponse = #"""
        {
          "method":"GET","path":"/api/factory/projects",
          "response":{"statusCode":200,"body":[{
            "id":"7","name":"Example project","repo":"example/example","default_branch":"main",
            "default_agent":"copilot","policy":"deliver_pr"
          }]}
        }
        """#
        if state == .loading {
            return #"""
            {"version":1,"interactions":[
              \#(projectResponse)
            ]}
            """#
        }
        let releasesResponse = #"""
        {
          "method":"GET","path":"/api/factory/projects/7/releases","query":{"history":"defer"},
          "response":{"statusCode":200,"body":{
            "project":{"id":"7","name":"Example project","repo":"example/example","defaultBranch":"main"},
            "releases":[{
              "id":"31","version":"v2.1.0","sha":"abcdef1234567890","status":"released",
              "createdAt":"2026-10-30T09:00:00Z","releasedAt":"2026-10-30T10:00:00Z",
              "title":"v2.1.0","state":"current","detail":"Deployment to production succeeded",
              "deliveredAt":"2026-10-30T10:00:00Z"
            }],
            "pullRequests":[{
              "id":"19","number":19,"branch":"factory/example","headSha":"abcdef1234567890",
              "state":"closed","checks":"success","taskId":"21"
            }],
            "workflowRuns":[{
              "id":"51","workflow":"iOS CI","trigger":"push","headSha":"abcdef1234567890",
              "status":"completed","conclusion":"success","startedAt":"2026-10-30T09:10:00Z",
              "completedAt":"2026-10-30T09:15:00Z","releaseId":"31","pullRequestNumber":19,"taskId":"21"
            }],
            "deployments":[{
              "id":"61","releaseId":"31","environment":"production","status":"success",
              "at":"2026-10-30T10:00:00Z"
            }],
            "graph":{
              "fetchedAt":"2026-10-30T10:00:00Z","truncated":false,
              "commits":[{
                "sha":"abcdef1234567890","message":"Add a synthetic release example",
                "author":"Example contributor","committedAt":"2026-10-30T08:30:00Z","parents":[]
              }]
            }
          }}
        }
        """#
        let boardResponse = boardInteraction(for: state)
        // Releases are read ahead behind a project's page, so every state answers them. The fixtures stand for a server
        // without the timeline, so Releases shows the list.
        let timelineResponse = #"""
        {
          "method":"GET","path":"/api/factory/projects/7/release-timeline",
          "response":{"statusCode":404,"body":{"error":"Not found"}}
        }
        """#
        var interactions = [projectResponse, releasesResponse, timelineResponse]
        if state.segment != .releases {
            interactions.append(boardResponse)
            if state != .error { interactions.append(overviewInteraction(empty: state == .empty)) }
        }
        let encodedInteractions = interactions.joined(separator: ",")
        return #"{"version":1,"interactions":[\#(encodedInteractions)]}"#
    }

    private static func boardInteraction(for state: JarvisFactoryPreviewState) -> String {
        if state == .error {
            return #"""
            {
              "method":"GET","path":"/api/factory/board","query":{"project":"7"},
              "response":{"statusCode":503,"body":{"error":"Synthetic fixture failure"}}
            }
            """#
        }
        let stale = state == .stale || state == .offline || state == .reconnecting
        let cards = state == .empty ? #"""
        {"in_progress":[],"in_review":[],"ready":[],"backlog":[],"needs_dan":[],"done":[]}
        """# : #"""
        {
          "in_progress":[{
            "issue":{
              "number":9,"url":"https://github.com/example/example/issues/9","title":"Synthetic release task",
              "taskCode":null,"labels":["factory"],"worker":"Copilot","state":"open",
              "updatedAt":"2026-10-30T08:00:00Z","closedAt":null,"blockedBy":[3]
            },
            "pr":{"number":19,"url":"https://github.com/example/example/pull/19","draft":false,"checks":"pending"},
            "task":{
              "id":"21","state":"Running","agent":"copilot","activity":"Synthetic fixture task",
              "attemptCount":1,"branch":"factory/synthetic","startedAt":"2026-10-30T08:00:00Z",
              "latestSessionEndReason":null
            }
          },{
            "issue":{
              "number":12,"url":"https://github.com/example/example/issues/12","title":"Synthetic layout task",
              "taskCode":null,"labels":["factory"],"worker":"Codex","state":"open",
              "updatedAt":"2026-10-30T08:10:00Z","closedAt":null,"blockedBy":[]
            },
            "pr":null,
            "task":{
              "id":"23","state":"Running","agent":"codex","activity":"Editing a synthetic file",
              "attemptCount":1,"branch":"factory/synthetic-layout","startedAt":"2026-10-30T08:10:00Z",
              "latestSessionEndReason":null
            }
          }],
          "in_review":[{
            "issue":{
              "number":13,"url":"https://github.com/example/example/issues/13","title":"Synthetic review example",
              "taskCode":null,"labels":["factory"],"worker":"Codex","state":"open",
              "updatedAt":"2026-10-30T08:20:00Z","closedAt":null,"blockedBy":[]
            },
            "pr":{"number":20,"url":"https://github.com/example/example/pull/20","draft":false,"checks":"success"},
            "task":{
              "id":"24","state":"Running","agent":"codex","activity":null,
              "attemptCount":1,"branch":"factory/synthetic-review","startedAt":"2026-10-30T08:20:00Z",
              "latestSessionEndReason":null
            }
          }],
          "ready":[{
            "issue":{
              "number":14,"url":"https://github.com/example/example/issues/14","title":"Synthetic ready issue",
              "taskCode":null,"labels":["usage"],"worker":null,"state":"open",
              "updatedAt":"2026-10-30T08:25:00Z","closedAt":null,"blockedBy":[]
            },
            "pr":null,"task":null
          }],
          "backlog":[{
            "issue":{
              "number":15,"url":"https://github.com/example/example/issues/15","title":"Synthetic backlog issue",
              "taskCode":null,"labels":[],"worker":null,"state":"open",
              "updatedAt":"2026-10-30T08:26:00Z","closedAt":null,"blockedBy":[]
            },
            "pr":null,"task":null
          }],
          "needs_dan":[{
            "issue":{
              "number":16,"url":"https://github.com/example/example/issues/16","title":"Synthetic iPhone test",
              "taskCode":null,"labels":["awaiting-test"],"worker":"CopilotLocal","state":"open",
              "updatedAt":"2026-10-30T09:50:00Z","closedAt":null,"blockedBy":[]
            },
            "pr":null,"task":null
          },{
            "issue":{
              "number":10,"url":"https://github.com/example/example/issues/10","title":"Synthetic decision",
              "taskCode":null,"labels":["needs-decision"],"worker":"Codex","state":"open",
              "updatedAt":"2026-10-30T08:30:00Z","closedAt":null,"blockedBy":[]
            },
            "pr":null,
            "task":{
              "id":"22","state":"NeedsAttention","agent":"codex","activity":"Synthetic decision",
              "attemptCount":1,"branch":null,"startedAt":null,"latestSessionEndReason":"crashed"
            }
          }],
          "done":[]
        }
        """#
        let columnList = [
            ("in_progress", "in_progress"),
            ("in_review", "in_review"),
            ("ready", "ready"),
            ("backlog", "backlog"),
            ("needs_dan", "needs_dan"),
            ("done", "done"),
        ].map { id, key in
            #"{"id":"\#(id)","cards":\#(jsonArray(for: key, in: cards))}"#
        }.joined(separator: ",")
        return #"""
        {
          "method":"GET","path":"/api/factory/board","query":{"project":"7"},
          "response":{"statusCode":200,"body":{
            "project":{"id":"7","repo":"example/example"},
            "fetchedAt":"2026-10-30T10:00:00Z","stale":\#(stale),
            "columns":[\#(columnList)]
          }}
        }
        """#
    }

    /// The delivery overview the board's work adds up to: one piece of work in every tone, including a merged change
    /// whose deployment is still running after its worker exited.
    private static func overviewInteraction(empty: Bool) -> String {
        let steps = ["queued", "coding", "pull_request", "checks", "review", "merged", "released"]
        func stepList(_ states: [String]) -> String {
            zip(steps, states).map { #"{"id":"\#($0)","state":"\#($1)","detail":null}"# }.joined(separator: ",")
        }
        func item(
            _ number: Int, _ title: String, taskID: String?, worker: String?, priority: String?, area: String?,
            tone: String, headline: String, action: String? = nil, steps: String, pr: String = "null",
            rollout: String = "null", extra: String = ""
        ) -> String {
            let quote: (String?) -> String = { $0.map { #""\#($0)""# } ?? "null" }
            let areaJSON = area.map { #"{"name":"\#($0)","source":"label"}"# } ?? "null"
            return #"""
            {
              "issue":{"number":\#(number),"url":"https://github.com/example/example/issues/\#(number)","title":"\#(title)"},
              "taskId":\#(quote(taskID)),"worker":\#(quote(worker)),"priority":\#(quote(priority)),
              "area":\#(areaJSON),"milestone":null,"phase":null,"tone":"\#(tone)",
              "headline":"\#(headline)","action":\#(quote(action)),"steps":[\#(steps)],
              "pr":\#(pr),"rollout":\#(rollout),
              "updatedAt":"2026-10-30T09:50:00Z","evidenceAt":"2026-10-30T10:00:00Z","stale":false\#(extra)
            }
            """#
        }
        let pending = "pending"
        let items: [String] = empty ? [] : [
            item(16, "Synthetic iPhone test", taskID: nil, worker: "CopilotLocal", priority: "normal", area: "iPhone",
                 tone: "needs_dan", headline: "Ready for your test.", action: "Try it on your iPhone.",
                 steps: stepList(Array(repeating: "complete", count: 5) + [pending, pending]),
                 extra: #","awaitingTest":true,"test":{"revision":"synthetic-1","try":"Open the synthetic page.","expect":"It shows the synthetic result.","build":null}"#),
            item(10, "Synthetic decision", taskID: "22", worker: "Codex", priority: "high", area: "Backend",
                 tone: "needs_dan", headline: "The agent stopped without a pull request.",
                 action: "Decide whether to retry or close it.",
                 steps: stepList(["complete", "needs_dan"] + Array(repeating: pending, count: 5))),
            item(9, "Synthetic release task", taskID: "21", worker: "Copilot", priority: "normal", area: "iPhone",
                 tone: "working", headline: "Checks are running on the pull request.",
                 steps: stepList(["complete", "complete", "complete", "current"] + Array(repeating: pending, count: 3)),
                 pr: #"{"number":19,"url":"https://github.com/example/example/pull/19","draft":false,"checks":"pending"}"#),
            item(13, "Synthetic review example", taskID: "24", worker: "Codex", priority: "normal", area: "Backend",
                 tone: "working", headline: "Checks passed. Waiting for review.",
                 steps: stepList(["complete", "complete", "complete", "complete", "current", pending, pending]),
                 pr: #"{"number":20,"url":"https://github.com/example/example/pull/20","draft":false,"checks":"passing"}"#),
            item(8, "Synthetic deployment", taskID: nil, worker: "Copilot", priority: nil, area: "Backend",
                 tone: "working", headline: "Merged. The deployment is still running.",
                 steps: stepList(Array(repeating: "complete", count: 6) + ["current"]),
                 pr: #"{"number":18,"url":"https://github.com/example/example/pull/18","draft":false,"checks":"passing"}"#,
                 rollout: #"{"status":"pending","basis":"exact","sha":"abcdef1000000000000000000000000000000000","detail":"The production deployment is running."}"#),
            item(12, "Synthetic layout task", taskID: "23", worker: "Codex", priority: nil, area: nil,
                 tone: "working", headline: "The agent is coding.",
                 steps: stepList(["complete", "current"] + Array(repeating: pending, count: 5))),
            item(14, "Synthetic ready issue", taskID: nil, worker: nil, priority: "low", area: nil,
                 tone: "queued", headline: "Ready to start.",
                 steps: stepList(["current"] + Array(repeating: pending, count: 6)),
                 extra: #","queueSection":"ready""#),
            item(15, "Synthetic backlog issue", taskID: nil, worker: nil, priority: nil, area: nil,
                 tone: "queued", headline: "In the backlog.", steps: "", extra: #","queueSection":"backlog""#),
            item(7, "Synthetic finished task", taskID: nil, worker: "Copilot", priority: "normal", area: "Backend",
                 tone: "done", headline: "Released and live.",
                 steps: stepList(Array(repeating: "complete", count: 7)),
                 pr: #"{"number":17,"url":"https://github.com/example/example/pull/17","draft":false,"checks":"passing"}"#,
                 rollout: #"{"status":"verified","basis":"exact","sha":"abcdef0000000000000000000000000000000000","detail":"Live in production."}"#),
        ]
        let counts = empty ? (0, 0, 0, 0) : (2, 4, 2, 1)
        let tests = empty ? 0 : 1
        return #"""
        {
          "method":"GET","path":"/api/factory/overview","query":{"project":"7","include":"tests","verdicts":"1"},
          "response":{"statusCode":200,"body":{
            "project":{"id":"7","repo":"example/example"},
            "generatedAt":"2026-10-30T10:00:00Z","reconciledAt":"2026-10-30T10:00:00Z","reason":"reconcile",
            "stale":false,"doneWindowHours":48,
            "counts":{"needsDan":\#(counts.0),"working":\#(counts.1),"queued":\#(counts.2),"done":\#(counts.3),
                      "total":\#(counts.0 + counts.1 + counts.2 + counts.3),"awaitingTest":\#(tests)},
            "testDevices":{"iphone":\#(tests),"windows":0,"watch":0,"backend":0,"other":0},
            "workingStages":{"coding":\#(tests),"checks":\#(tests),"review":\#(tests),"release":\#(tests),"other":0},
            "workingFailing":{"coding":0,"checks":0,"review":0,"release":0,"other":0},
            "items":[\#(items.joined(separator: ","))],
            "truncated":false,"drift":[]
          }}
        }
        """#
    }

    private static func jsonArray(for key: String, in source: String) -> String {
        guard let data = source.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: [Any]],
              var cards = value[key] else { return "[]" }
#if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--ui-test-notification-tasks"), key == "in_progress",
           var issueCard = cards.first as? [String: Any], var issue = issueCard["issue"] as? [String: Any] {
            issue["number"] = 11
            issue["title"] = "Synthetic issue without a task"
            issue["url"] = "https://github.com/example/example/issues/11"
            issueCard["issue"] = issue
            issueCard["task"] = NSNull()
            issueCard["pr"] = NSNull()
            cards.append(issueCard)
        }
        if ProcessInfo.processInfo.arguments.contains("--ui-test-page-chrome"), key == "in_progress",
           let original = cards.first as? [String: Any] {
            cards = (0..<16).map { offset -> [String: Any] in
                var card = original
                var issue = card["issue"] as! [String: Any]
                issue["number"] = 100 + offset
                issue["title"] = "Synthetic scrolling task \(offset + 1)"
                issue["url"] = "https://github.com/example/example/issues/\(100 + offset)"
                card["issue"] = issue
                var task = card["task"] as! [String: Any]
                task["id"] = String(200 + offset)
                card["task"] = task
                return card
            }
        }
#endif
        guard let array = try? JSONSerialization.data(withJSONObject: cards),
              let text = String(data: array, encoding: .utf8) else {
            return "[]"
        }
        return text
    }

#if DEBUG && targetEnvironment(simulator)
    private static func longTaskHistory() throws -> Data {
        let original = try JSONSerialization.jsonObject(with: Data(taskDetailResponse.utf8)) as! [String: Any]
        var body = (original["response"] as! [String: Any])["body"] as! [String: Any]
        body["request"] = """
        Synthetic native task-detail acceptance request. Use only example/example and fixture task 21.

        Review the release branch before preparing a pull request. Read the existing implementation and preserve the original request exactly, including paragraph breaks, punctuation, and the Danish words æble, øvelse, and åbning.

        Trace the public runner messages separately from private thought chunks and low-level notifications. Keep useful check results, task transitions, artifact references, and earlier failures visible without flooding the main task page.

        An earlier workspace reported disk_low. Retain that historical error even after newer progress arrives; do not mistake a later disk snapshot for proof that the failure never happened.

        Verify the recorded sandbox minutes and provider usage. Missing prices, token totals, and premium requests are unavailable, not zero. Do not invent measurements or contact a live runner.

        Check the collapsed request, expand it to read every paragraph, and collapse it again. The original source must remain unchanged after history pagination and pull-to-refresh.

        Acceptance ends here: synthetic task 21 only; no production task may be opened, changed, resumed, or retried.
        """
        let formatter = ISO8601DateFormatter()
        let start = Date(timeIntervalSince1970: 1_793_347_200)
        let events: [[String: Any]] = (0..<1_200).map { offset in
            let page = offset / 100 + 1
            let position = offset % 100
            var type = "acp_notification"
            var summary = "Synthetic runner notification"
            var payload: [String: Any] = [
                "invocationId": "fixture-invocation-\(page)",
                "data": [
                    "method": "session/update",
                    "params": [
                        "sessionId": "fixture-session",
                        "update": [
                            "sessionUpdate": "agent_thought_chunk",
                            "content": ["type": "text", "text": "PRIVATE_THOUGHT_SENTINEL_1708"]
                        ]
                    ]
                ]
            ]
            switch position {
            case 0:
                type = "state_changed"
                summary = "Synthetic progress page \(page)"
                payload = ["from": "Ready", "to": "Running"]
            case 1:
                type = offset == 1 ? "disk_low" : "disk_snapshot"
                summary = offset == 1 ? "Synthetic earlier disk_low: workspace needs attention" : "Synthetic workspace disk snapshot"
                payload = ["data": ["freeBytes": 1_073_741_824, "usedBytes": 2_147_483_648, "totalBytes": 3_221_225_472]]
            case 80...82:
                let chunks = ["Synthetic public progress \(page): ", "reviewed the release.\n", "Checks and artifacts follow."]
                payload = [
                    "invocationId": "fixture-invocation-\(page)",
                    "data": [
                        "method": "session/update",
                        "params": [
                            "sessionId": "fixture-session",
                            "update": [
                                "sessionUpdate": "agent_message_chunk",
                                "content": ["type": "text", "text": chunks[position - 80]]
                            ]
                        ]
                    ]
                ]
            case 90:
                payload = [
                    "invocationId": "fixture-invocation-\(page)",
                    "data": [
                        "method": "session/update",
                        "params": [
                            "sessionId": "fixture-session",
                            "update": [
                                "sessionUpdate": "tool_call_update",
                                "title": "Synthetic workspace inspection \(page)", "status": "completed",
                                "rawOutput": "LOW_LEVEL_SENTINEL_1708"
                            ]
                        ]
                    ]
                ]
            case 91:
                type = "checks_started"
                summary = "Synthetic checks started \(page)"
                payload = ["checks": "pending"]
            case 92:
                type = "checks_completed"
                summary = "Synthetic checks passed \(page)"
                payload = ["conclusion": "success"]
            case 93:
                type = "pull_request_updated"
                summary = "Synthetic pull request #19 updated \(page)"
                payload = ["number": 19, "url": "https://github.com/example/example/pull/19"]
            case 94:
                type = "artifact_created"
                summary = "Synthetic test report page \(page)"
                payload = ["name": "fixture-report-\(page).xml"]
            default:
                if position.isMultiple(of: 3) || position >= 95 {
                    payload = [
                        "invocationId": "fixture-invocation-\(page)",
                        "data": [
                            "method": "session/heartbeat",
                            "params": ["sessionId": "fixture-session", "metadata": "LOW_LEVEL_SENTINEL_1708"]
                        ]
                    ]
                }
            }
            if offset == 1_199, taskDetailLiveUpdatesEnabled {
                type = "task_result"
                summary = "Synthetic latest progress 1200"
                payload = ["result": summary]
            }
            return [
                "id": String(offset + 1), "taskId": "21", "type": type, "summary": summary,
                "payload": payload, "payloadTruncated": false, "source": "runner",
                "at": formatter.string(from: start.addingTimeInterval(Double(offset)))
            ]
        }
        // The real API is oldest-first with 100-record pages; include the empty terminal page.
        let interactions: [[String: Any]] = stride(from: 0, through: events.count, by: 100).map { offset in
            var interaction = original
            var page = body
            page["events"] = Array(events.dropFirst(offset).prefix(100))
            interaction["query"] = ["eventLimit": "100", "eventOffset": String(offset)]
            interaction["response"] = ["statusCode": 200, "body": page]
            return interaction
        }
        return try JSONSerialization.data(withJSONObject: ["version": 1, "interactions": interactions])
    }
#endif

    private static let taskDetailResponse = #"""
    {
      "method":"GET","path":"/api/factory/tasks/21",
      "query":{"eventLimit":"100","eventOffset":"0"},
      "response":{"statusCode":200,"body":{
        "id":"21","projectId":"7","issueNumber":9,"originMessageId":null,
        "title":"Synthetic release task","request":"Review the synthetic release and report any blocking checks.",
        "source":"board","agent":"copilot","modelOverride":null,"reasoningOverride":null,"state":"Running",
        "activity":"Synthetic fixture task","priority":0,"attemptCount":1,"nextAttemptAt":null,
        "branch":"factory/synthetic","pullRequest":{"number":19,"url":"https://github.com/example/example/pull/19","state":"open"},
        "checks":"pending","checkConclusion":null,"usageSummary":{"inputTokens":1200,"outputTokens":450,"costDkk":0.12},
        "latestSessionEndReason":null,"createdAt":"2026-10-30T07:30:00Z",
        "startedAt":"2026-10-30T08:00:00Z","finishedAt":null,
        "events":[{
          "id":"5","type":"disk_snapshot","summary":"Synthetic workspace disk snapshot",
          "payload":{"data":{"freeBytes":1073741824,"usedBytes":2147483648,"totalBytes":3221225472}},
          "payloadTruncated":false,"source":"runner","at":"2026-10-30T09:00:00Z"
        },{
          "id":"6","type":"artifact_created","summary":"Synthetic test report",
          "payload":{"name":"fixture-report.xml"},"payloadTruncated":false,"source":"runner",
          "at":"2026-10-30T09:15:00Z"
        }],
        "usage":[{
          "id":"usage-1","source":"sandbox","metric":"minutes","quantity":12,
          "costDkk":null,"sandboxSessionId":"fixture-session","at":"2026-10-30T09:15:00Z","estimated":true
        }]
      }}
    }
    """#
}

/// Task detail and the board can load independently when a notification opens a task.
private struct TaskHistoryFixtureTransport: HTTPTransport {
    let scenario: Data
    let history: Data
    var mergeable = false
    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if request.method == .get, request.url.path == "/api/factory/tasks/21/status" {
            let scenario = Data(#"{"version":1,"interactions":[\#(deliveryStatusResponse)]}"#.utf8)
            return try await FixtureTransport(scenario: scenario).send(request)
        }
        if request.method == .get, request.url.path == "/api/factory/tasks/21/pull-request" {
            var query: [String: String] = [:]
            for item in URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? [] {
                guard let value = item.value, query[item.name] == nil else {
                    throw FixtureTransportError.requestMismatch
                }
                query[item.name] = value
            }
            let body: [String: Any]
            switch query["view"] {
            case "diff": body = ["pullRequest": 19, "files": [["path": "README.md", "additions": 2, "deletions": 1, "patch": "Synthetic fixture diff"]]]
            case "reviews": body = ["pullRequest": 19, "reviews": [["author": "fixture-reviewer", "state": "COMMENTED", "body": "Synthetic review evidence"]]]
            case "log": body = ["runId": query["runId"] ?? "0", "jobs": [["name": "Synthetic iOS checks", "steps": ["Checkout", "Build"]]]]
            default: throw FixtureTransportError.requestMismatch
            }
            let interaction: [String: Any] = [
                "method": "GET", "path": request.url.path, "query": query,
                "response": ["statusCode": 200, "body": body],
            ]
            let scenario = try JSONSerialization.data(withJSONObject: ["version": 1, "interactions": [interaction]])
            return try await FixtureTransport(scenario: scenario).send(request)
        }
        if request.method == .post, request.url.path == "/api/factory/tasks/21/pull-request-actions" {
            let interaction: [String: Any] = [
                "method": "POST", "path": request.url.path,
                "response": ["statusCode": 200, "body": ["status": "accepted"]],
            ]
            let scenario = try JSONSerialization.data(withJSONObject: ["version": 1, "interactions": [interaction]])
            return try await FixtureTransport(scenario: scenario).send(request)
        }
        if request.method == .post, request.url.path.hasPrefix("/api/factory/issues/"),
           request.url.path.hasSuffix("/verdict") {
            // The receipt echoes the request, as the service does for a saved verdict.
            guard let body = request.body,
                  let sent = try JSONSerialization.jsonObject(with: body) as? [String: Any],
                  let issue = Int(request.url.deletingLastPathComponent().lastPathComponent) else {
                throw FixtureTransportError.requestMismatch
            }
            let interaction: [String: Any] = [
                "method": "POST", "path": request.url.path,
                "response": ["statusCode": 200, "body": [
                    "requestId": sent["requestId"] ?? "", "verdict": sent["verdict"] ?? "",
                    "issue": issue, "project": sent["project"] ?? "",
                ]],
            ]
            let scenario = try JSONSerialization.data(withJSONObject: ["version": 1, "interactions": [interaction]])
            return try await FixtureTransport(scenario: scenario).send(request)
        }
        if request.url.path == "/api/factory/tasks/21" {
            return try await replay(request, from: history)
        }
        return try await replay(request, from: scenario)
    }

    /// FixtureTransport is ordered and single-use. Picking the matching interaction first lets a page read it again,
    /// and lets reads that run side by side arrive in any order.
    private func replay(_ request: HTTPRequest, from data: Data) async throws -> HTTPResponse {
        guard let scenario = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let interactions = scenario["interactions"] as? [[String: Any]] else {
            throw FixtureTransportError.invalidScenario
        }
        var query: [String: String] = [:]
        for item in URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? [] {
            guard let value = item.value, query[item.name] == nil else {
                throw FixtureTransportError.requestMismatch
            }
            query[item.name] = value
        }
        let matches = interactions.filter {
            $0["method"] as? String == request.method.rawValue &&
            $0["path"] as? String == request.url.path &&
            ($0["query"] as? [String: String] ?? [:]) == query
        }
        guard matches.count == 1 else { throw FixtureTransportError.requestMismatch }
        let page = try JSONSerialization.data(withJSONObject: [
            "version": scenario["version"] ?? 1, "interactions": matches
        ])
        return try await FixtureTransport(scenario: page).send(request)
    }

    private var deliveryStatusResponse: String {
        #"""
        {
          "method":"GET","path":"/api/factory/tasks/21/status",
          "response":{"statusCode":200,"body":{
            "taskId":"21","flowStep":"review","projectName":"Example project",
            "flowStages":[
              {"id":"queued","label":"Queued","state":"complete"},
              {"id":"working","label":"Working","state":"complete"},
              {"id":"pull_request","label":"Pull request","state":"complete","url":"https://github.com/example/example/pull/19"},
              {"id":"checks","label":"Checks","state":"complete","detail":"All required checks passed."},
              {"id":"review","label":"Review","state":"current","detail":"The worker is verifying the review outcome."},
              {"id":"merge_queue","label":"Merge queue","state":"pending"},
              {"id":"merged","label":"Merged","state":"pending"}
            ],
            "workerState":"Running","headline":"Review changes",
            "explanation":"CI passed. Jarvis is still verifying that the worker finished.",
            "checkedAt":"2026-10-30T09:15:00Z","baseBranch":"main","rulesVerified":true,
            "pullRequest":{"number":19,"url":"https://github.com/example/example/pull/19","state":"open",
              "headSha":"abcdef0123456789abcdef0123456789abcdef01","checks":"passed","checkRuns":[
                {"name":"Synthetic iOS checks","state":"passed","conclusion":"success","url":null,"runId":52}
              ]},
            "deployment":null,"canMerge":\#(mergeable),"canRerun":false
          }}
        }
        """#
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
#if DEBUG && targetEnvironment(simulator)
        if JarvisFactoryFixtureScenario.taskDetailLiveUpdatesEnabled,
           request.url.path == "/api/factory/tasks/21/events" {
            guard request.method == .get else { throw FixtureTransportError.requestMismatch }
            if ProcessInfo.processInfo.arguments.contains("--ui-test-factory-offline-replay") {
                throw HTTPTransportFailure.network
            }
            let cursorValue = request.headers.first {
                $0.key.caseInsensitiveCompare("Last-Event-ID") == .orderedSame
            }?.value ?? "0"
            guard let cursor = Int(cursorValue), (0...1_200).contains(cursor),
                  let scenario = try JSONSerialization.jsonObject(with: history) as? [String: Any],
                  let interactions = scenario["interactions"] as? [[String: Any]] else {
                throw FixtureTransportError.invalidScenario
            }
            let events = try interactions.flatMap { interaction -> [[String: Any]] in
                guard let response = interaction["response"] as? [String: Any],
                      let body = response["body"] as? [String: Any],
                      let events = body["events"] as? [[String: Any]] else {
                    throw FixtureTransportError.invalidScenario
                }
                return events
            }
            let frames: [Data] = try events.compactMap { event in
                guard let id = event["id"] as? String, let number = Int(id) else {
                    throw FixtureTransportError.invalidScenario
                }
                guard number > cursor else { return nil }
                let json = try JSONSerialization.data(withJSONObject: event, options: [.sortedKeys])
                return Data("event: task\nid: \(id)\ndata: \(String(decoding: json, as: UTF8.self))\n\n".utf8)
            }
            let batches = stride(from: 0, to: frames.count, by: 100).map { offset in
                frames.dropFirst(offset).prefix(100).reduce(into: Data()) { $0.append($1) }
            }
            let playback = FactoryTaskReplayPlayback(
                chunks: batches + [Data("event: ready\ndata: {}\n\n".utf8)]
            )
            return HTTPStreamResponse(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                body: AsyncThrowingStream(unfolding: { try await playback.next() })
            )
        }
#endif
        return try await FixtureTransport(scenario: scenario).stream(request)
    }
}

#if DEBUG && targetEnvironment(simulator)
private actor FactoryTaskReplayPlayback {
    let chunks: [Data]
    private var index = 0

    init(chunks: [Data]) { self.chunks = chunks }

    func next() async throws -> Data? {
        try Task.checkCancellation()
        // Leave time to inspect the oldest HTTP page and use navigation before replay.
        try await Task.sleep(for: index == 0 ? .seconds(30) : .milliseconds(500))
        if index < chunks.count {
            let chunk = chunks[index]
            index += 1
            return chunk
        }
        // A ready signal is not EOF. Keep the stream alive until its consumer cancels.
        try await Task.sleep(for: .seconds(30))
        return Data(": synthetic task 21 keepalive\n\n".utf8)
    }
}
#endif

private actor FactoryScreenshotTokenStore: TokenStore {
    func read() async throws -> String? { "fixture.owner.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
    func delete(matching _: String) async throws -> Bool { true }
}

private struct FactoryScreenshotTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "fixture.entra.token" }
    func requestSignIn() async {}
}
#else
/// Fixture data and screenshot launch arguments exist only in Debug builds; a Release build has none of them.
struct JarvisFactoryScreenshotConfiguration {
    let state: JarvisFactoryPreviewState

    static func parse(arguments: [String]) -> JarvisFactoryScreenshotConfiguration? { nil }
}

enum JarvisFactoryFixtureScenario {
    static var taskDetailLiveUpdatesEnabled: Bool { false }

    static func makeClient(state: JarvisFactoryPreviewState) throws -> JarvisFactoryClient {
        throw URLError(.unsupportedURL)
    }
}
#endif
