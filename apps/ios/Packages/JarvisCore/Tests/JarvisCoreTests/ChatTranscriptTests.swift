import Foundation
import XCTest
@testable import JarvisCore

final class ChatTranscriptTests: XCTestCase {
    private struct Row: Equatable {
        let id: String
        let text: String
        let order: ChatTranscript.Order

        init(_ id: String, _ text: String = "Voice row", at: String = "2026-11-22T18:00:00Z") {
            self.id = id
            self.text = text
            order = .init(id: id, at: at)
        }
    }

    func testLivePageUpdatesAnExistingReplyAndAppendsInServerOrderBeforeTheLocalMessage() throws {
        let local = Row("local-pending", "Typed draft")
        let earlier = [Row("9", "First question"), Row("10", "Partial reply"), local]
        let answer = Row("10", "Completed reply")
        let next = Row("11", "Next question")
        let merged = try XCTUnwrap(ChatTranscript.merging([answer, next], into: earlier, by: \.order))
        XCTAssertEqual(merged, [earlier[0], answer, next, local])
        XCTAssertNil(ChatTranscript.merging([answer, next], into: merged, by: \.order))
    }

    func testLivePagePreservesLoadedOlderHistoryAndDoesNotRepublishOnRepeatedRefresh() throws {
        let loaded = (1...600).map { Row(String($0)) }
        let tail = Array(loaded.suffix(50))
        XCTAssertNil(ChatTranscript.merging(tail, into: loaded, by: \.order))
        let merged = try XCTUnwrap(ChatTranscript.merging([Row("601")], into: loaded, by: \.order))
        XCTAssertEqual(merged, loaded + [Row("601")])
        let older = try XCTUnwrap(ChatTranscript.merging([Row("599"), Row("598")], into: [Row("600")], by: \.order))
        XCTAssertEqual(older.map(\.id), ["598", "599", "600"])
    }

    func testOnlyNormalHistoryRefreshCanShowAHistoryFailureNotice() {
        let notice = "Could not load the conversation."
        XCTAssertNil(ChatTranscript.Refresh.liveUpdate.failureNotice(notice))
        XCTAssertNil(ChatTranscript.Refresh.afterTurn.failureNotice(notice))
        XCTAssertEqual(ChatTranscript.Refresh.normal.failureNotice(notice), notice)
    }

    private func makeHistoryPage(
        ids: [String],
        sessionIDForID: (String) -> String = { _ in "12" },
        nextCursor: String?
    ) throws -> ChatHistoryPage {
        let messages: [[String: Any]] = ids.map { id in
            let numeric = Int(id) ?? 0
            let seconds = numeric % 60
            let minutes = (numeric / 60) % 60
            return [
                "id": id,
                "sessionId": sessionIDForID(id),
                "channel": "chat",
                "language": "en",
                "role": numeric.isMultiple(of: 2) ? "jarvis" : "dan",
                "text": "Synthetic message \(id)",
                "interrupted": false,
                "at": String(format: "2026-11-22T18:%02d:%02dZ", minutes, seconds),
                "toolCalls": [],
                "attachments": [],
                "blocks": [],
            ]
        }
        let payload: [String: Any] = [
            "messages": messages,
            "nextCursor": nextCursor ?? NSNull(),
        ]
        let data = try JSONSerialization.data(withJSONObject: payload)
        return try JSONDecoder().decode(ChatHistoryPage.self, from: data)
    }

    /// History as the service cuts it by size (#2913): the newest row is always whole, older rows follow only while
    /// they fit (a large reply fills a page by itself), and `nextCursor` covers the rest.
    private func sizeLimitedPage(largeIDs: Set<Int>, newest: Int, limit: Int, before: String?) throws -> ChatHistoryPage {
        var id = (before.flatMap(Int.init) ?? newest + 1) - 1
        var ids: [String] = []
        var size = 0
        while id > 0, ids.count < limit {
            size += largeIDs.contains(id) ? 8 : 1
            if !ids.isEmpty, size > 8 { break }
            ids.insert(String(id), at: 0)
            id -= 1
        }
        return try makeHistoryPage(ids: ids, nextCursor: id > 0 ? ids.first : nil)
    }

    @MainActor
    func testThreeNewLargeRepliesKeepTheShownRowsWithoutAHole() async throws {
        var paging = ChatHistoryPagingState()
        paging.replaceHistory(nextCursor: "11", pageIDs: (11...50).map(String.init))
        var shown = Set(11...50)
        var replaced = false
        var reads: [String?] = []

        let outcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "56",
            existingServerIDs: (11...50).map(String.init),
            initialPaging: paging,
            fetchPage: { limit, before in
                reads.append(before)
                return try self.sizeLimitedPage(largeIDs: [52, 54, 56], newest: 56, limit: limit, before: before)
            },
            applyPage: { page, replacing, _, updated in
                if replacing { shown = []; replaced = true }
                shown.formUnion(page.messages.compactMap { Int($0.id) })
                paging = updated
                return true
            }
        )

        XCTAssertEqual(outcome, .found)
        XCTAssertFalse(replaced)
        XCTAssertEqual(shown, Set(11...56))
        XCTAssertEqual(paging.nextCursor, "11")
        XCTAssertEqual(reads, [nil, "56", "55", "54", "53", "52"])
    }

    @MainActor
    func testCatchUpReadsNothingForAContiguousOrLongGapAndStopsAtItsBound() async throws {
        let shown = (11...50).map(String.init)
        var reads = 0
        func joined(_ head: ChatHistoryPage, largeIDs: Set<Int>, newest: Int) async throws -> [String] {
            reads = 0
            return try await ChatHistoryPagingState.joiningShownRows(head, existingServerIDs: shown) { before in
                reads += 1
                return try self.sizeLimitedPage(largeIDs: largeIDs, newest: newest, limit: 50, before: before)
            }.messages.map(\.id)
        }

        // A short page that already reaches the shown rows, and a full page that does not, are taken as they are.
        var head = try sizeLimitedPage(largeIDs: [45], newest: 52, limit: 50, before: nil)
        _ = try await joined(head, largeIDs: [45], newest: 52)
        XCTAssertEqual(reads, 0)
        head = try makeHistoryPage(ids: (151...200).map(String.init), nextCursor: "151")
        var ids = try await joined(head, largeIDs: [], newest: 200)
        XCTAssertEqual(reads, 0)
        XCTAssertEqual(ids, head.messages.map(\.id))
        // Many large replies are a long gap: the reads stop and the latest page is used alone.
        head = try sizeLimitedPage(largeIDs: Set(51...70), newest: 70, limit: 50, before: nil)
        ids = try await joined(head, largeIDs: Set(51...70), newest: 70)
        XCTAssertEqual(reads, 6)
        XCTAssertEqual(ids, ["70"])
        // A failed older read reaches the caller, which leaves the shown rows alone.
        head = try sizeLimitedPage(largeIDs: [52, 54], newest: 54, limit: 50, before: nil)
        do {
            _ = try await ChatHistoryPagingState.joiningShownRows(head, existingServerIDs: shown) { _ in
                throw JarvisClientError.networkFailure
            }
            XCTFail("Expected the read to fail")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .networkFailure)
        }
    }

    /// The transcript a reader sees, fed only through History as the app feeds it.
    @MainActor
    private final class Transcript {
        var shown: Set<Int> = []
        var paging = ChatHistoryPagingState()
        var reads: [String?] = []

        func open(_ target: String, _ history: (Int, String?) throws -> ChatHistoryPage) async throws {
            reads = []
            _ = try await ChatHistoryPagingState.loadReplyTarget(
                targetMessageID: target, existingServerIDs: shown.sorted().map(String.init), initialPaging: paging,
                fetchPage: { limit, before in
                    self.reads.append(before)
                    return try history(limit, before)
                },
                applyPage: { page, replacing, _, updated in
                    if replacing { self.shown = [] }
                    self.shown.formUnion(page.messages.compactMap { Int($0.id) })
                    self.paging = updated
                    return true
                }
            )
        }
    }

    @MainActor
    func testAStreamedReplyReturnedAloneDoesNotHideRowsSentBeforeIt() async throws {
        let transcript = Transcript()
        try await transcript.open("50") { _, _ in
            try self.makeHistoryPage(ids: (11...50).map(String.init), nextCursor: "11")
        }
        // A reply streams onto the screen: Dan's message 51 and the saved reply 55. Another device sends 52...54
        // meanwhile, and the reply is over 8 MiB, so History returns it alone.
        transcript.shown.formUnion([51, 55])

        // A failed read back changes nothing, so the next one still has the gap to close.
        do {
            try await transcript.open("55") { limit, before in
                guard before == nil else { throw JarvisClientError.networkFailure }
                return try self.sizeLimitedPage(largeIDs: [55], newest: 55, limit: limit, before: before)
            }
            XCTFail("Expected the read to fail")
        } catch {}
        XCTAssertEqual(transcript.shown.sorted(), Array(11...51) + [55])

        try await transcript.open("55") { limit, before in
            try self.sizeLimitedPage(largeIDs: [55], newest: 55, limit: limit, before: before)
        }

        XCTAssertEqual(transcript.shown.sorted(), Array(11...55))
        XCTAssertEqual(transcript.reads, [nil, "55"])
        XCTAssertEqual(transcript.paging.nextCursor, "11")
    }

    @MainActor
    func testAStreamedReplyBeyondALongGapLeavesTheGapReachable() async throws {
        let transcript = Transcript()
        try await transcript.open("50") { _, _ in
            try self.makeHistoryPage(ids: (11...50).map(String.init), nextCursor: "11")
        }
        transcript.shown.insert(70)

        try await transcript.open("70") { limit, before in
            try self.sizeLimitedPage(largeIDs: Set(51...70), newest: 70, limit: limit, before: before)
        }

        // As for any long gap, the latest page is shown alone and Load earlier reads on from it.
        XCTAssertEqual(transcript.shown.sorted(), [70])
        XCTAssertEqual(transcript.paging.nextCursor, "70")
        XCTAssertEqual(transcript.reads.count, 7)
    }

    @MainActor
    func testANewConversationKeepsItsQuestionBesideAReplyReturnedAlone() async throws {
        let transcript = Transcript()
        try await transcript.open("1") { _, _ in try self.makeHistoryPage(ids: [], nextCursor: nil) }
        transcript.shown.formUnion([1, 2])

        try await transcript.open("2") { limit, before in
            try self.sizeLimitedPage(largeIDs: [2], newest: 2, limit: limit, before: before)
        }

        XCTAssertEqual(transcript.shown.sorted(), [1, 2])
        XCTAssertNil(transcript.paging.nextCursor)
    }

    func testOnlyRowsHistoryShowedDecideWhatALatestPageMustReach() {
        var paging = ChatHistoryPagingState()
        XCTAssertEqual(paging.joinIDs(shown: []), [])
        XCTAssertEqual(paging.joinIDs(shown: ["52", "51"]), ["51"])

        paging.replaceHistory(nextCursor: "11", pageIDs: ["11", "50"])
        XCTAssertEqual(paging.joinIDs(shown: ["11", "50", "55"]), ["50"])
        // A latest page that did not reach the screen, and an older page, move nothing forward.
        paging.refreshLatestPage(nextCursor: "90")
        paging.appendOlderPage(nextCursor: "1")
        XCTAssertEqual(paging.joinIDs(shown: ["55"]), ["50"])

        paging.refreshLatestPage(nextCursor: "40", pageIDs: ["40", "55"])
        XCTAssertEqual(paging.joinIDs(shown: ["55", "57"]), ["55"])
        XCTAssertEqual(paging.nextCursor, "1")
    }

    @MainActor
    func testReplyTargetOnRolloverSessionKeepsUnifiedOlderCursorAndLoadsAcrossPages() async throws {
        // Simulates a push reply in rollover session 99 (id 120) while earlier pages belong to session 12.
        let sessionFor: (String) -> String = { (Int($0) ?? 0) >= 116 ? "99" : "12" }
        let page1 = try makeHistoryPage(ids: (71...120).map(String.init), sessionIDForID: sessionFor, nextCursor: "71")
        let page2 = try makeHistoryPage(ids: (21...70).map(String.init), sessionIDForID: sessionFor, nextCursor: "21")
        let page3 = try makeHistoryPage(ids: (1...20).map(String.init), sessionIDForID: sessionFor, nextCursor: nil)
        let empty = try makeHistoryPage(ids: [], nextCursor: nil)
        var requests: [String?] = []
        var storedIDs: [String] = []
        var finalPaging = ChatHistoryPagingState()

        // 1. Cold open targeting latest rollover push message 120 keeps nextCursor "71" (Load earlier messages).
        let latestOutcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "120",
            existingServerIDs: [],
            initialPaging: ChatHistoryPagingState(),
            pageLimit: 50,
            fetchPage: { _, before in
                requests.append(before)
                switch before {
                case nil: return page1
                case "71": return page2
                case "21": return page3
                default: return empty
                }
            },
            applyPage: { page, replacing, _, paging in
                let ids = page.messages.map(\.id)
                storedIDs = replacing ? ids : Array(Set(storedIDs + ids)).sorted { Int($0)! < Int($1)! }
                finalPaging = paging
                return true
            }
        )
        XCTAssertEqual(latestOutcome, .found)
        XCTAssertEqual(requests, [nil])
        XCTAssertEqual(finalPaging.nextCursor, "71")
        XCTAssertTrue(finalPaging.hasOlderMessages)

        // 2. Warm open targeting an older message (30) continues paging from "71" and keeps "21" for earlier rows.
        requests.removeAll()
        let olderOutcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "30",
            existingServerIDs: storedIDs,
            initialPaging: finalPaging,
            pageLimit: 50,
            fetchPage: { _, before in
                requests.append(before)
                switch before {
                case nil: return page1
                case "71": return page2
                case "21": return page3
                default: return empty
                }
            },
            applyPage: { page, replacing, _, paging in
                let ids = page.messages.map(\.id)
                storedIDs = replacing ? ids : Array(Set(storedIDs + ids)).sorted { Int($0)! < Int($1)! }
                finalPaging = paging
                return true
            }
        )
        XCTAssertEqual(olderOutcome, .found)
        XCTAssertEqual(requests, [nil, "71"])
        XCTAssertEqual(finalPaging.nextCursor, "21")
        XCTAssertTrue(finalPaging.hasOlderMessages)
        XCTAssertTrue(storedIDs.contains("30"))
        XCTAssertTrue(storedIDs.contains("120"))
    }

    @MainActor
    func testReplyTargetUnbridgedLongGapReplacesHistoryAndPreservesOlderCursor() async throws {
        // Warm chat holds cached messages 1...40, then after a long gap the latest page is 101...150 (no overlap).
        let freshPage = try makeHistoryPage(ids: (101...150).map(String.init), nextCursor: "101")
        var initialPaging = ChatHistoryPagingState()
        initialPaging.replaceHistory(nextCursor: nil)
        var replacements: [Bool] = []
        var finalPaging = initialPaging

        let outcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "150",
            existingServerIDs: (1...40).map(String.init),
            initialPaging: initialPaging,
            pageLimit: 50,
            fetchPage: { _, _ in freshPage },
            applyPage: { _, replacing, _, paging in
                replacements.append(replacing)
                finalPaging = paging
                return true
            }
        )

        XCTAssertEqual(outcome, .found)
        XCTAssertEqual(replacements, [true])
        XCTAssertEqual(finalPaging.nextCursor, "101")
        XCTAssertTrue(finalPaging.hasOlderMessages)
    }

    @MainActor
    func testReplyTargetMissingPassedRepeatedCursorAndSupersededStopCleanly() async throws {
        let recentPage = try makeHistoryPage(ids: (101...150).map(String.init), nextCursor: "101")

        // Missing target whose ID is newer than the first page stops without walking the entire history.
        var fetches = 0
        let passedOutcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "200",
            existingServerIDs: [],
            initialPaging: ChatHistoryPagingState(),
            pageLimit: 50,
            fetchPage: { _, _ in
                fetches += 1
                return recentPage
            },
            applyPage: { _, _, _, _ in true }
        )
        XCTAssertEqual(passedOutcome, .missing)
        XCTAssertEqual(fetches, 1)

        // Repeated server cursor fails explicitly instead of looping forever.
        do {
            _ = try await ChatHistoryPagingState.loadReplyTarget(
                targetMessageID: "10",
                existingServerIDs: [],
                initialPaging: ChatHistoryPagingState(),
                pageLimit: 50,
                fetchPage: { _, _ in recentPage },
                applyPage: { _, _, _, _ in true }
            )
            XCTFail("Expected repeatedCursor error")
        } catch let error as ChatHistoryPagingError {
            XCTAssertEqual(error, .repeatedCursor)
        }

        // Superseded async load stops immediately when applyPage rejects stale results.
        fetches = 0
        let superseded = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "30",
            existingServerIDs: [],
            initialPaging: ChatHistoryPagingState(),
            pageLimit: 50,
            fetchPage: { _, _ in
                fetches += 1
                return recentPage
            },
            applyPage: { _, _, _, _ in false }
        )
        XCTAssertEqual(superseded, .superseded)
        XCTAssertEqual(fetches, 1)
    }

    func testRefreshLatestPageNeverRewindsLoadedOlderCursorOrInventsFalseLoadEarlier() {
        var paging = ChatHistoryPagingState()
        // Before any history has loaded, refreshLatestPage adopts the incoming cursor.
        paging.refreshLatestPage(nextCursor: "71")
        XCTAssertEqual(paging.nextCursor, "71")

        // An overlapping latest-page fetch that reaches further back advances to the older cursor,
        // while a subsequent narrower refresh must never rewind back to a newer cursor.
        paging.refreshLatestPage(nextCursor: "21")
        XCTAssertEqual(paging.nextCursor, "21")
        paging.refreshLatestPage(nextCursor: "71")
        XCTAssertEqual(paging.nextCursor, "21")

        // After paging to the very beginning of history (nextCursor == nil), a live refresh must NOT bring
        // back nextCursor "71" and show a false Load earlier messages button.
        paging.appendOlderPage(nextCursor: nil)
        XCTAssertFalse(paging.hasOlderMessages)
        paging.refreshLatestPage(nextCursor: "71")
        XCTAssertNil(paging.nextCursor)
        XCTAssertFalse(paging.hasOlderMessages)

        // Overlap check catches contiguous refreshes vs unbridged long gaps.
        XCTAssertTrue(ChatHistoryPagingState.latestPageOverlaps(
            incomingIDs: ["50", "51", "52"],
            incomingNextCursor: "50",
            existingServerIDs: ["49", "50"]
        ))
        XCTAssertFalse(ChatHistoryPagingState.latestPageOverlaps(
            incomingIDs: ["101", "102", "103"],
            incomingNextCursor: "101",
            existingServerIDs: ["1", "2", "3"]
        ))
    }

    @MainActor
    func testReplyTargetOverlappingWiderPageClearsCursorOnMidSizeTimelineAndAdvancesCursorOnLongTimeline() async throws {
        // 1. 80-message timeline: initial load() fetched limit 50 (31...80, nextCursor "31").
        //    Reply tap runs loadReplyTarget with default pageLimit 100 (1...80, nextCursor nil).
        var midPaging = ChatHistoryPagingState()
        midPaging.replaceHistory(nextCursor: "31")
        let fullMidPage = try makeHistoryPage(ids: (1...80).map(String.init), nextCursor: nil)
        var midRequests: [(Int, String?)] = []
        var midFinalPaging = midPaging

        let midOutcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "15",
            existingServerIDs: (31...80).map(String.init),
            initialPaging: midPaging,
            fetchPage: { limit, before in
                midRequests.append((limit, before))
                return fullMidPage
            },
            applyPage: { _, _, _, paging in
                midFinalPaging = paging
                return true
            }
        )
        XCTAssertEqual(midOutcome, .found)
        XCTAssertEqual(midRequests.count, 1)
        XCTAssertEqual(midRequests[0].0, 100)
        XCTAssertNil(midRequests[0].1)
        XCTAssertNil(midFinalPaging.nextCursor)
        XCTAssertFalse(midFinalPaging.hasOlderMessages)

        // 2. 120-message timeline: initial load() fetched limit 50 (71...120, nextCursor "71").
        //    Reply tap runs loadReplyTarget with default pageLimit 100 targeting message 10:
        //    first page covers 21...120 (nextCursor "21"), so next fetch MUST use "21" (not stale "71").
        var longPaging = ChatHistoryPagingState()
        longPaging.replaceHistory(nextCursor: "71")
        let wideLatestPage = try makeHistoryPage(ids: (21...120).map(String.init), nextCursor: "21")
        let oldestPage = try makeHistoryPage(ids: (1...20).map(String.init), nextCursor: nil)
        let empty = try makeHistoryPage(ids: [], nextCursor: nil)
        var longRequests: [(Int, String?)] = []
        var longFinalPaging = longPaging

        let longOutcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "10",
            existingServerIDs: (71...120).map(String.init),
            initialPaging: longPaging,
            fetchPage: { limit, before in
                longRequests.append((limit, before))
                switch before {
                case nil: return wideLatestPage
                case "21": return oldestPage
                default: return empty
                }
            },
            applyPage: { _, _, _, paging in
                longFinalPaging = paging
                return true
            }
        )
        XCTAssertEqual(longOutcome, .found)
        XCTAssertEqual(longRequests.map(\.0), [100, 100])
        XCTAssertEqual(longRequests.map(\.1), [nil, "21"])
        XCTAssertNil(longFinalPaging.nextCursor)
        XCTAssertFalse(longFinalPaging.hasOlderMessages)

        // 3. Same 120-message timeline targeting message 30 (inside the wide first page 21...120):
        //    cursor must advance from "71" to "21" so a later Load earlier messages never re-fetches 21...70.
        var midTargetPaging = longPaging
        let inFirstPageOutcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "30",
            existingServerIDs: (71...120).map(String.init),
            initialPaging: longPaging,
            fetchPage: { _, _ in wideLatestPage },
            applyPage: { _, _, _, paging in
                midTargetPaging = paging
                return true
            }
        )
        XCTAssertEqual(inFirstPageOutcome, .found)
        XCTAssertEqual(midTargetPaging.nextCursor, "21")
        XCTAssertTrue(midTargetPaging.hasOlderMessages)
    }

    @MainActor
    func testWarmReplyTargetAndLoadOlderAreIsolatedInBothCompletionOrders() async throws {
        // Warm timeline already holds rows 71...120 (nextCursor "71"), so warm openReplyTarget keeps isLoading == false.
        let wideLatestPage = try makeHistoryPage(ids: (21...120).map(String.init), nextCursor: "21")
        let oldestPage = try makeHistoryPage(ids: (1...20).map(String.init), nextCursor: nil)
        let staleOlderPage = try makeHistoryPage(ids: (51...70).map(String.init), nextCursor: "51")

        // Case 1: Warm openReplyTarget starts first; loadOlder tapped mid-flight is rejected, then succeeds immediately after.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            var paging = ChatHistoryPagingState()
            paging.replaceHistory(nextCursor: "71")
            var topID = "71"
            var prependAnchors: [String] = []

            let generation = coordinator.beginPrimaryLoad()
            XCTAssertTrue(coordinator.isPrimaryLoadActive)
            XCTAssertNil(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            XCTAssertNil(coordinator.beginPassiveRefreshGeneration())

            let outcome = try await ChatHistoryPagingState.loadReplyTarget(
                targetMessageID: "30",
                existingServerIDs: (71...120).map(String.init),
                initialPaging: paging,
                fetchPage: { _, _ in wideLatestPage },
                applyPage: { page, _, _, updatedPaging in
                    guard coordinator.isCurrentGeneration(generation) else { return false }
                    paging = updatedPaging
                    topID = page.messages.first?.id ?? topID
                    return true
                }
            )
            coordinator.endPrimaryLoad(generation)
            XCTAssertEqual(outcome, .found)
            XCTAssertFalse(coordinator.isPrimaryLoadActive)
            XCTAssertEqual(paging.nextCursor, "21")
            XCTAssertTrue(prependAnchors.isEmpty)

            // Immediately after notification load finishes, user-scrolled loadOlder succeeds and preserves anchor "21".
            let olderToken = try XCTUnwrap(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            XCTAssertTrue(coordinator.isLoadingOlder)
            let anchorID = topID
            XCTAssertTrue(coordinator.canApplyOlderLoad(olderToken))
            paging.appendOlderPage(nextCursor: oldestPage.nextCursor)
            topID = oldestPage.messages.first?.id ?? topID
            if topID != anchorID { prependAnchors.append(anchorID) }
            coordinator.endOlderLoad(olderToken)

            XCTAssertFalse(coordinator.isLoadingOlder)
            XCTAssertNil(paging.nextCursor)
            XCTAssertEqual(prependAnchors, ["21"])
        }

        // Case 2A: loadOlder starts first, warm openReplyTarget supersedes it, and stale loadOlder finishes BEFORE openReplyTarget.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let initialGen = coordinator.beginPrimaryLoad()
            coordinator.endPrimaryLoad(initialGen)

            var paging = ChatHistoryPagingState()
            paging.replaceHistory(nextCursor: "71")
            var prependAnchors: [String] = []
            var focusTargetID: String?

            let staleToken = try XCTUnwrap(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            let replyGeneration = coordinator.beginPrimaryLoad()
            XCTAssertFalse(coordinator.isLoadingOlder)

            // Delayed/superseded loadOlder returns before openReplyTarget finishes: must not mutate cursor or emit anchor.
            XCTAssertFalse(coordinator.canApplyOlderLoad(staleToken))
            if coordinator.canApplyOlderLoad(staleToken) {
                paging.appendOlderPage(nextCursor: staleOlderPage.nextCursor)
                prependAnchors.append("71")
            }
            coordinator.endOlderLoad(staleToken)
            XCTAssertTrue(coordinator.isPrimaryLoadActive)

            let outcome = try await ChatHistoryPagingState.loadReplyTarget(
                targetMessageID: "30",
                existingServerIDs: (71...120).map(String.init),
                initialPaging: paging,
                fetchPage: { _, _ in wideLatestPage },
                applyPage: { _, _, _, updatedPaging in
                    guard coordinator.isCurrentGeneration(replyGeneration) else { return false }
                    paging = updatedPaging
                    return true
                }
            )
            if outcome == .found, coordinator.isCurrentGeneration(replyGeneration) {
                focusTargetID = "30"
            }
            coordinator.endPrimaryLoad(replyGeneration)

            XCTAssertEqual(outcome, .found)
            XCTAssertEqual(focusTargetID, "30")
            XCTAssertEqual(paging.nextCursor, "21")
            XCTAssertTrue(prependAnchors.isEmpty)
        }

        // Case 2B: loadOlder starts first, warm openReplyTarget finishes FIRST, a fresh post-notification loadOlder starts,
        // and the delayed stale loadOlder completes AFTERWARDS: must not rewind nextCursor, emit anchor, or clear new busy state.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let initialGen = coordinator.beginPrimaryLoad()
            coordinator.endPrimaryLoad(initialGen)

            var paging = ChatHistoryPagingState()
            paging.replaceHistory(nextCursor: "71")
            var prependAnchors: [String] = []
            var focusTargetID: String?

            let staleToken = try XCTUnwrap(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            let replyGeneration = coordinator.beginPrimaryLoad()

            let outcome = try await ChatHistoryPagingState.loadReplyTarget(
                targetMessageID: "30",
                existingServerIDs: (71...120).map(String.init),
                initialPaging: paging,
                fetchPage: { _, _ in wideLatestPage },
                applyPage: { _, _, _, updatedPaging in
                    guard coordinator.isCurrentGeneration(replyGeneration) else { return false }
                    paging = updatedPaging
                    return true
                }
            )
            if outcome == .found, coordinator.isCurrentGeneration(replyGeneration) {
                focusTargetID = "30"
            }
            coordinator.endPrimaryLoad(replyGeneration)
            XCTAssertEqual(focusTargetID, "30")
            XCTAssertEqual(paging.nextCursor, "21")

            // User taps Load earlier messages immediately after openReplyTarget completes.
            let freshToken = try XCTUnwrap(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            XCTAssertTrue(coordinator.isLoadingOlder)

            // Late completion of staleToken must be completely ignored and must not clear freshToken.
            XCTAssertFalse(coordinator.canApplyOlderLoad(staleToken))
            if coordinator.canApplyOlderLoad(staleToken) {
                paging.appendOlderPage(nextCursor: staleOlderPage.nextCursor)
                prependAnchors.append("71")
            }
            coordinator.endOlderLoad(staleToken)
            XCTAssertTrue(coordinator.isLoadingOlder)
            XCTAssertEqual(coordinator.activeOlderLoad, freshToken)
            XCTAssertEqual(paging.nextCursor, "21")
            XCTAssertTrue(prependAnchors.isEmpty)

            // Fresh post-notification loadOlder finishes cleanly and anchors the user to row "21".
            XCTAssertTrue(coordinator.canApplyOlderLoad(freshToken))
            paging.appendOlderPage(nextCursor: oldestPage.nextCursor)
            prependAnchors.append("21")
            coordinator.endOlderLoad(freshToken)
            XCTAssertFalse(coordinator.isLoadingOlder)
            XCTAssertNil(paging.nextCursor)
            XCTAssertEqual(prependAnchors, ["21"])
        }

        // Case 3: Prior generation protection — a superseded primary load cannot release a newer primary load's active lock,
        // and passive refreshes started before a primary load cannot apply afterwards.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let passiveBefore = try XCTUnwrap(coordinator.beginPassiveRefreshGeneration())
            let firstPrimary = coordinator.beginPrimaryLoad()
            let secondPrimary = coordinator.beginPrimaryLoad()

            XCTAssertFalse(coordinator.isCurrentGeneration(firstPrimary))
            XCTAssertFalse(coordinator.canApplyPassiveRefresh(generation: passiveBefore))
            coordinator.endPrimaryLoad(firstPrimary)
            XCTAssertTrue(coordinator.isPrimaryLoadActive)
            XCTAssertEqual(coordinator.activePrimaryGeneration, secondPrimary)
            XCTAssertNil(coordinator.beginOlderLoad(cursor: "21"))

            coordinator.endPrimaryLoad(secondPrimary)
            XCTAssertFalse(coordinator.isPrimaryLoadActive)
            XCTAssertFalse(coordinator.canApplyPassiveRefresh(generation: passiveBefore))
            XCTAssertNotNil(coordinator.beginOlderLoad(cursor: "21"))
        }
    }

    func testCancelledInitialLoadRecoversWithoutStaleCleanupWhenSuperseded() {
        // Gap 1A: Early cancellation of load() on a surviving model clears isLoading and permits retry/loadOlder/passive refresh.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let generation = coordinator.beginPrimaryLoad()

            let cleanup = coordinator.finishPrimaryLoad(generation, completed: false)
            XCTAssertTrue(cleanup.clearLoading)
            XCTAssertTrue(cleanup.allowInitialLoadRetry)

            XCTAssertFalse(coordinator.isPrimaryLoadActive)
            XCTAssertNotNil(coordinator.beginPassiveRefreshGeneration())
            XCTAssertNotNil(coordinator.beginOlderLoad(cursor: "71"))
        }

        // Gap 1B: A completed initial load (success or real network error) clears loading without re-opening didLoad.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let generation = coordinator.beginPrimaryLoad()
            let cleanup = coordinator.finishPrimaryLoad(generation, completed: true)
            XCTAssertTrue(cleanup.clearLoading)
            XCTAssertFalse(cleanup.allowInitialLoadRetry)
            XCTAssertFalse(coordinator.isPrimaryLoadActive)
        }

        // Gap 1C: When a newer primary load supersedes an early-cancelled load(), stale cleanup must not clear loading,
        // reset didLoad, or release the newer primary lock.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let firstGeneration = coordinator.beginPrimaryLoad()
            let secondGeneration = coordinator.beginPrimaryLoad()

            let staleCleanup = coordinator.finishPrimaryLoad(firstGeneration, completed: false)
            XCTAssertFalse(staleCleanup.clearLoading)
            XCTAssertFalse(staleCleanup.allowInitialLoadRetry)
            XCTAssertTrue(coordinator.isPrimaryLoadActive)
            XCTAssertEqual(coordinator.activePrimaryGeneration, secondGeneration)

            let newerCleanup = coordinator.finishPrimaryLoad(secondGeneration, completed: true)
            XCTAssertTrue(newerCleanup.clearLoading)
            XCTAssertFalse(newerCleanup.allowInitialLoadRetry)
            XCTAssertFalse(coordinator.isPrimaryLoadActive)
        }
    }

    func testNonOverlappingPassiveRefreshInvalidatesIncompatibleOlderLoadOnly() throws {
        // Gap 2A: Non-overlapping passive refresh replaces across a gap and invalidates an in-flight pre-gap loadOlder,
        // preventing pre-gap rows or cursor rewind while allowing a fresh post-gap loadOlder immediately.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let initialGen = coordinator.beginPrimaryLoad()
            coordinator.endPrimaryLoad(initialGen)

            var paging = ChatHistoryPagingState()
            paging.replaceHistory(nextCursor: "71")
            var prependAnchors: [String] = []

            let staleOlderToken = try XCTUnwrap(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            let passiveGen = try XCTUnwrap(coordinator.beginPassiveRefreshGeneration())

            let overlaps = ChatHistoryPagingState.latestPageOverlaps(
                incomingIDs: (201...250).map(String.init),
                incomingNextCursor: "201",
                existingServerIDs: (71...120).map(String.init)
            )
            XCTAssertFalse(overlaps)
            XCTAssertTrue(coordinator.canApplyPassiveRefresh(generation: passiveGen))

            let invalidatedOlder = coordinator.invalidateOlderLoadForReplacement(generation: passiveGen)
            XCTAssertTrue(invalidatedOlder)
            XCTAssertFalse(coordinator.isLoadingOlder)
            paging.replaceHistory(nextCursor: "201")

            // Late pre-gap loadOlder response must be rejected and never rewind nextCursor or emit prependAnchor.
            XCTAssertFalse(coordinator.canApplyOlderLoad(staleOlderToken))
            if coordinator.canApplyOlderLoad(staleOlderToken) {
                paging.appendOlderPage(nextCursor: "21")
                prependAnchors.append("71")
            }
            coordinator.endOlderLoad(staleOlderToken)
            XCTAssertEqual(paging.nextCursor, "201")
            XCTAssertTrue(prependAnchors.isEmpty)

            // Fresh post-gap loadOlder works immediately and anchors cleanly to row "201".
            let freshOlderToken = try XCTUnwrap(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            XCTAssertTrue(coordinator.canApplyOlderLoad(freshOlderToken))
            paging.appendOlderPage(nextCursor: "151")
            prependAnchors.append("201")
            coordinator.endOlderLoad(freshOlderToken)
            XCTAssertEqual(paging.nextCursor, "151")
            XCTAssertEqual(prependAnchors, ["201"])
            XCTAssertFalse(coordinator.isLoadingOlder)
        }

        // Gap 2B: Normal overlapping passive refresh must NOT invalidate an in-flight loadOlder or lose scroll anchor.
        do {
            var coordinator = ChatHistoryLoadCoordinator()
            let initialGen = coordinator.beginPrimaryLoad()
            coordinator.endPrimaryLoad(initialGen)

            var paging = ChatHistoryPagingState()
            paging.replaceHistory(nextCursor: "71")
            var prependAnchors: [String] = []

            let olderToken = try XCTUnwrap(coordinator.beginOlderLoad(cursor: paging.nextCursor))
            let passiveGen = try XCTUnwrap(coordinator.beginPassiveRefreshGeneration())

            let overlaps = ChatHistoryPagingState.latestPageOverlaps(
                incomingIDs: (75...124).map(String.init),
                incomingNextCursor: "75",
                existingServerIDs: (71...120).map(String.init)
            )
            XCTAssertTrue(overlaps)
            XCTAssertTrue(coordinator.canApplyPassiveRefresh(generation: passiveGen))
            paging.refreshLatestPage(nextCursor: "75")

            // In-flight loadOlder still applies normally, advances nextCursor, and preserves user-scrolled anchor.
            XCTAssertTrue(coordinator.canApplyOlderLoad(olderToken))
            paging.appendOlderPage(nextCursor: "21")
            prependAnchors.append("71")
            coordinator.endOlderLoad(olderToken)
            XCTAssertEqual(paging.nextCursor, "21")
            XCTAssertEqual(prependAnchors, ["71"])
            XCTAssertFalse(coordinator.isLoadingOlder)
        }
    }

    func testReplyNotificationCancellationAndSupersessionPreservePendingTargetAndHandoffGate() {
        // Test 91 integrated path 1: Cancelled initial notification load (tab switch destroys screen) must not
        // acknowledge ContentView's openingReplyTarget, must keep isReadyForHandoff == false, and must let the
        // recreated screen (or surviving model retry with isLoading restored) finish and acknowledge revision 1.
        do {
            var openingReplyTarget: String? = "older-msg-1"
            let replyOpenRevision = 1
            func acknowledgeRoot(_ revision: Int) {
                guard revision == replyOpenRevision else { return }
                openingReplyTarget = nil
            }

            // First screen instance: initial load cancels mid-flight.
            var coordinator = ChatHistoryLoadCoordinator()
            var tracker = ChatReplyOpenTracker(initialRevision: replyOpenRevision)
            var didLoad = true
            var isLoading = true
            var isReadyForHandoff = false
            var modelReplyTarget: String? = openingReplyTarget

            let gen1 = coordinator.beginPrimaryLoad()
            modelReplyTarget = nil
            let cancelledCleanup = coordinator.finishPrimaryLoad(gen1, completed: false)
            if cancelledCleanup.clearLoading { isLoading = false }
            if cancelledCleanup.markReadyForHandoff { isReadyForHandoff = true }
            if cancelledCleanup.allowInitialLoadRetry {
                didLoad = false
                if modelReplyTarget == nil { modelReplyTarget = openingReplyTarget }
            }
            if let ack = tracker.acknowledgeIfCurrent(
                revision: replyOpenRevision,
                currentRevision: replyOpenRevision,
                hasTarget: openingReplyTarget != nil,
                completed: false
            ) {
                acknowledgeRoot(ack)
            }

            XCTAssertFalse(isLoading)
            XCTAssertFalse(didLoad)
            XCTAssertFalse(isReadyForHandoff, "Cancelled initial load must not unlock handoff sends early")
            XCTAssertEqual(modelReplyTarget, "older-msg-1")
            XCTAssertEqual(openingReplyTarget, "older-msg-1", "Cancelled initial load must not clear root target")

            // Retry path on surviving model restores isLoading = messages.isEmpty before finishing.
            didLoad = true
            let retryGen = coordinator.beginPrimaryLoad()
            let messagesAreEmpty = true
            isLoading = messagesAreEmpty
            XCTAssertTrue(isLoading)
            let retryCleanup = coordinator.finishPrimaryLoad(retryGen, completed: true)
            if retryCleanup.clearLoading { isLoading = false }
            if retryCleanup.markReadyForHandoff { isReadyForHandoff = true }
            XCTAssertFalse(isLoading)
            XCTAssertTrue(isReadyForHandoff)

            // Recreated screen path after tab switch: fresh screen still receives openingReplyTarget and acknowledges
            // once its own load completes.
            var recreatedTracker = ChatReplyOpenTracker(initialRevision: replyOpenRevision)
            let ack = recreatedTracker.acknowledgeIfCurrent(
                revision: replyOpenRevision,
                currentRevision: replyOpenRevision,
                hasTarget: openingReplyTarget != nil,
                completed: true
            )
            XCTAssertEqual(ack, 1)
            if let ack { acknowledgeRoot(ack) }
            XCTAssertNil(openingReplyTarget)
            // Duplicate acknowledgement for the same revision is ignored.
            XCTAssertNil(recreatedTracker.acknowledgeIfCurrent(
                revision: 1,
                currentRevision: 1,
                hasTarget: true,
                completed: true
            ))
        }

        // Test 91 integrated path 2: Warm notification (revision 2) supersedes in-flight cold load (revision 1);
        // stale revision 1 completion cannot clear revision 2's target or flip loading/handoff, while revision 2
        // cancellation preserves target 2 and revision 2 completion unlocks handoff and clears root target.
        do {
            var openingReplyTarget: String? = "older-msg-1"
            var replyOpenRevision = 1
            func acknowledgeRoot(_ revision: Int) {
                guard revision == replyOpenRevision else { return }
                openingReplyTarget = nil
            }

            var coordinator = ChatHistoryLoadCoordinator()
            var tracker = ChatReplyOpenTracker(initialRevision: 1)
            var isLoading = true
            var isReadyForHandoff = false
            var didLoad = true

            let coldGen = coordinator.beginPrimaryLoad()

            // Warm tap arrives before cold load finishes.
            openingReplyTarget = "older-msg-2"
            replyOpenRevision = 2
            XCTAssertTrue(tracker.beginWarmOpen(revision: 2, hasTarget: true))
            let warmGen = coordinator.beginPrimaryLoad()

            // Stale cold load exits first: must not clear isLoading, reset didLoad, mark ready, or acknowledge.
            let staleColdCleanup = coordinator.finishPrimaryLoad(coldGen, completed: false)
            XCTAssertFalse(staleColdCleanup.clearLoading)
            XCTAssertFalse(staleColdCleanup.allowInitialLoadRetry)
            XCTAssertFalse(staleColdCleanup.markReadyForHandoff)
            XCTAssertNil(tracker.acknowledgeIfCurrent(
                revision: 1,
                currentRevision: replyOpenRevision,
                hasTarget: openingReplyTarget != nil,
                completed: true
            ))
            acknowledgeRoot(1) // Even a direct stale root callback must not clear revision 2.
            XCTAssertEqual(openingReplyTarget, "older-msg-2")
            XCTAssertTrue(isLoading)
            XCTAssertFalse(isReadyForHandoff)

            // Warm load cancels (e.g. tab switch before warm load finishes): keeps target 2 and allows cold retry.
            let cancelledWarmCleanup = coordinator.finishPrimaryLoad(warmGen, completed: false)
            XCTAssertTrue(cancelledWarmCleanup.clearLoading)
            XCTAssertTrue(cancelledWarmCleanup.allowInitialLoadRetry)
            XCTAssertFalse(cancelledWarmCleanup.markReadyForHandoff)
            if cancelledWarmCleanup.clearLoading { isLoading = false }
            if cancelledWarmCleanup.allowInitialLoadRetry, !isReadyForHandoff { didLoad = false }
            XCTAssertFalse(didLoad)
            XCTAssertFalse(isReadyForHandoff)
            XCTAssertEqual(openingReplyTarget, "older-msg-2")

            // Fresh load for revision 2 completes genuinely: marks handoff ready and clears root target.
            let finalGen = coordinator.beginPrimaryLoad()
            let finalCleanup = coordinator.finishPrimaryLoad(finalGen, completed: true)
            XCTAssertTrue(finalCleanup.clearLoading)
            XCTAssertFalse(finalCleanup.allowInitialLoadRetry)
            XCTAssertTrue(finalCleanup.markReadyForHandoff)
            if finalCleanup.markReadyForHandoff { isReadyForHandoff = true }
            let ack = tracker.acknowledgeIfCurrent(
                revision: 2,
                currentRevision: replyOpenRevision,
                hasTarget: openingReplyTarget != nil,
                completed: true
            )
            XCTAssertEqual(ack, 2)
            if let ack { acknowledgeRoot(ack) }
            XCTAssertTrue(isReadyForHandoff)
            XCTAssertNil(openingReplyTarget)
        }

        // Test 91 integrated path 3: client == nil (completed: false) must not falsely acknowledge a pending target.
        do {
            var tracker = ChatReplyOpenTracker(initialRevision: 3)
            XCTAssertNil(tracker.acknowledgeIfCurrent(
                revision: 3,
                currentRevision: 3,
                hasTarget: true,
                completed: false
            ))
        }
    }
}
