import Foundation
import XCTest
@testable import JarvisCore

final class ChatNativeResultTests: XCTestCase {
    private let blockA = "11111111-1111-4111-8111-111111111111"
    private let blockB = "22222222-2222-4222-8222-222222222222"
    private let blockC = "33333333-3333-4333-8333-333333333333"
    private let hex64A = String(repeating: "a", count: 64)
    private let hex64B = String(repeating: "b", count: 64)

    private func chartBlockJSON(id: String) -> String {
        """
        {
          "version": 1,
          "id": "\(id)",
          "type": "chart",
          "title": "Training",
          "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
          "summary": "Training sessions.",
          "data": {
            "xLabel": "Day",
            "panels": [
              {
                "title": "Minutes",
                "unit": "min",
                "kind": "bar",
                "series": [
                  { "name": "Gym", "points": [{ "x": "Mon", "y": 45 }] }
                ]
              }
            ]
          }
        }
        """
    }

    private func listViewBlockJSON(id: String, type: String = "view", title: String = "Summary") -> String {
        """
        {
          "version": 1,
          "id": "\(id)",
          "type": "\(type)",
          "title": "\(title)",
          "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
          "summary": "\(title)",
          "data": {
            "view": {
              "version": 1,
              "title": "\(title)",
              "renderer": "list",
              "source": { "id": "now", "status": "complete" },
              "data": { "items": [{ "title": "Entry" }] }
            }
          }
        }
        """
    }

    func testChatMessageDecodesValidNativeResultsForMatchingBlocks() throws {
        let json = """
        {
          "id": "m1",
          "sessionId": "s1",
          "role": "jarvis",
          "text": "Here are your confirmed results.",
          "at": "2026-04-14T10:00:00Z",
          "blocks": [
            \(chartBlockJSON(id: blockA)),
            \(listViewBlockJSON(id: blockB, type: "voice-window", title: "Cost"))
          ],
          "nativeResults": [
            {
              "version": 1,
              "blockId": "\(blockA)",
              "kind": "training",
              "startDate": "2026-04-01",
              "endDate": "2026-04-14"
            },
            {
              "version": 1,
              "blockId": "\(blockB)",
              "kind": "cost",
              "source": "azure",
              "period": "current_month"
            }
          ]
        }
        """

        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        let expectedTraining = try XCTUnwrap(
            ChatNativeResult.TrainingLink(startDate: "2026-04-01", endDate: "2026-04-14")
        )
        let expectedCost = try XCTUnwrap(
            ChatNativeResult.CostLink(source: .azure, period: .currentMonth)
        )
        XCTAssertEqual(message.blocks.count, 2)
        XCTAssertEqual(message.nativeResults.count, 2)
        XCTAssertEqual(
            message.nativeResults[0],
            ChatNativeResult(blockId: blockA, payload: .training(expectedTraining))
        )
        XCTAssertEqual(
            message.nativeResults[1],
            ChatNativeResult(blockId: blockB, payload: .cost(expectedCost))
        )
    }

    func testNativeResultsIgnoredOnUserMessages() throws {
        let json = """
        {
          "id": "u1",
          "sessionId": "s1",
          "role": "dan",
          "text": "Check my task",
          "at": "2026-04-14T10:00:00Z",
          "blocks": [
            \(listViewBlockJSON(id: blockA, type: "view", title: "Task"))
          ],
          "nativeResults": [
            {
              "version": 1,
              "blockId": "\(blockA)",
              "kind": "task",
              "taskId": "\(hex64A)",
              "taskVersion": "\(hex64B)",
              "done": false
            }
          ]
        }
        """

        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        XCTAssertTrue(message.nativeResults.isEmpty)
    }

    func testInvalidMalformedDuplicateAndOverLimitNativeResultsAreDroppedWithoutBreakingBlock() throws {
        let blocksJSON = (1...10).map { index -> String in
            let id = String(format: "%08d-1111-4111-8111-111111111111", index)
            return listViewBlockJSON(id: id, type: "view", title: "Block \(index)")
        }.joined(separator: ",")

        let firstId = "00000001-1111-4111-8111-111111111111"
        let validLinks = (1...9).map { index -> String in
            let id = String(format: "%08d-1111-4111-8111-111111111111", index)
            return """
            { "version": 1, "blockId": "\(id)", "kind": "cost", "source": "usage", "period": "30d" }
            """
        }

        let json = """
        {
          "id": "h1",
          "sessionId": "s1",
          "channel": "chat",
          "language": "en",
          "role": "jarvis",
          "text": "Mixed",
          "at": "2026-04-14T10:00:00Z",
          "toolCalls": [],
          "attachments": [],
          "blocks": [\(blocksJSON)],
          "nativeResults": [
            { "version": 2, "blockId": "\(firstId)", "kind": "cost", "source": "usage", "period": "30d" },
            { "version": 1, "blockId": "not-a-uuid", "kind": "cost", "source": "usage", "period": "30d" },
            { "version": 1, "blockId": "\(blockC)", "kind": "cost", "source": "usage", "period": "30d" },
            { "version": 1, "blockId": "\(firstId)", "kind": "task", "taskId": "\(hex64A.uppercased())", "taskVersion": "\(hex64B)", "done": false },
            { "version": 1, "blockId": "\(firstId)", "kind": "cost", "source": "azure", "period": "all" },
            { "version": 1, "blockId": "\(firstId)", "kind": "training", "startDate": "2026-04-20", "endDate": "2026-04-10" },
            { "version": 1, "blockId": "\(firstId)", "kind": "calendar", "events": [] },
            { "version": 1, "blockId": "\(firstId)", "kind": "unknown" },
            \(validLinks[0]),
            { "version": 1, "blockId": "\(firstId)", "kind": "cost", "source": "usage", "period": "7d" },
            \(validLinks.dropFirst().joined(separator: ","))
          ]
        }
        """

        let history = try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(json.utf8))
        let expectedFirst = try XCTUnwrap(ChatNativeResult.CostLink(source: .usage, period: .thirtyDays))
        XCTAssertEqual(history.blocks.count, 10)
        XCTAssertEqual(history.nativeResults.count, ChatNativeResult.maximumCount)
        // First valid entry wins for duplicate blockId (30d, not 7d).
        XCTAssertEqual(
            history.nativeResults.first,
            ChatNativeResult(blockId: firstId, payload: .cost(expectedFirst))
        )
    }

    func testTaskLinkRequiresExactIdVersionAndDoneState() throws {
        let link = try XCTUnwrap(
            ChatNativeResult.TaskLink(taskId: hex64A, taskVersion: hex64B, done: false)
        )
        XCTAssertEqual(link.freshQueryState, .open)

        let matching = VaultTask(
            id: hex64A, text: "Pay invoice", done: false, dueDate: nil, dueTime: nil, dueAt: nil,
            priority: .normal, path: "Tasks/inbox.md", line: 1, heading: nil, version: hex64B
        )
        let wrongVersion = VaultTask(
            id: hex64A, text: "Pay invoice", done: false, dueDate: nil, dueTime: nil, dueAt: nil,
            priority: .normal, path: "Tasks/inbox.md", line: 1, heading: nil, version: hex64A
        )
        let wrongState = VaultTask(
            id: hex64A, text: "Pay invoice", done: true, dueDate: nil, dueTime: nil, dueAt: nil,
            priority: .normal, path: "Tasks/inbox.md", line: 1, heading: nil, version: hex64B
        )

        XCTAssertEqual(link.verifiedMatch(in: [wrongVersion, wrongState, matching]), matching)
        XCTAssertNil(link.verifiedMatch(in: [wrongVersion, wrongState]))
    }

    func testCalendarEventLinkMatchesExactIdsAndRespectsReadOnly() throws {
        let start = Date(timeIntervalSince1970: 1_775_811_600)
        let end = Date(timeIntervalSince1970: 1_775_815_200)
        let eventLink = try XCTUnwrap(
            ChatNativeResult.CalendarEventLink(eventId: "evt-123", calendarId: "cal-work", readOnly: true)
        )
        let exact = JarvisTodayCalendarEntry(
            id: "evt-123", title: "Review", start: start, end: end,
            calendarId: "cal-work", readOnly: false
        )
        let wrongCalendar = JarvisTodayCalendarEntry(
            id: "evt-123", title: "Review", start: start, end: end,
            calendarId: "cal-other", readOnly: false
        )
        let missingCalendar = JarvisTodayCalendarEntry(
            id: "evt-123", title: "Review", start: start, end: end,
            calendarId: nil, readOnly: false
        )
        let writableCalendar = JarvisCalendarInfo(
            id: "cal-work", name: "Personal", colour: nil, accessRole: .owner, primary: false, selected: true
        )

        XCTAssertTrue(eventLink.matches(exact))
        XCTAssertFalse(eventLink.matches(wrongCalendar))
        XCTAssertTrue(eventLink.matches(missingCalendar))
        XCTAssertTrue(eventLink.effectiveReadOnly(entry: exact, calendar: writableCalendar))

        let writableLink = try XCTUnwrap(
            ChatNativeResult.CalendarEventLink(eventId: "evt-123", calendarId: "cal-work", readOnly: false)
        )
        let readOnlyCalendar = JarvisCalendarInfo(
            id: "cal-work", name: "Holidays", colour: nil, accessRole: .reader, primary: false, selected: true
        )
        XCTAssertTrue(writableLink.effectiveReadOnly(entry: exact, calendar: readOnlyCalendar))
        XCTAssertFalse(writableLink.effectiveReadOnly(entry: exact, calendar: writableCalendar))
    }

    func testNonRichBlocksCannotReceiveNativeResults() throws {
        let json = """
        {
          "id": "m2",
          "sessionId": "s1",
          "role": "jarvis",
          "text": "Weather only",
          "at": "2026-04-14T10:00:00Z",
          "blocks": [
            {
              "version": 1,
              "id": "\(blockA)",
              "type": "forecast",
              "title": "Copenhagen",
              "source": { "label": "Open-Meteo", "issuedAt": "2026-04-14T10:00:00Z" },
              "summary": "Cloudy",
              "data": {
                "place": "Copenhagen",
                "date": "2026-04-14",
                "conditions": "Cloudy",
                "symbol": "cloudy"
              }
            }
          ],
          "nativeResults": [
            { "version": 1, "blockId": "\(blockA)", "kind": "cost", "source": "usage", "period": "7d" }
          ]
        }
        """
        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        XCTAssertTrue(message.nativeResults.isEmpty)
    }
}
