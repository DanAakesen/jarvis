import XCTest
@testable import JarvisCore

final class ChatToolKindTests: XCTestCase {
    func testSynapseUsesTheExactMailAndEventReceiptOnceAcrossChannels() throws {
        let saved = try JSONDecoder().decode([ChatHistoryToolCall].self, from: Data("""
        [{"id":"30","activityId":"11111111-1111-4111-8111-111111111111","tool":"mail_search","outcome":"ok"},
         {"id":"31","activityId":"22222222-2222-4222-8222-222222222222","tool":"calendar_create_event",
          "outcome":"ok","itemNames":["Viewing on Thursday"],"startedAt":1200,"endedAt":1500}]
        """.utf8))
        for source in ["chat", "voice"] {
            let live = try JSONDecoder().decode(ChatToolActivity.self, from: Data("""
            {"type":"tool-call-finished","messageId":"21","source":"\(source)","toolName":"mail_search",
             "activityId":"11111111-1111-4111-8111-111111111111","outcome":"ok","itemNames":["Viewing"],"incomplete":true}
            """.utf8))
            let calls = ChatToolPlacement.reconciled(saved, live: [live, live])
            let turn = SynapseTurn(steps: calls.map { SynapseStep(saved: $0) })
            XCTAssertEqual(turn.steps.count, 2)
            XCTAssertEqual(turn.sources, [.mail, .calendar])
            XCTAssertEqual(turn.uses(.mail).details, ["Incomplete results", "Viewing"])
            XCTAssertEqual(turn.uses(.calendar).details, ["Viewing on Thursday"])
            var unrelated = saved[0]
            unrelated.activityId = "33333333-3333-4333-8333-333333333333"
            XCTAssertNil(ChatToolPlacement.reconciled([unrelated], live: [live]).first?.itemNames)
        }
        XCTAssertNil(SynapseSource(tool: "workspace_command"))
        XCTAssertEqual(SynapseSource(tool: "vault_task_create"), .tasks)
    }

    func testSynapseObservesOnlyOpenWindowsVoiceWorkOnTheNewestQuestion() throws {
        let mail = try JSONDecoder().decode(ChatHistoryToolCall.self, from: Data("""
        {"id":"30","activityId":"11111111-1111-4111-8111-111111111111","tool":"mail_search","outcome":"ok","itemNames":["Viewing"]}
        """.utf8))
        let event = try JSONDecoder().decode(ChatToolActivity.self, from: Data("""
        {"type":"tool-call-started","messageId":"22","source":"voice","toolName":"calendar_create_event",
         "activityId":"22222222-2222-4222-8222-222222222222"}
        """.utf8))
        let voice: [ChatToolPlacement.Message] = [
            .init(id: "21", sessionID: "8", channel: .voice, role: .dan, tools: [mail]),
            .init(id: "22", sessionID: "8", channel: .voice, role: .dan, tools: [], sourceTurnID: "21")
        ]
        let active = ChatToolPlacement(messages: voice)
        let remote = active.spokenWork(sessionID: nil, events: [event])
        XCTAssertEqual(remote.uses(.mail).details, ["Viewing"])
        XCTAssertEqual(remote.current?.source, .calendar)
        XCTAssertEqual(active.spokenWork(sessionID: "9", events: [event]).steps, [])
        XCTAssertEqual(active.spokenWork(sessionID: nil, events: []).steps, [])
        let typed = ChatToolPlacement(messages: voice + [
            .init(id: "23", sessionID: "9", channel: .chat, role: .dan, tools: [])
        ])
        XCTAssertEqual(typed.spokenWork(sessionID: nil, events: [event]).steps, [])
        XCTAssertEqual(typed.spokenWork(sessionID: "8", events: [event]), remote)
        for interrupted in [true, false] {
            let ended = ChatToolPlacement(messages: voice + [
                .init(id: "23", sessionID: "8", channel: .voice, role: .jarvis, tools: [],
                      interrupted: interrupted, replyToTurnID: "21")
            ])
            XCTAssertEqual(ended.spokenWork(sessionID: nil, events: [event]).steps, [])
            XCTAssertEqual(ended.spokenWork(sessionID: "8", events: [event]).steps, [])
            XCTAssertEqual(ended.replies["23"] ?? ended.unanswered["21"], [mail])
        }
    }

    func testIconKindComesFromTheToolIdentifier() {
        let expected: [String: ChatToolKind] = [
            "read_html_view": .read, "calendar_list_events": .read, "pr_diff": .read,
            "file_write": .edit, "issue_update": .edit, "calendar_create_event": .edit,
            "pc_act": .command, "open_app": .command,
            "open_url": .web, "pc_browser_act": .web, "web_research": .web,
            "get_settings": .configuration, "proactive_preferences": .configuration,
            "get_deployment_status": .deployment, "manage_model_deployment": .deployment,
            "pr_review": .generic, "cancel_job": .generic
        ]
        for (name, kind) in expected { XCTAssertEqual(ChatToolKind(toolName: name), kind, name) }
    }

    func testRowStatusFollowsRealOutcomesOnly() {
        XCTAssertEqual(ChatToolStatus(outcome: nil), .running)
        XCTAssertEqual(ChatToolStatus(outcome: .ok), .succeeded)
        XCTAssertEqual(ChatToolStatus(outcome: .error), .failed)
        XCTAssertEqual(ChatToolStatus(outcome: .refused), .refused)
        for outcome in [ChatToolOutcome.error, .ok] {
            XCTAssertEqual(ChatToolStatus(outcome: outcome, status: "partial"), .partial)
            XCTAssertEqual(ChatToolStatus(outcome: outcome, outcomeUnknown: true, status: "partial"), .partialUnknown)
            XCTAssertEqual(ChatToolStatus(outcome: outcome, status: "not_completed"), .failed)
        }
    }

    func testHistoryKeepsUncertaintyAcrossGroupsAndOnlyForExplicitErrors() throws {
        let data = Data("""
        [{"id":"1","tool":"mail_send","outcome":"error","outcomeUnknown":true},
         {"id":"2","tool":"mail_send","outcome":"ok"},
         {"id":"3","tool":"vault_write","outcome":"error"}]
        """.utf8)
        let calls = try JSONDecoder().decode([ChatHistoryToolCall].self, from: data)
        let groups = ChatToolActivityGroup.grouping(calls)
        XCTAssertEqual(groups.map(\.status), [.unconfirmed, .failed])
        XCTAssertEqual(groups[0].calls.map(\.status), [.unconfirmed, .succeeded])
    }

    func testLiveUnconfirmedSendHasTheSameStatusAsHistory() throws {
        let data = Data("""
        {"type":"tool-call-finished","source":"chat","activityId":"00000000-0000-4000-8000-000000000101",
         "messageId":"100","toolName":"mail_send","outcome":"error","outcomeUnknown":true}
        """.utf8)
        let event = try JSONDecoder().decode(ChatToolActivity.self, from: data)
        XCTAssertEqual(ChatToolActivityGroup.grouping([event]).first?.status, .unconfirmed)
    }

    func testReplayedBatchCanSupplyPartialCompletionAndUncertaintySeparately() throws {
        func finish(_ details: String) throws -> ChatToolActivity {
            let json = """
            {"type":"tool-call-finished","source":"voice","activityId":"00000000-0000-4000-8000-000000000101",
             "messageId":"100","toolName":"calendar_create_events","outcome":"error",\(details)}
            """
            return try JSONDecoder().decode(ChatToolActivity.self, from: Data(json.utf8))
        }
        let partial = try finish(#""status":"partial""#)
        let unknown = try finish(#""outcomeUnknown":true"#)
        for events in [[partial, unknown], [unknown, partial]] {
            let merged = events[0].merging(events[1])
            XCTAssertTrue(merged.outcomeUnknown)
            XCTAssertEqual(merged.status, "partial")
            XCTAssertEqual(ChatToolActivityGroup.grouping(events).map(\.status), [.partialUnknown])
        }
    }

    func testHeadingKeepsUncertaintyWhenSeparateCallsArePartialAndUnconfirmed() throws {
        let partial = #""outcome":"error","status":"partial""#
        let unconfirmed = #""outcome":"error","outcomeUnknown":true"#
        for (order, rows) in [([partial, unconfirmed], [ChatToolStatus.partial, .unconfirmed]),
                              ([unconfirmed, partial], [.unconfirmed, .partial])] {
            let live = try order.enumerated().map { index, details in
                try JSONDecoder().decode(ChatToolActivity.self, from: Data("""
                {"type":"tool-call-finished","source":"voice","messageId":"100","toolName":"calendar_create_events",
                 "activityId":"00000000-0000-4000-8000-00000000010\(index)",\(details)}
                """.utf8))
            }
            let reloaded = try order.enumerated().map { index, details in
                try JSONDecoder().decode(ChatHistoryToolCall.self, from: Data("""
                {"id":"\(index)","tool":"calendar_create_events","taskId":null,\(details)}
                """.utf8))
            }
            for groups in [ChatToolActivityGroup.grouping(live), ChatToolActivityGroup.grouping(reloaded)] {
                XCTAssertEqual(groups.map(\.status), [.partialUnknown])
                XCTAssertEqual(groups.first?.calls.map(\.status), rows)
            }
        }
    }

    func testReceiptsKeepStrongerEvidenceAcrossDuplicateFinishesAndStoredIDs() throws {
        func finish(_ suffix: Int, unknown: Bool) throws -> ChatToolActivity {
            let data = Data("""
            {"type":"tool-call-finished","source":"chat","activityId":"00000000-0000-4000-8000-00000000010\(suffix)",
             "messageId":"100","toolName":"mail_send","outcome":"error","outcomeUnknown":\(unknown)}
            """.utf8)
            return try JSONDecoder().decode(ChatToolActivity.self, from: data)
        }
        let plain = try finish(1, unknown: false)
        let marked = try finish(1, unknown: true)
        let other = try finish(2, unknown: false)
        let stored = ChatHistoryToolCall(id: "1", tool: "mail_send", outcome: .error, taskId: nil, artifactId: nil)
        for events in [[plain, marked], [marked, plain]] {
            XCTAssertEqual(ChatToolActivityGroup.grouping(events).first?.status, .unconfirmed)
            XCTAssertTrue(events[0].merging(events[1]).outcomeUnknown)
            let saved = ChatToolPlacement.reconciled([stored], live: events)
            XCTAssertEqual(saved.count, 1)
            XCTAssertEqual(saved.first?.outcomeUnknown, true)
            XCTAssertEqual(ChatToolPlacement.reconciled([stored], previous: saved), saved)
            XCTAssertEqual(ChatToolPlacement.reconciled([stored] + saved + [stored]), saved)
        }
        let data = Data("""
        [{"id":"2","tool":"mail_send","outcome":"error","outcomeUnknown":true},
         {"id":"3","tool":"calendar_create_events","outcome":"ok","status":"partial","outcomeUnknown":true},
         {"id":"4","tool":"calendar_create_event","outcome":"ok","outcomeUnknown":true}]
        """.utf8)
        let calls = try JSONDecoder().decode([ChatHistoryToolCall].self, from: data)
        let mixed = ChatToolPlacement.reconciled([stored] + calls, live: [marked, other])
        let groups = ChatToolActivityGroup.grouping(mixed)
        XCTAssertEqual(groups.map(\.status), [.unconfirmed, .partialUnknown, .unconfirmed])
        XCTAssertEqual(groups[0].calls.map(\.status), [.failed, .unconfirmed])
    }

    func testUnlinkedSpeechCannotBorrowAnEarlierSendAndLateAnswersFindTheirRequest() {
        let send = ChatHistoryToolCall(id: "7", tool: "mail_send", outcome: .ok, taskId: nil, artifactId: nil)
        let a = ChatToolPlacement.Message(id: "1", sessionID: "7", channel: .voice, role: .dan, tools: [send])
        let b = ChatToolPlacement.Message(id: "2", sessionID: "7", channel: .voice, role: .dan, tools: [])
        let unlinked = ChatToolPlacement.Message(id: "3", sessionID: "7", channel: .voice, role: .jarvis, tools: [])
        XCTAssertEqual(ChatToolPlacement(messages: [a, b, unlinked]).unanswered, ["1": [send]])
        let linked = ChatToolPlacement(messages: [
            a, b, unlinked,
            .init(id: "4", sessionID: "7", channel: .voice, role: .jarvis, tools: [], replyToTurnID: "1"),
            .init(id: "5", sessionID: "7", channel: .voice, role: .jarvis, tools: [], replyToTurnID: "2")
        ])
        XCTAssertEqual(linked.replies, ["4": [send]])
        XCTAssertTrue(linked.unanswered.isEmpty)
    }

    func testACutOffSpokenReplyLeavesTheRequestsFinishedToolsOnTheRequestAndShowsNoRunningWork() {
        let send = ChatHistoryToolCall(id: "1", tool: "mail_send", outcome: .ok, taskId: nil, artifactId: nil)
        let placement = ChatToolPlacement(messages: [
            .init(id: "1", sessionID: "7", channel: .voice, role: .dan, tools: [send]),
            .init(id: "2", sessionID: "7", channel: .voice, role: .jarvis, tools: [], interrupted: true, replyToTurnID: "1"),
        ])
        XCTAssertEqual(placement.unanswered, ["1": [send]], "what ran stays visible under Dan's words")
        XCTAssertTrue(placement.replies.isEmpty, "the cut-off note is not credited with it")
        XCTAssertNil(placement.spokenWork(sessionID: nil, events: []).current)
        XCTAssertTrue(placement.spokenWork(sessionID: nil, events: []).steps.isEmpty)
    }

    func testStoppedSendStaysOnItsRequestWhenAnotherDeviceAnswersAndSteers() {
        let send = ChatHistoryToolCall(id: "1", tool: "mail_send", outcome: .ok, taskId: nil, artifactId: nil)
        let lookup = ChatHistoryToolCall(id: "2", tool: "calendar_list_events", outcome: .ok, taskId: nil, artifactId: nil)
        let placement = ChatToolPlacement(messages: [
            .init(id: "100", sessionID: "7", channel: .chat, role: .dan, tools: [send]),
            .init(id: "101", sessionID: "7", channel: .chat, role: .dan, tools: []),
            .init(id: "102", sessionID: "7", channel: .chat, role: .jarvis, tools: [], replyToTurnID: "101"),
            .init(id: "proactive", sessionID: "7", channel: .chat, role: .jarvis, tools: []),
            .init(id: "103", sessionID: "7", channel: .chat, role: .dan, tools: [lookup], sourceTurnID: "103"),
            .init(id: "104", sessionID: "7", channel: .chat, role: .jarvis, tools: [], interrupted: true),
            .init(id: "105", sessionID: "7", channel: .chat, role: .dan, tools: [], sourceTurnID: "103"),
            .init(id: "106", sessionID: "7", channel: .chat, role: .jarvis, tools: [], replyToTurnID: "103")
        ])
        XCTAssertEqual(placement.unanswered, ["100": [send]])
        XCTAssertEqual(placement.replies, ["106": [lookup]])
    }

    func testReloadedHistoryKeepsTheVoiceCalendarOutcomeOnItsSavedAnswer() throws {
        // GET /conversation/history after hang-up: labelled speech has no owner, the saved answer names its request.
        let data = Data("""
        {"nextCursor":null,"messages":[
         {"id":"1","sessionId":"7","channel":"voice","language":"en","role":"dan","text":"Book both","model":null,
          "interrupted":false,"voiceMinutes":null,"at":"2026-12-26T10:00:00Z","attachments":[],
          "toolCalls":[{"id":"9","tool":"calendar_create_events","outcome":"error","taskId":null,
                        "status":"partial","outcomeUnknown":true}]},
         {"id":"2","sessionId":"7","channel":"voice","language":"en","role":"jarvis","model":null,
          "text":"Voice transcript (unverified) · Both are booked","provenance":"live_transcript",
          "interrupted":false,"voiceMinutes":null,"at":"2026-12-26T10:00:01Z","attachments":[],"toolCalls":[]},
         {"id":"3","sessionId":"7","channel":"voice","language":"en","role":"jarvis","text":"One is booked.",
          "model":"pi","replyToTurnId":"1","interrupted":false,"voiceMinutes":null,"at":"2026-12-26T10:00:02Z",
          "attachments":[],"toolCalls":[]}]}
        """.utf8)
        let page = try JSONDecoder().decode(ChatHistoryPage.self, from: data)
        let placement = ChatToolPlacement(messages: page.messages.map {
            .init(id: $0.id, sessionID: $0.sessionId, channel: $0.channel, role: $0.role, tools: $0.toolCalls,
                  interrupted: $0.interrupted, sourceTurnID: $0.sourceTurnId, replyToTurnID: $0.replyToTurnId)
        })
        XCTAssertEqual(Array(placement.replies.keys), ["3"])
        XCTAssertTrue(placement.unanswered.isEmpty)
        XCTAssertEqual(ChatToolActivityGroup.grouping(placement.replies["3"] ?? []).map(\.status), [.partialUnknown])
    }

    func testLiveSpeechIsSecondaryOnlyBesideAWrittenReplyToItsOwnExchange() {
        func row(_ id: String, _ role: ConversationRole = .jarvis, speech: Bool = false, reply: String? = nil,
                 call: String = "7") -> ChatToolPlacement.Message {
            .init(id: id, sessionID: call, channel: .voice, role: role, tools: [], replyToTurnID: reply, isLiveSpeech: speech)
        }
        func aside(_ rows: [ChatToolPlacement.Message]) -> Set<String> { ChatToolPlacement(messages: rows).saidAloud }

        // Order is by message number, so 10 follows 9.
        XCTAssertEqual(aside([row("10", speech: true), row("9", .dan), row("11", reply: "9"), row("12", speech: true)]),
                       ["10", "12"])
        XCTAssertEqual(aside([row("1", speech: true), row("2", .dan), row("3", speech: true)]), [],
                       "nothing before it, or no written reply: it is the reply")

        let late = [row("1", .dan), row("2", .dan), row("3", speech: true), row("4", reply: "1"), row("5", speech: true)]
        XCTAssertEqual(aside(late), [], "a late reply to the older question takes no speech after a newer one")
        XCTAssertEqual(aside(late + [row("6", reply: "2")]), ["3"])

        XCTAssertEqual(aside([row("1", .dan), row("2", reply: "1"), row("3"), row("4", speech: true)]), [],
                       "speech after a notice is not tied to the question before it")
        XCTAssertEqual(aside([row("1", .dan), row("2", reply: "1", call: "8"), row("3", speech: true)]), [],
                       "another call's reply is not this one's")
        XCTAssertEqual(aside([row("3", reply: "1"), row("4", speech: true)]), ["4"], "the question is on an older page")
    }

    func testOnlyATrueLiveSpeechMarkIsReadAndABadOneKeepsTheRow() throws {
        let rows = try ["", #","liveSpeech":true"#, #","liveSpeech":"yes""#, #","liveSpeech":null"#].map { mark in
            let json = #"{"id":"1","sessionId":"7","channel":"voice","language":"en","role":"jarvis","text":"Hi","# +
                #""interrupted":false,"at":"2026-12-26T10:00:00Z","toolCalls":[],"attachments":[]\#(mark)}"#
            return try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(json.utf8))
        }
        XCTAssertEqual(rows.map(\.liveSpeech), [false, true, false, false])
        let kept = try JSONDecoder().decode(ChatHistoryMessage.self, from: JSONEncoder().encode(rows[1]))
        XCTAssertTrue(kept.liveSpeech, "the saved copy keeps it")
    }

    func testGroupStatusKeepsRunningAndFailureVisibleAmongCompletedChildren() {
        func group(_ outcomes: [ChatToolOutcome?]) -> ChatToolActivityGroup {
            ChatToolActivityGroup.grouping(outcomes.enumerated().map {
                ChatHistoryToolCall(id: "call-\($0.offset)", tool: "file_write", outcome: $0.element ?? .ok,
                                    taskId: nil, artifactId: nil)
            }).first!
        }
        XCTAssertEqual(group([.ok, .ok]).status, .succeeded)
        XCTAssertEqual(group([.ok, .error]).status, .failed)
        XCTAssertEqual(group([.ok, .refused]).status, .refused)
        XCTAssertEqual(group([.error, .refused]).status, .failed)
    }

    func testStartedEventWithoutOutcomeKeepsTheGroupRunning() throws {
        func event(_ id: String, outcome: String?) throws -> ChatToolActivity {
            let finished = outcome.map { ",\"outcome\":\"\($0)\"" } ?? ""
            let json = """
            {"type":"\(outcome == nil ? "tool-call-started" : "tool-call-finished")","source":"chat",
            "activityId":"\(id)","messageId":"1","toolName":"file_write"\(finished)}
            """
            return try JSONDecoder().decode(ChatToolActivity.self, from: Data(json.utf8))
        }
        let done = try event("00000000-0000-4000-8000-000000000001", outcome: "ok")
        let running = try event("00000000-0000-4000-8000-000000000002", outcome: nil)
        let group = try XCTUnwrap(ChatToolActivityGroup.grouping([done, running]).first)
        XCTAssertEqual(group.status, .running)
        XCTAssertEqual(group.calls.map(\.status), [.succeeded, .running])
    }

    func testSuccessfulVoiceMemoryWriteIsSafeToUseForCacheInvalidation() throws {
        let json = """
        {"type":"tool-call-finished","source":"voice",
         "activityId":"00000000-0000-4000-8000-000000000101","messageId":"42",
         "toolName":"memory_remember","outcome":"ok"}
        """
        let activity = try JSONDecoder().decode(ChatToolActivity.self, from: Data(json.utf8))
        XCTAssertEqual(activity.source, "voice")
        XCTAssertTrue(activity.changesPersonalMemory)
    }
}
