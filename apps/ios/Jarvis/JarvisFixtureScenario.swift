import Foundation
import JarvisCore

enum JarvisFixtureScenario {
    static func makeClient(
        emptyActivity: Bool = false,
        calendarChangeFixture: Bool = false
    ) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://fixture.invalid/api")!
            ),
            transport: JarvisChatFeedbackFixtureTransport(base: JarvisRuntimeTestFixtureTransport(base: WorkspaceFixtureTransport(base: FixtureTransport(scenario: try fixtureScenarioData(
                emptyActivity: emptyActivity, calendarChangeFixture: calendarChangeFixture
            )), completedActivity: emptyActivity))),
            tokenStore: FixtureTokenStore(),
            accessTokenProvider: FixtureTokenProvider()
        )
    }

    private static func fixtureScenarioData(
        emptyActivity: Bool, calendarChangeFixture: Bool
    ) throws -> Data {
        let data = Data(scenario.utf8)
        let voiceHistory: Bool
        let notificationTasks: Bool
#if targetEnvironment(simulator)
        voiceHistory = ProcessInfo.processInfo.arguments.contains("--ui-test-voice-history")
        notificationTasks = ProcessInfo.processInfo.arguments.contains("--ui-test-notification-tasks")
#else
        voiceHistory = false
        notificationTasks = false
#endif
        guard emptyActivity || calendarChangeFixture || voiceHistory || notificationTasks else { return data }
        guard var root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              var interactions = root["interactions"] as? [[String: Any]],
              let index = interactions.firstIndex(where: { $0["path"] as? String == "/api/now" }),
              var response = interactions[index]["response"] as? [String: Any] else {
            throw FixtureTransportError.invalidScenario
        }

        if notificationTasks, var body = response["body"] as? [String: Any],
           var items = body["items"] as? [[String: Any]] {
            items.append(["id": "26", "category": "alert", "title": "Synthetic task is now Running",
                          "link": "task:21", "at": "2026-10-30T09:32:00Z"])
            body["items"] = items
            response["body"] = body
        }
        if emptyActivity || calendarChangeFixture {
            response["body"] = [
                "running": [],
                "items": [],
                "updatedAt": "2026-10-30T09:34:00Z",
                "confirmations": [],
            ]
        }
#if targetEnvironment(simulator)
        if calendarChangeFixture {
            let summary = "Synthetic preview — no calendar writes.\nReschedule the meeting:\n• Title: Product review\n• From: 2 November 2026, 09:00–09:30\n• To: 2 November 2026, 10:00–10:30\n• Time zone: Europe/Copenhagen"
            response["body"] = [
                "running": [], "items": [],
                "updatedAt": "2026-11-01T09:34:00Z",
                "confirmations": [[
                    "id": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                    "actionKind": "calendar_change",
                    "summary": summary,
                    "expiresAt": "2026-11-01T09:44:00Z",
                ]],
            ]
        }
#endif
        var interaction = interactions[index]
        interaction["response"] = response
        interactions[index] = interaction
        if voiceHistory,
           let historyIndex = interactions.firstIndex(where: { $0["path"] as? String == "/api/conversation/history" }),
           var historyResponse = interactions[historyIndex]["response"] as? [String: Any],
           var body = historyResponse["body"] as? [String: Any],
           var messages = body["messages"] as? [[String: Any]] {
            for (id, role, text) in [
                ("420", "dan", "Synthetic spoken question"),
                ("421", "jarvis", "Synthetic spoken answer"),
            ] {
                messages.append([
                    "id": id, "sessionId": "13", "channel": "voice", "language": "en", "role": role,
                    "text": text, "interrupted": false, "at": "2026-10-30T09:34:30Z",
                    "toolCalls": [], "attachments": [],
                ])
            }
            body["messages"] = messages
            historyResponse["body"] = body
            interactions[historyIndex]["response"] = historyResponse
        }
        root["interactions"] = interactions
        return try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys])
    }

    static func makeSettingsClient() throws -> JarvisSettingsClient {
        JarvisSettingsClient(client: try makeSettingsJarvisClient())
    }

    private static func makeSettingsJarvisClient() throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://fixture.invalid/api")!
            ),
            transport: try JarvisSettingsFixtureTransport(scenario: Data(settingsScenario.utf8)),
            tokenStore: FixtureTokenStore(),
            accessTokenProvider: FixtureTokenProvider()
        )
    }

    private static let settingsScenario = #"""
    {
      "version": 1,
      "interactions": [{
        "method": "GET",
        "path": "/api/settings",
        "response": {
          "statusCode": 200,
          "body": {
            "settings": {
              "appearance": {"theme": "system"},
              "personality": {"responseStyle": "balanced", "modeInstructions": {"present": "Synthetic present instruction"}},
              "homeBrief": {"instruction": "Synthetic grounded Home brief instruction", "maxVisibleLines": 3},
              "homeBriefing": {"instruction": "Synthetic Home briefing instruction"},
              "identity": {"description": "Synthetic assistant Soul"},
              "aboutMe": {"text": "Synthetic About me"},
              "presentation": {"showWork": true},
              "xWatchlist": {"watches": [
                {"id": "sample-person", "handle": "fixture_lab", "interest": "Battery recall notices for home storage systems, including newly affected models and replacement instructions.\n\nAlso watch for firmware updates that resolve charging faults or change maintenance requirements.", "delivery": "push", "enabled": true},
                {"id": "sample-topic", "handle": null, "interest": "Local rail service closures", "delivery": "inbox", "enabled": false}
              ]},
              "voice": {"minimizeWindowsOnVoiceStart": false, "sharedViewInstruction": "Fixture instruction for what to notice while Dan shares his camera or screen."},
              "memory": {"automaticCapture": true, "captureHealthAndFinance": false, "searchTopK": 5, "similarityThreshold": 0.62, "graphTextSimilarityThreshold": 0.55},
              "research": {"depth": "standard", "maxSources": 5},
              "jarvis": {"model": "fixture-model", "reasoning": "medium"},
              "decisions": {"provider": "jev"},
              "roles": {
                "chat": {"model": "fixture-model", "reasoningEffort": "medium"},
                "vision": {"model": "fixture-vision", "reasoningEffort": "none"},
                "research": {"model": "fixture-research", "reasoningEffort": "medium"},
                "voice": {"model": "fixture-voice", "reasoningEffort": "none"},
                "embedding": {"model": "fixture-embedding", "reasoningEffort": "none"},
                "codex": {"model": "fixture-codex", "reasoningEffort": "medium"},
                "copilot": {"model": "fixture-copilot", "reasoningEffort": "none"}
              },
              "codex": {"model": "fixture-codex", "reasoning": "medium"},
              "copilot": {"model": "fixture-copilot"},
              "global": {
                "maxParallelTasks": 2, "maxCheckAttempts": 2, "screenShareDailyFrameCap": 10,
                "visionDailyBudgetUsd": 1, "conversationSummaryDailyLimit": 10
              },
              "newProjects": {
                "owner": "fixture-owner", "visibility": "private",
                "templatesRepository": "fixture/templates", "defaultAgent": "codex",
                "policy": "deliver_pr", "maxParallelTasks": 2, "defaultBranch": "main"
              }
            },
            "options": {
              "themes": ["light", "dark", "system"],
              "personalityResponseStyles": ["concise", "balanced", "detailed"],
              "homeBriefingFixed": {
                "format": ["Synthetic format rule one.", "Synthetic format rule two."],
                "privacy": ["Synthetic privacy rule one."],
                "checks": ["Synthetic check one."],
                "instruction": ["Synthetic instruction handling one."],
                "notice": []
              },
              "researchDepths": ["quick", "standard", "deep"],
              "jarvisModels": ["fixture-model"],
              "reasoningEfforts": ["none", "low", "medium", "high"],
              "decisionProviders": ["jev", "microsoft"],
              "roles": {
                "chat": {"models": ["fixture-model"], "reasoningEffortsByModel": {"fixture-model": ["none", "medium"]}},
                "vision": {"models": ["fixture-vision"], "reasoningEffortsByModel": {"fixture-vision": ["none"]}},
                "research": {"models": ["fixture-research"], "reasoningEffortsByModel": {"fixture-research": ["medium"]}},
                "voice": {"models": ["fixture-voice"], "reasoningEffortsByModel": {"fixture-voice": ["none"]}},
                "embedding": {"models": ["fixture-embedding"], "reasoningEffortsByModel": {"fixture-embedding": ["none"]}},
                "codex": {"models": ["fixture-codex"], "reasoningEffortsByModel": {"fixture-codex": ["medium"]}},
                "copilot": {"models": ["fixture-copilot"], "reasoningEffortsByModel": {"fixture-copilot": ["none"]}}
              },
              "codexModels": ["fixture-codex"],
              "codexReasoningEfforts": ["medium"],
              "copilotModels": ["fixture-copilot"],
              "projectVisibilities": ["private", "public"],
              "projectAgents": ["codex", "copilot"],
              "projectPolicies": ["deliver_pr", "complete_without_deployment"]
            },
            "credentials": [
              {"name": "codex-login", "status": "renew_soon", "expiresAt": null, "lastRenewedAt": null},
              {"name": "copilot", "status": "ok", "expiresAt": null, "lastRenewedAt": null},
              {"name": "github-app", "status": "ok", "expiresAt": null, "lastRenewedAt": null},
              {"name": "microsoft", "status": "ok", "expiresAt": null, "lastRenewedAt": null},
              {"name": "mail", "status": "ok", "expiresAt": null, "lastRenewedAt": null}
            ]
          }
        }
      }]
    }
    """#

    /// Keep the ordered chat playback intact while allowing an independently opened saved-items page.
    private actor WorkspaceFixtureTransport: HTTPTransport {
        let base: FixtureTransport
        let completedActivity: Bool
        private var workspaceReads = 0

        init(base: FixtureTransport, completedActivity: Bool) {
            self.base = base
            self.completedActivity = completedActivity
        }

        func send(_ request: HTTPRequest) async throws -> HTTPResponse {
            if request.method == .get, request.url.path == "/api/jobs" {
                let jobs: [[String: Any]] = completedActivity ? ["done", "cancelled"].enumerated().map { index, status in
                    ["jobId": String(format: "00000000-0000-0000-0000-%012d", index),
                     "kind": "proactive", "title": "Synthetic finished job", "status": status,
                     "startedAt": "2026-10-30T09:30:00Z", "updatedAt": "2026-10-30T09:34:00Z"]
                } : []
                return HTTPResponse(statusCode: 200, headers: ["content-type": "application/json"],
                                    body: try JSONSerialization.data(withJSONObject: ["jobs": jobs]))
            }
            guard request.method == .get, request.url.path == "/api/workspaces" else {
                return try await base.send(request)
            }
            #if targetEnvironment(simulator)
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--ui-test-workspaces-loading") {
                workspaceReads += 1
                let read = workspaceReads
                try await Task.sleep(for: .seconds(3))
                if read > 1, arguments.contains("--ui-test-workspaces-refresh-fails") {
                    return HTTPResponse(statusCode: 400, headers: [:], body: Data())
                }
            }
            if arguments.contains("--ui-test-workspaces-empty") {
                return HTTPResponse(statusCode: 200, headers: ["content-type": "application/json"], body: Data(#"{"items":[]}"#.utf8))
            }
            #endif
            return HTTPResponse(statusCode: 200, headers: ["content-type": "application/json"], body: Data(Self.response.utf8))
        }

        func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse { try await base.stream(request) }

        private static let response = #"""
        {"items":[
            {"id":"research:00000000-0000-0000-0000-000000000001","title":"Weekly status — synthetic","kind":"research","createdAt":"2026-11-05T09:00:00Z","promptSummary":"Sample project summary","pinned":true},
            {"id":"html_app:00000000-0000-0000-0000-000000000002","title":"Budget calculator — synthetic","kind":"html_app","createdAt":"2026-11-05T08:00:00Z","promptSummary":"Sample monthly costs","pinned":false},
            {"id":"research:00000000-0000-0000-0000-000000000003","title":"Trip research — synthetic","kind":"research","createdAt":"2026-11-04T09:00:00Z","promptSummary":"Sample itinerary","pinned":false}
          ]}
        """#
    }

    private static let scenario = #"""
    {
      "version": 1,
      "interactions": [
        {
          "method":"GET","path":"/api/conversation/history","query":{"limit":"50"},
          "response":{"statusCode":200,"body":{
            "messages":[
              {"id":"410","sessionId":"12","channel":"chat","language":"en","role":"dan","text":"Can you review the latest release?","model":null,"interrupted":false,"voiceMinutes":null,"at":"2026-10-30T09:32:00Z","toolCalls":[],"attachments":[]},
              {"id":"411","sessionId":"12","channel":"chat","language":"en","role":"jarvis","text":"I checked the candidate and the available checks passed.","model":"fixture","interrupted":false,"voiceMinutes":null,"at":"2026-10-30T09:32:40Z","toolCalls":[{"id":"fixture-tool-1","tool":"list_release","outcome":"ok","taskId":null,"artifactId":null}],"attachments":[]},
              {"id":"412","sessionId":"12","channel":"chat","language":"en","role":"dan","text":"Do I have anything important in my calendar the next 30 days?","model":null,"interrupted":false,"voiceMinutes":null,"at":"2026-10-30T09:34:00Z","toolCalls":[],"attachments":[]},
              {"id":"413","sessionId":"12","channel":"chat","language":"en","role":"jarvis","text":"## Calendar for the next 30 days\n\nYou have **3 important events**:\n\n- **Monday, 2 November · 09:00–09:30** — Product review\n- **Wednesday, 11 November · 14:00–15:00** — Dentist appointment\n- **Friday, 20 November · 10:00–11:00** — Quarterly planning","model":"fixture","interrupted":false,"voiceMinutes":null,"at":"2026-10-30T09:34:20Z","toolCalls":[{"id":"fixture-calendar-tool","tool":"get_calendar_events","outcome":"ok","taskId":null,"artifactId":null}],"attachments":[]}
            ],
            "nextCursor":null
          }}
        },
        {
          "method":"GET","path":"/api/now",
          "response":{"statusCode":200,"body":{
            "running":[{"id":"21","title":"Synthetic release task","project":"fixture","agent":"copilot","activity":"Checking the release","startedAt":"2026-10-30T09:30:00Z"}],
            "items":[
              {"id":"22","category":"attention","title":"Synthetic task needs attention","link":"task:21","at":"2026-10-30T09:30:00Z"},
              {"id":"23","category":"release","title":"Synthetic deployment update","link":"release:23","at":"2026-10-30T09:31:00Z"},
              {"id":"24","category":"credential","title":"Synthetic credential warning","link":null,"at":"2026-10-30T09:32:00Z"},
              {"id":"25","category":"alert","title":"Synthetic alert","link":null,"at":"2026-10-30T09:33:00Z"}
            ],
            "updatedAt":"2026-10-30T09:34:00Z",
            "confirmations":[{"id":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","actionKind":"other","summary":"Synthetic confirmation awaiting a decision.","expiresAt":"2026-10-30T09:39:00Z"}]
          }}
        },
        {
          "method":"GET","path":"/api/conversation/turns/active",
          "response":{"statusCode":200,"body":{"turns":[]}}
        },
        {
          "method":"POST","path":"/api/conversation/sessions/12/turns",
          "stream":{"statusCode":200,"headers":{"Content-Type":"text/event-stream"},"chunks":[
            {"text":"event: user\ndata: {\"id\":\"430\",\"sessionId\":\"12\",\"role\":\"dan\",\"text\":\"The fixture turn\",\"model\":null,\"at\":\"2026-10-30T09:35:00Z\"}\n\n"},
            {"text":"event: delta\ndata: {\"text\":\"This response is \"}\n\n","delayMilliseconds":30},
            {"text":"event: delta\ndata: {\"text\":\"synthetic.\"}\n\n","delayMilliseconds":30},
            {"text":"event: done\ndata: {\"id\":\"431\",\"sessionId\":\"12\",\"role\":\"jarvis\",\"text\":\"This response is synthetic.\",\"model\":\"fixture\",\"at\":\"2026-10-30T09:35:01Z\"}\n\n"}
          ]}
        },
        {
          "method":"GET","path":"/api/conversation/history","query":{"limit":"50"},
          "response":{"statusCode":200,"body":{"messages":[
            {"id":"430","sessionId":"12","channel":"chat","language":"en","role":"dan","text":"The fixture turn","model":null,"interrupted":false,"voiceMinutes":null,"at":"2026-10-30T09:35:00Z","toolCalls":[],"attachments":[]},
            {"id":"431","sessionId":"12","channel":"chat","language":"en","role":"jarvis","text":"This response is synthetic.","model":"fixture","interrupted":false,"voiceMinutes":null,"at":"2026-10-30T09:35:01Z","toolCalls":[],"attachments":[]}
          ],"nextCursor":null}}
        }
      ]
    }
    """#
}

private actor FixtureTokenStore: TokenStore {
    func read() async throws -> String? { "fixture.owner.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
    func delete(matching _: String) async throws -> Bool { true }
}

private struct FixtureTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "fixture.entra.token" }
    func requestSignIn() async {}
}
