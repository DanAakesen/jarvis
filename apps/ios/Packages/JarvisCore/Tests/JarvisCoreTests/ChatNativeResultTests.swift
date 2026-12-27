import Foundation
import XCTest
@testable import JarvisCore

final class ChatNativeResultTests: XCTestCase {
    func testCalendarReadsKeepLinkOrderAndFailuresWhileBoundingRequests() async throws {
        actor Requests {
            var active = 0
            var peak = 0
            var calls = 0
            func fetch(_ item: ChatNativeResult.CalendarEventLink) async throws -> JarvisTodayCalendarEntry {
                calls += 1
                active += 1
                peak = max(active, peak)
                defer { active -= 1 }
                try await Task.sleep(for: .milliseconds(item.eventId == "0" ? 30 : 10))
                if item.eventId == "2" { throw JarvisCalendarSourceError.notFound }
                return .init(id: item.eventId, title: "Test", start: Date(), end: Date(), calendarId: item.calendarId)
            }
        }
        let links = (0..<8).compactMap {
            ChatNativeResult.CalendarEventLink(eventId: String($0), calendarId: "test", readOnly: true)
        }
        let link = try XCTUnwrap(ChatNativeResult.CalendarLink(events: links))
        let requests = Requests()
        let results = try await link.readEvents { try await requests.fetch($0) }
        let peak = await requests.peak
        let calls = await requests.calls
        XCTAssertEqual(calls, 8)
        XCTAssertLessThanOrEqual(peak, 3)
        XCTAssertGreaterThan(peak, 1)
        XCTAssertEqual(results.map { try? $0.get().id }, ["0", "1", nil, "3", "4", "5", "6", "7"])
        XCTAssertThrowsError(try results[2].get()) {
            guard case JarvisCalendarSourceError.notFound = $0 else { return XCTFail("Missing event became another error") }
        }
    }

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

    func testUnmatchedAndMalformedEntriesDoNotConsumeFollowingValidLink() throws {
        let json = """
        {
          "id": "m-seq",
          "sessionId": "s1",
          "role": "jarvis",
          "text": "Sequence check",
          "at": "2026-04-14T10:00:00Z",
          "blocks": [
            \(listViewBlockJSON(id: blockA, type: "view", title: "Usage")),
            \(listViewBlockJSON(id: blockB, type: "voice-window", title: "Training"))
          ],
          "nativeResults": [
            { "version": 1, "blockId": "\(blockC)", "kind": "cost", "source": "usage", "period": "30d" },
            { "version": 1, "blockId": "\(blockA)", "kind": "cost", "source": "usage", "period": "today" },
            null,
            42,
            { "version": 2, "blockId": "not-a-uuid", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(blockB)", "kind": "training", "startDate": "2026-04-01", "endDate": "2026-04-14" }
          ]
        }
        """

        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        let expectedCost = try XCTUnwrap(ChatNativeResult.CostLink(source: .usage, period: .today))
        let expectedTraining = try XCTUnwrap(
            ChatNativeResult.TrainingLink(startDate: "2026-04-01", endDate: "2026-04-14")
        )
        let expectedA = try XCTUnwrap(ChatNativeResult(blockId: blockA, payload: .cost(expectedCost)))
        let expectedB = try XCTUnwrap(ChatNativeResult(blockId: blockB, payload: .training(expectedTraining)))
        XCTAssertEqual(message.blocks.count, 2)
        XCTAssertEqual(message.nativeResults, [expectedA, expectedB])
    }

    func testCompetingEntriesForSameBlockAreAllRejectedWhileUnrelatedValidLinksRemain() throws {
        let blockD = "44444444-4444-4444-8444-444444444444"
        let json = """
        {
          "id": "h-dup",
          "sessionId": "s1",
          "channel": "chat",
          "language": "en",
          "role": "jarvis",
          "text": "Competing links",
          "interrupted": false,
          "at": "2026-04-14T10:00:00Z",
          "toolCalls": [],
          "attachments": [],
          "blocks": [
            \(listViewBlockJSON(id: blockA, type: "view", title: "A")),
            \(listViewBlockJSON(id: blockB, type: "view", title: "B")),
            \(listViewBlockJSON(id: blockD, type: "view", title: "D"))
          ],
          "nativeResults": [
            { "version": 1, "blockId": "\(blockA)", "kind": "cost", "source": "usage", "period": "30d" },
            { "version": 1, "blockId": "\(blockA)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 2, "blockId": "\(blockD)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(blockD)", "kind": "cost", "source": "usage", "period": "30d" },
            { "version": 1, "blockId": "\(blockB)", "kind": "cost", "source": "usage", "period": "today" }
          ]
        }
        """

        let history = try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(json.utf8))
        let expectedB = try XCTUnwrap(ChatNativeResult.CostLink(source: .usage, period: .today))
        let expectedResultB = try XCTUnwrap(ChatNativeResult(blockId: blockB, payload: .cost(expectedB)))
        XCTAssertEqual(history.blocks.count, 3)
        XCTAssertEqual(history.nativeResults, [expectedResultB])
    }

    func testLinksToDuplicatedBlocksInSameMessageAreAllRejected() throws {
        let json = """
        {
          "id": "m-dup-block",
          "sessionId": "s1",
          "role": "jarvis",
          "text": "Duplicate block ids",
          "at": "2026-04-14T10:00:00Z",
          "blocks": [
            \(listViewBlockJSON(id: blockA, type: "view", title: "First A")),
            \(listViewBlockJSON(id: blockA, type: "view", title: "Second A")),
            \(listViewBlockJSON(id: blockB, type: "view", title: "Unique B"))
          ],
          "nativeResults": [
            { "version": 1, "blockId": "\(blockA)", "kind": "cost", "source": "usage", "period": "30d" },
            { "version": 1, "blockId": "\(blockB)", "kind": "cost", "source": "usage", "period": "7d" }
          ]
        }
        """

        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        let expectedB = try XCTUnwrap(ChatNativeResult.CostLink(source: .usage, period: .sevenDays))
        let expectedResultB = try XCTUnwrap(ChatNativeResult(blockId: blockB, payload: .cost(expectedB)))
        XCTAssertEqual(message.blocks.count, 3)
        XCTAssertEqual(message.nativeResults, [expectedResultB])
    }

    func testContractParityRejectsArtifactVersionC1ControlsOversizedIdsUppercaseIdsDuplicatesAndLongTraining() throws {
        let hexBlock = "33333333-3333-4333-a333-33333333333f"
        let extraKeyBlock = "44444444-4444-4444-b444-44444444444e"
        // 1. artifactVersion targets on view and voice-window, uppercase UUIDs, and unknown keys are rejected.
        let json = """
        {
          "id": "m-parity",
          "sessionId": "s1",
          "role": "jarvis",
          "text": "Contract parity",
          "at": "2026-04-14T10:00:00Z",
          "blocks": [
            {
              "version": 1,
              "id": "\(blockA)",
              "type": "view",
              "artifactVersion": 1,
              "title": "Versioned view",
              "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
              "summary": "Has artifactVersion",
              "data": {
                "view": {
                  "version": 1,
                  "title": "Versioned view",
                  "renderer": "list",
                  "source": { "id": "tasks", "status": "complete" },
                  "data": { "items": [{ "title": "A" }] }
                }
              }
            },
            {
              "version": 1,
              "id": "\(blockB)",
              "type": "voice-window",
              "artifactVersion": 2,
              "title": "Versioned voice window",
              "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
              "summary": "Has artifactVersion",
              "data": {
                "view": {
                  "version": 1,
                  "title": "Versioned voice window",
                  "renderer": "list",
                  "source": { "id": "tasks", "status": "complete" },
                  "data": { "items": [{ "title": "B" }] }
                }
              }
            },
            \(listViewBlockJSON(id: hexBlock, type: "view", title: "Plain Hex")),
            \(listViewBlockJSON(id: extraKeyBlock, type: "view", title: "Plain Extra"))
          ],
          "nativeResults": [
            { "version": 1, "blockId": "\(blockA)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(blockB)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(hexBlock.uppercased())", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(extraKeyBlock)", "kind": "cost", "source": "usage", "period": "7d", "extra": true }
          ]
        }
        """
        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        XCTAssertFalse(ChatNativeResult.isEligibleTargetBlock(message.blocks[0]))
        XCTAssertFalse(ChatNativeResult.isEligibleTargetBlock(message.blocks[1]))
        XCTAssertTrue(ChatNativeResult.isEligibleTargetBlock(message.blocks[2]))
        XCTAssertTrue(ChatNativeResult.isEligibleTargetBlock(message.blocks[3]))
        XCTAssertTrue(message.nativeResults.isEmpty)

        // 2. Exact lowercase UUID v4 only (hex letters and variant nibble must be lowercase).
        let cost = try XCTUnwrap(ChatNativeResult.CostLink(source: .usage, period: .today))
        XCTAssertNotNil(ChatNativeResult(blockId: hexBlock, payload: .cost(cost)))
        XCTAssertNil(ChatNativeResult(blockId: hexBlock.uppercased(), payload: .cost(cost)))
        XCTAssertNil(ChatNativeResult(blockId: "11111111-1111-4111-A111-111111111111", payload: .cost(cost)))
        XCTAssertNil(ChatNativeResult(blockId: "11111111-1111-1111-8111-111111111111", payload: .cost(cost)))

        // 3. eventId up to 1024, calendarId up to 512, reject C0 and C1 control characters.
        XCTAssertNotNil(ChatNativeResult.CalendarEventLink(
            eventId: String(repeating: "e", count: 1024),
            calendarId: String(repeating: "c", count: 512),
            readOnly: false
        ))
        XCTAssertNil(ChatNativeResult.CalendarEventLink(
            eventId: String(repeating: "e", count: 1025),
            calendarId: "primary",
            readOnly: false
        ))
        XCTAssertNil(ChatNativeResult.CalendarEventLink(
            eventId: "evt-1",
            calendarId: String(repeating: "c", count: 513),
            readOnly: false
        ))
        XCTAssertNil(ChatNativeResult.CalendarEventLink(
            eventId: "evt\u{0085}1",
            calendarId: "primary",
            readOnly: false
        ))
        XCTAssertNil(ChatNativeResult.CalendarEventLink(
            eventId: "evt-1",
            calendarId: "cal\u{009F}1",
            readOnly: false
        ))

        // 4. Duplicate (calendarId, eventId) pairs are rejected rather than merged.
        let evA = try XCTUnwrap(ChatNativeResult.CalendarEventLink(eventId: "evt-1", calendarId: "primary", readOnly: false))
        let evADup = try XCTUnwrap(ChatNativeResult.CalendarEventLink(eventId: "evt-1", calendarId: "primary", readOnly: true))
        XCTAssertNil(ChatNativeResult.CalendarLink(events: [evA, evADup]))

        // 5. Training date range respects maxTrainingDays == 366.
        XCTAssertNotNil(ChatNativeResult.TrainingLink(startDate: "2025-01-01", endDate: "2026-01-02"))
        XCTAssertNil(ChatNativeResult.TrainingLink(startDate: "2025-01-01", endDate: "2026-01-03"))
    }

    func testOversizedNativeResultsArrayOverEightIsDroppedCompletely() throws {
        let blocksJSON = (1...9).map { index -> String in
            let id = String(format: "%08d-1111-4111-8111-111111111111", index)
            return listViewBlockJSON(id: id, type: "view", title: "Block \(index)")
        }.joined(separator: ",")

        func makeMessageJSON(resultCount: Int) -> String {
            let links = (1...resultCount).map { index -> String in
                let id = String(format: "%08d-1111-4111-8111-111111111111", index)
                return """
                { "version": 1, "blockId": "\(id)", "kind": "cost", "source": "usage", "period": "30d" }
                """
            }.joined(separator: ",")
            return """
            {
              "id": "h-size-\(resultCount)",
              "sessionId": "s1",
              "channel": "chat",
              "language": "en",
              "role": "jarvis",
              "text": "Count \(resultCount)",
              "interrupted": false,
              "at": "2026-04-14T10:00:00Z",
              "toolCalls": [],
              "attachments": [],
              "blocks": [\(blocksJSON)],
              "nativeResults": [\(links)]
            }
            """
        }

        let eight = try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(makeMessageJSON(resultCount: 8).utf8))
        XCTAssertEqual(eight.blocks.count, 9)
        XCTAssertEqual(eight.nativeResults.count, ChatNativeResult.maximumCount)

        let nine = try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(makeMessageJSON(resultCount: 9).utf8))
        XCTAssertEqual(nine.blocks.count, 9)
        XCTAssertTrue(nine.nativeResults.isEmpty)
    }

    func testHtmlAppAndImageArtifactsAreExcludedFromNativeResults() throws {
        let htmlBlockId = "11111111-1111-4111-8111-111111111111"
        let imageViewBlockId = "22222222-2222-4222-8222-222222222222"
        let imageArtifactBlockId = "33333333-3333-4333-8333-333333333333"
        let voiceImageBlockId = "44444444-4444-4444-8444-444444444444"
        let eligibleBlockId = "55555555-5555-4555-8555-555555555555"
        let artifactId = "9a400b82-bb18-45a6-bb35-e6da757a3d27"

        let json = """
        {
          "id": "m-artifacts",
          "sessionId": "s1",
          "role": "jarvis",
          "text": "Artifacts",
          "at": "2026-04-14T10:00:00Z",
          "blocks": [
            {
              "version": 1,
              "id": "\(htmlBlockId)",
              "type": "view",
              "title": "Interactive HTML",
              "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
              "summary": "HTML app",
              "data": {
                "view": {
                  "version": 1,
                  "title": "Interactive HTML",
                  "renderer": "html-app",
                  "source": { "id": "html_generation", "status": "complete" },
                  "data": { "artifactId": "\(artifactId)" }
                }
              }
            },
            {
              "version": 1,
              "id": "\(imageViewBlockId)",
              "type": "view",
              "title": "Photo",
              "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
              "summary": "Image view",
              "data": {
                "view": {
                  "version": 1,
                  "title": "Photo",
                  "renderer": "image",
                  "source": { "id": "now", "status": "complete" },
                  "data": { "images": [{ "url": "https://github.com/example.png", "alt": "Example" }] }
                }
              }
            },
            {
              "version": 1,
              "id": "\(imageArtifactBlockId)",
              "type": "view",
              "title": "Generated image",
              "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
              "summary": "Image artifact",
              "data": { "imageArtifactId": "\(artifactId)" }
            },
            {
              "version": 1,
              "id": "\(voiceImageBlockId)",
              "type": "voice-window",
              "title": "Voice image",
              "source": { "label": "Jarvis", "issuedAt": "2026-04-14T10:00:00Z" },
              "summary": "Voice image artifact",
              "data": { "imageArtifactId": "\(artifactId)" }
            },
            \(listViewBlockJSON(id: eligibleBlockId, type: "view", title: "Usage"))
          ],
          "nativeResults": [
            { "version": 1, "blockId": "\(htmlBlockId)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(imageViewBlockId)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(imageArtifactBlockId)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(voiceImageBlockId)", "kind": "cost", "source": "usage", "period": "7d" },
            { "version": 1, "blockId": "\(eligibleBlockId)", "kind": "cost", "source": "usage", "period": "today" }
          ]
        }
        """

        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        let expected = try XCTUnwrap(ChatNativeResult.CostLink(source: .usage, period: .today))
        let expectedResult = try XCTUnwrap(ChatNativeResult(blockId: eligibleBlockId, payload: .cost(expected)))
        XCTAssertEqual(message.blocks.count, 5)
        if case .view(.htmlApp) = message.blocks[0].content {} else { XCTFail("Expected htmlApp block") }
        if case .view(.image) = message.blocks[1].content {} else { XCTFail("Expected image view block") }
        XCTAssertEqual(message.blocks[2].content, .imageArtifact(artifactId))
        XCTAssertEqual(message.blocks[3].content, .imageArtifact(artifactId))
        XCTAssertFalse(ChatNativeResult.isEligibleTargetBlock(message.blocks[0]))
        XCTAssertFalse(ChatNativeResult.isEligibleTargetBlock(message.blocks[1]))
        XCTAssertFalse(ChatNativeResult.isEligibleTargetBlock(message.blocks[2]))
        XCTAssertFalse(ChatNativeResult.isEligibleTargetBlock(message.blocks[3]))
        XCTAssertTrue(ChatNativeResult.isEligibleTargetBlock(message.blocks[4]))
        XCTAssertEqual(message.nativeResults, [expectedResult])
    }

    func testUsageTodaySupportedEndToEndWhileAzureRemainsRestricted() async throws {
        // Default usage pickers remain unchanged while exact `usage` `today` links work.
        XCTAssertEqual(JarvisUsagePeriod.selectablePeriods.map(\.rawValue), ["current_month", "last_month", "all"])
        XCTAssertEqual(
            JarvisUsagePeriod.designSelectablePeriods.map(\.rawValue),
            ["7d", "30d", "current_month", "last_month", "90d", "all"]
        )
        XCTAssertEqual(
            JarvisUsageClient.azurePeriods.map(\.rawValue),
            ["7d", "30d", "current_month", "last_month", "90d"]
        )

        let usageToday = try XCTUnwrap(ChatNativeResult.CostLink(source: .usage, rawPeriod: "today"))
        XCTAssertEqual(usageToday.period, .today)
        XCTAssertTrue(usageToday.allowedPeriods.contains(.today))
        XCTAssertEqual(JarvisInsightsLocalization.string(JarvisUsagePeriod.today.localizationKey, language: .en), "Today")

        XCTAssertNil(ChatNativeResult.CostLink(source: .azure, rawPeriod: "today"))
        XCTAssertNil(ChatNativeResult.CostLink(source: .azure, rawPeriod: "all"))
        let azureMonth = try XCTUnwrap(ChatNativeResult.CostLink(source: .azure, rawPeriod: "current_month"))
        XCTAssertFalse(azureMonth.allowedPeriods.contains(.today))
        XCTAssertFalse(azureMonth.allowedPeriods.contains(.all))

        let reportJSON = """
        {
          "period": "today",
          "from": "2026-04-14T00:00:00Z",
          "to": "2026-04-14T10:00:00Z",
          "entries": [
            {
              "agent": "jarvis",
              "source": "jarvis_model",
              "metric": "input_tokens",
              "quantity": 1200,
              "costUsd": 0.05,
              "costDkk": 0.35,
              "at": "2026-04-14T09:15:00Z",
              "estimated": true
            }
          ],
          "totalEntries": "1",
          "truncated": false,
          "healthCostTotals": [
            { "period": "2026-04-14", "dkk": 0.35, "usd": 0.05, "estimatedEntries": 1 }
          ]
        }
        """
        let transport = NativeResultRecordingTransport([
            HTTPResponse(
                statusCode: 200,
                headers: ["content-type": "application/json"],
                body: Data(reportJSON.utf8)
            ),
        ])
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport,
            tokenStore: NativeResultStaticTokenStore(),
            accessTokenProvider: NativeResultStaticTokenProvider()
        )
        let usageClient = JarvisUsageClient(client: client)

        let report = try await usageClient.report(period: .today)
        XCTAssertTrue(report.isValid)
        let summary = JarvisUsageSummary(report: report.vouched(), period: .today)
        XCTAssertEqual(summary.buckets.count, 1)
        XCTAssertEqual(summary.buckets.first?.startKey, "2026-04-14")
        XCTAssertEqual(summary.buckets.first?.endKey, "2026-04-14")
        XCTAssertEqual(summary.totalValue, 0.35, accuracy: 0.0001)
        let recorded = await transport.recordedRequests()
        XCTAssertEqual(recorded.count, 1)
        XCTAssertEqual(recorded.first?.url.absoluteString, "https://api.example.invalid/api/usage?period=today")

        do {
            _ = try await usageClient.azure(period: .today)
            XCTFail("Expected azure(period: .today) to throw invalidResponse")
        } catch let error as JarvisInsightsError {
            XCTAssertEqual(error, .invalidResponse)
        }
        let requestsAfterAzure = await transport.recordedRequests()
        XCTAssertEqual(requestsAfterAzure.count, 1)
    }

    func testCalendarWriteListLeavesOnlyItsActionUnderAReplyThatSaysIt() throws {
        func block(status: String = "complete", items: String = #"[{"title":"Trip","description":"all day"}]"#) throws -> ChatBlock {
            try JSONDecoder().decode(ChatBlock.self, from: Data("""
            {"version":1,"id":"\(blockA)","type":"view","title":"Calendar event created",
             "source":{"label":"Calendar","issuedAt":"2026-04-14T10:00:00Z"},"summary":"Trip",
             "data":{"view":{"version":1,"title":"Calendar event created","renderer":"list",
                             "source":{"id":"now","status":"\(status)"},"data":{"items":\(items)}}}}
            """.utf8))
        }
        func tools(_ name: String, unknown: Bool = false) throws -> [ChatHistoryToolCall] {
            try JSONDecoder().decode([ChatHistoryToolCall].self, from: Data("""
            [{"id":"1","tool":"\(name)","outcome":"ok","outcomeUnknown":\(unknown)}]
            """.utf8))
        }
        let link = try XCTUnwrap(ChatNativeResult.CalendarEventLink(eventId: "evt-1", calendarId: "primary", readOnly: false))
        let result = try XCTUnwrap(ChatNativeResult(
            blockId: blockA, payload: .calendar(try XCTUnwrap(ChatNativeResult.CalendarLink(events: [link])))
        ))

        let write = try block()
        XCTAssertEqual(ChatCalendarReceipt(block: write, result: result)?.items.map(\.title), ["Trip"])
        XCTAssertNil(ChatCalendarReceipt(block: write, result: nil))
        XCTAssertNil(ChatCalendarReceipt(block: try block(status: "partial"), result: result))
        XCTAssertNil(ChatCalendarReceipt(block: try block(items: #"[{"title":"Trip"},{"title":"Other"}]"#), result: result))

        let created = try tools("calendar_create_event")
        func said(_ reply: String, interrupted: Bool = false, tools: [ChatHistoryToolCall]) -> Bool {
            ChatCalendarReceipt.isSaid(by: reply, interrupted: interrupted, tools: tools, block: write)
        }
        XCTAssertTrue(said("Added the trip.", tools: created))
        XCTAssertFalse(said("Calendar event created", tools: created), "A Voice window only repeats its title")
        XCTAssertFalse(said("Added the", interrupted: true, tools: created))
        XCTAssertFalse(said("Here is your week.", tools: try tools("calendar_list_events")))
        XCTAssertFalse(said("I could not confirm it.", tools: try tools("calendar_create_event", unknown: true)))

        // Before History stores the turn's tools, only the live write of exactly that turn counts.
        func live(_ name: String, turn: String = "41", outcome: String = "ok", unknown: Bool = false) throws -> ChatToolActivity {
            try JSONDecoder().decode(ChatToolActivity.self, from: Data("""
            {"type":"tool-call-finished","source":"chat","activityId":"\(UUID().uuidString)","messageId":"\(turn)",
             "toolName":"\(name)","outcome":"\(outcome)","outcomeUnknown":\(unknown)}
            """.utf8))
        }
        let done = try live("calendar_create_event")
        XCTAssertTrue(ChatCalendarReceipt.confirmsWrite(turnID: "41", live: [done]))
        XCTAssertTrue(ChatCalendarReceipt.confirmsWrite(turnID: "40", steeringIDs: ["41"], live: [done]))
        XCTAssertFalse(ChatCalendarReceipt.confirmsWrite(turnID: "42", live: [done]))
        XCTAssertFalse(ChatCalendarReceipt.confirmsWrite(turnID: nil, live: [done]))
        XCTAssertFalse(ChatCalendarReceipt.confirmsWrite(turnID: "41", live: [try live("calendar_list_events")]))
        XCTAssertFalse(ChatCalendarReceipt.confirmsWrite(
            turnID: "41", live: [done, try live("calendar_update_event", unknown: true)]
        ))
        XCTAssertTrue(ChatCalendarReceipt.isSaid(
            by: "Added the trip.", interrupted: false, tools: [], liveWrite: true, block: write
        ))

        // Writes with the same title are told apart by their day.
        func receipt(_ start: String) throws -> ChatCalendarReceipt {
            try XCTUnwrap(ChatCalendarReceipt(
                block: try block(items: #"[{"title":"Trip","description":"\#(start) – 2026-12-30 (all day)"}]"#),
                result: result
            ))
        }
        let twins = try [receipt("2026-12-28"), receipt("2026-12-29")]
        XCTAssertEqual(twins.map { $0.name(among: twins) }, ["Trip · 28 December 2026", "Trip · 29 December 2026"])
        XCTAssertNil(twins[0].name(among: [twins[0]]))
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

        // Google events omit readOnly; editing requires fresh verified writable calendar permission.
        let googleEvent = JarvisTodayCalendarEntry(
            id: "evt-123", title: "Google meeting", start: start, end: end,
            calendarId: "cal-work", readOnly: nil
        )
        XCTAssertFalse(writableLink.effectiveReadOnly(
            entry: googleEvent, calendar: writableCalendar, calendarsLoaded: true, calendarsFailed: false
        ))
        XCTAssertTrue(writableLink.effectiveReadOnly(
            entry: googleEvent, calendar: readOnlyCalendar, calendarsLoaded: true, calendarsFailed: false
        ))
        XCTAssertTrue(writableLink.effectiveReadOnly(
            entry: googleEvent, calendar: nil, calendarsLoaded: true, calendarsFailed: false
        ))
        XCTAssertTrue(writableLink.effectiveReadOnly(
            entry: googleEvent, calendar: writableCalendar, calendarsLoaded: true, calendarsFailed: true
        ))
        XCTAssertTrue(writableLink.effectiveReadOnly(
            entry: googleEvent, calendar: writableCalendar, calendarsLoaded: false, calendarsFailed: false
        ))
    }

    private func scheduleEntry(
        blockId: String, viewId: String? = nil, complete: Bool = true, timeZone: String = "Europe/Copenhagen",
        events: String? = nil, extra: String = ""
    ) -> String {
        let defaultEvents = """
        [
          { "eventId": "evt-1", "calendarId": "cal-a", "readOnly": false, "title": "Standup",
            "allDay": false, "start": "2026-04-14T08:00:00.000Z", "end": "2026-04-14T08:30:00.000Z",
            "location": "Room 4" },
          { "eventId": "evt-2", "calendarId": "cal-a", "readOnly": true, "title": "Holiday",
            "allDay": true, "start": "2026-04-14", "end": "2026-04-15" }
        ]
        """
        return """
        {
          "version": 1, "blockId": "\(blockId)", "kind": "calendar-schedule",
          \(viewId.map { "\"viewId\": \"\($0)\"," } ?? "")
          "timeZone": "\(timeZone)",
          "range": { "start": "2026-04-13T22:00:00.000Z", "end": "2026-04-14T22:00:00.000Z" },
          "complete": \(complete), \(extra)
          "events": \(events ?? defaultEvents)
        }
        """
    }

    private func scheduleMessage(_ entry: String, blockType: String = "view") -> String {
        """
        {
          "id": "m3", "sessionId": "s1", "role": "jarvis", "text": "", "at": "2026-04-14T10:00:00Z",
          "blocks": [\(listViewBlockJSON(id: blockA, type: blockType, title: "Today"))],
          "nativeResults": [\(entry)]
        }
        """
    }

    func testCalendarScheduleLinkDecodesOnAVisualOnlyReplyAndRoundTrips() throws {
        let message = try JSONDecoder().decode(
            ChatMessage.self,
            from: Data(scheduleMessage(scheduleEntry(blockId: blockA, viewId: "google-turn1", complete: false), blockType: "voice-window").utf8)
        )
        XCTAssertEqual(message.text, "")
        let result = try XCTUnwrap(message.nativeResults.first)
        guard case .calendarSchedule(let link) = result.payload else { return XCTFail("Expected a calendar schedule") }
        XCTAssertEqual(link.viewId, "google-turn1")
        XCTAssertFalse(link.complete)
        XCTAssertEqual(link.timeZone, "Europe/Copenhagen")
        XCTAssertEqual(link.events.map(\.title), ["Standup", "Holiday"])
        XCTAssertEqual(link.events.map(\.location), ["Room 4", nil])
        XCTAssertEqual(link.calendarLink.events.map(\.eventId), ["evt-1", "evt-2"])
        XCTAssertEqual(link.calendarLink.events.map(\.readOnly), [false, true])

        let encoded = try JSONEncoder().encode(result)
        XCTAssertEqual(try JSONDecoder().decode(ChatNativeResult.self, from: encoded), result)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["version", "blockId", "kind", "viewId", "timeZone", "range", "complete", "events"])
    }

    func testCalendarScheduleLinkOmitsViewIdForInlineChatAndRejectsInvalidSchedules() throws {
        let inline = try JSONDecoder().decode(
            ChatMessage.self, from: Data(scheduleMessage(scheduleEntry(blockId: blockA)).utf8)
        )
        guard case .calendarSchedule(let link) = try XCTUnwrap(inline.nativeResults.first).payload else {
            return XCTFail("Expected a calendar schedule")
        }
        XCTAssertNil(link.viewId)

        let timed = """
        { "eventId": "e", "calendarId": "c", "readOnly": false, "title": "Call", "allDay": false,
          "start": "2026-04-14T08:00:00.000Z", "end": "2026-04-14T08:30:00.000Z" }
        """
        let invalid: [String] = [
            scheduleEntry(blockId: blockA, timeZone: "Not/AZone"),
            scheduleEntry(blockId: blockA, viewId: "1-bad"),
            scheduleEntry(blockId: blockA, extra: "\"unexpected\": 1,"),
            scheduleEntry(blockId: blockA, events: "[]"),
            scheduleEntry(blockId: blockA, events: "[\(timed), \(timed)]"),
            scheduleEntry(blockId: blockA, events: "[\(timed.replacingOccurrences(of: "08:30:00.000Z", with: "07:30:00.000Z"))]"),
            scheduleEntry(blockId: blockA, events: "[\(timed.replacingOccurrences(of: "08:00:00.000Z", with: "08:00:00Z"))]"),
            scheduleEntry(blockId: blockA, events: "[\(timed.replacingOccurrences(of: "\"Call\"", with: "\" Call\""))]"),
            scheduleEntry(blockId: blockA, events: "[\(timed.replacingOccurrences(of: "\"allDay\": false", with: "\"allDay\": true"))]"),
        ]
        for entry in invalid {
            let message = try JSONDecoder().decode(ChatMessage.self, from: Data(scheduleMessage(entry).utf8))
            XCTAssertTrue(message.nativeResults.isEmpty, entry)
        }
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

private actor NativeResultRecordingTransport: HTTPTransport {
    private var responses: [HTTPResponse]
    private var requests: [HTTPRequest] = []

    init(_ responses: [HTTPResponse]) {
        self.responses = responses
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        return responses.isEmpty ? HTTPResponse(statusCode: 200) : responses.removeFirst()
    }

    func recordedRequests() -> [HTTPRequest] {
        requests
    }
}

private struct NativeResultStaticTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct NativeResultStaticTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}
