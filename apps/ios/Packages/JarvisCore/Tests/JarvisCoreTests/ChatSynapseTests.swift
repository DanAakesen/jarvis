import XCTest
@testable import JarvisCore

final class ChatSynapseTests: XCTestCase {
    func testTopSourcesUseExactToolNamesAndOnlyKnownDirections() throws {
        let read: [SynapseSource: [String]] = [
            .drive: ["drive_search", "drive_read"],
            .factory: ["list_projects", "list_tasks", "get_task", "get_work_status"]
        ]
        let write: [SynapseSource: [String]] = [
            .drive: ["drive_save_attachment"],
            .factory: ["create_project", "update_project", "archive_project", "confirm_project_archive", "create_task",
                       "set_task_model", "pause_task", "resume_task", "cancel_task", "steer_task", "retry_task"]
        ]
        for (writing, tools) in [(false, read), (true, write)] {
            for (source, names) in tools {
                for name in names {
                    let step = SynapseStep(live: try event(name), started: nil, finished: nil)
                    XCTAssertEqual(step.source, source, name)
                    XCTAssertEqual(step.writing, writing, name)
                    XCTAssertFalse(step.action.contains("_"), name)
                }
            }
        }
        for tool in ["repo_read", "github_write", "create_issue", "pr_diff", "manage_repository"] {
            XCTAssertEqual(SynapseSource(tool: tool), .github)
        }
        for tool in ["owner_reminders", "vault_task_create", "vault_task_complete"] {
            XCTAssertEqual(SynapseSource(tool: tool), .tasks)
        }
        for tool in ["drive_delete", "grocery_add", "list_jobs", "get_job", "project_search", "task", "workspace_command"] {
            XCTAssertNil(SynapseSource(tool: tool))
        }
    }

    func testGroceryThenFactoryAndDriveReopensOnItsOwnAnswerInEitherChannel() throws {
        for channel in [ConversationChannel.chat, .voice] {
            let tools = ["grocery_list", "get_task", "drive_search", "drive_read"]
            var calls: [ChatHistoryToolCall] = []
            var events: [ChatToolActivity] = []
            for (index, tool) in tools.enumerated() {
                let start = try event(tool, id: index, channel: channel)
                let finish = try event(tool, id: index, channel: channel, finished: true)
                let live = SynapseTurn(steps: (events + [start]).map { SynapseStep(live: $0, started: nil, finished: nil) })
                XCTAssertEqual(live.current?.source, SynapseSource(tool: tool))
                if index == 0 {
                    XCTAssertNil(live.current?.writing)
                    XCTAssertEqual(live.current?.action, "Using Groceries")
                }
                events.append(start.merging(finish))
                let saved = try JSONDecoder().decode(ChatHistoryToolCall.self, from: Data("""
                {"id":"\(100 + index)","activityId":"\(start.id)","tool":"\(tool)","outcome":"ok"}
                """.utf8))
                calls.append(saved)
            }
            let receipts = ChatToolPlacement.reconciled(calls, live: events + events)
            let placement = ChatToolPlacement(messages: [
                .init(id: "21", sessionID: "8", channel: channel, role: .dan, tools: receipts),
                .init(id: "22", sessionID: "8", channel: channel, role: .jarvis, tools: [], replyToTurnID: "21"),
                .init(id: "23", sessionID: "8", channel: channel, role: .dan, tools: [])
            ])
            let reopened = SynapseTurn(steps: try XCTUnwrap(placement.replies["22"]).map { SynapseStep(saved: $0) })
            XCTAssertEqual(reopened.sources, [.groceries, .factory, .drive])
            XCTAssertEqual(reopened.steps.map(\.id), events.map(\.id))
            XCTAssertEqual(reopened.uses(.groceries).details, [])
            XCTAssertNil(reopened.current)
            XCTAssertNil(placement.replies["23"])
        }
    }

    func testGroceryUncertaintySurvivesHistory() throws {
        let calls = try JSONDecoder().decode([ChatHistoryToolCall].self, from: Data("""
        [{"id":"1","tool":"grocery_list","outcome":"ok","outcomeUnknown":true},
         {"id":"2","tool":"grocery_list","outcome":"ok","status":"partial"},
         {"id":"3","tool":"grocery_list","outcome":"refused"},
         {"id":"4","tool":"grocery_list","outcome":"ok","status":"not_completed"}]
        """.utf8))
        let turn = SynapseTurn(steps: calls.map { SynapseStep(saved: $0) })
        XCTAssertEqual(turn.sources, [.groceries])
        XCTAssertEqual(turn.details, ["Outcome unconfirmed", "Partially completed", "Refused", "Failed"])
    }

    func testPositionsAndWiresClearTheRunLineOrbStatusAndCallControls() {
        XCTAssertEqual(SynapseSource.top, [.drive, .groceries, .factory])
        XCTAssertEqual(SynapseSource.left, [.calendar, .mail, .notes, .tasks])
        XCTAssertEqual(SynapseSource.right, [.memory, .health, .github, .web])
        XCTAssertEqual(SynapseSource.allCases, SynapseSource.top + SynapseSource.left + SynapseSource.right)
        for width: CGFloat in [320, 360, 375, 393, 430] {
            for layout in [SynapseLayout(width: width), SynapseLayout(width: width, compact: true),
                           SynapseLayout(width: width, call: true), SynapseLayout(width: width, call: true, tall: true)] {
                let orb = layout.orb
                let nodes = SynapseSource.allCases.map { layout.node($0) }
                let call = layout.height >= SynapseLayout.callHeight
                let label = SynapseLayout.stateWidth(at: width)
                let status = CGRect(x: (width - label) / 2, y: orb.maxY, width: label, height: layout.labelHeight)
                XCTAssertEqual(layout.node(.groceries).midX, orb.midX, accuracy: 0.001)
                XCTAssertLessThan(layout.node(.drive).midX, orb.midX)
                XCTAssertGreaterThan(layout.node(.factory).midX, orb.midX)
                for (index, rect) in nodes.enumerated() {
                    XCTAssertGreaterThanOrEqual(rect.minX, 0)
                    XCTAssertLessThanOrEqual(rect.maxX, width)
                    XCTAssertGreaterThanOrEqual(rect.minY, SynapseLayout.runHeight)
                    XCTAssertLessThanOrEqual(rect.maxY, call ? layout.action(0).minY : layout.height)
                    if !call { XCTAssertFalse(rect.intersects(status)) }
                    let dx = max(0, abs(rect.midX - orb.midX) - rect.width / 2)
                    let dy = max(0, abs(rect.midY - orb.midY) - rect.height / 2)
                    XCTAssertGreaterThanOrEqual(hypot(dx, dy), orb.width / 2)
                    for other in nodes.prefix(index) { XCTAssertFalse(rect.insetBy(dx: 0.1, dy: 0.1).intersects(other)) }
                }
                for source in SynapseSource.top {
                    let wire = layout.topWire(source)
                    XCTAssertGreaterThan(wire.start.y, layout.node(source).maxY)
                    XCTAssertLessThan(wire.start.y, wire.end.y)
                    XCTAssertLessThan(wire.end.y, orb.midY)
                    XCTAssertEqual(hypot(wire.end.x - orb.midX, wire.end.y - orb.midY), orb.width * 0.45, accuracy: 0.001)
                    for i in 0...40 {
                        let t = CGFloat(i) / 40
                        let x = wire.bend.x + (wire.start.x - wire.bend.x) * pow(1 - t, 3)
                        let y = wire.bend.y + (wire.end.y - wire.bend.y) * pow(t, 3)
                        XCTAssertFalse(nodes.contains { $0.contains(CGPoint(x: x, y: y)) })
                    }
                }
                if call {
                    XCTAssertGreaterThan(layout.action(1).minY, orb.maxY)
                    XCTAssertEqual(layout.action(2).maxY, layout.height)
                }
            }
        }
    }

    func testElevenSavedSourcesKeepTheirOrderAndScrollBelowClose() {
        let tools = ["mail_search", "get_task", "health_query", "drive_read", "vault_read", "grocery_list",
                     "calendar_list_events", "github_read", "memory_search", "search_web", "vault_task_edit"]
        let calls = tools.enumerated().map { index, tool in
            ChatHistoryToolCall(id: String(index), tool: tool, outcome: .ok, taskId: nil, artifactId: nil)
        }
        let turn = SynapseTurn(steps: calls.map { SynapseStep(saved: $0) })
        XCTAssertEqual(turn.sources, tools.compactMap(SynapseSource.init(tool:)))
        XCTAssertEqual(turn.sources.count, 11)
        for width: CGFloat in [320, 393] {
            for count in 1...turn.sources.count {
                let sources = Array(turn.sources.prefix(count))
                let layout = SynapseLayout(width: width, cards: sources, lineHeight: 18, lines: 3)
                for source in SynapseSource.allCases {
                    let rect = layout.node(source)
                    if sources.contains(source) {
                        XCTAssertGreaterThan(rect.minY, layout.orb.maxY + layout.labelHeight)
                        XCTAssertLessThanOrEqual(rect.maxY, layout.height)
                    }
                }
                XCTAssertEqual(layout.needsScrolling, count > (width < 360 ? 4 : 6))
            }
        }
    }

    private func event(_ tool: String, id: Int = 0, channel: ConversationChannel = .chat,
                       finished: Bool = false) throws -> ChatToolActivity {
        let type = finished ? "tool-call-finished" : "tool-call-started"
        let outcome = finished ? #","outcome":"ok""# : ""
        // A queued add and a read share one public tool name. Ignore even unexpected private fields.
        let extra = tool == "grocery_list" ? #","arguments":{"operation":"add","titles":["Milk"]},"result":{"queued":true}"# : ""
        return try JSONDecoder().decode(ChatToolActivity.self, from: Data("""
        {"type":"\(type)","messageId":"21","source":"\(channel.rawValue)","toolName":"\(tool)",
         "activityId":"11111111-1111-4111-8111-11111111111\(id)"\(outcome)\(extra)}
        """.utf8))
    }
}
