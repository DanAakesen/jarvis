import XCTest
@testable import JarvisCore

final class VoiceCaptionTests: XCTestCase {
    func testUserDeltasDecodeAndAccumulateUntilFinalTranscript() {
        var captions = VoiceCaptions()
        let first = VoiceServerMessage.decode(
            #"{"type":"jarvis.voice.input_transcript.delta","itemId":"user-1","delta":"Hello ","eventId":"input-1"}"#
        )
        XCTAssertEqual(first, .transcriptionDelta(delta: "Hello ", itemID: "user-1", eventID: "input-1"))
        captions.receive(first)
        captions.receive(.transcriptionDelta(delta: "there", itemID: "user-1", eventID: "input-2"))
        XCTAssertEqual(captions.user, "Hello there")

        captions.receive(.transcriptionCompleted(transcript: "Hello there!", itemID: "user-1"))
        XCTAssertEqual(captions.user, "Hello there!")
        captions.receive(.transcriptionDelta(delta: "Next turn", itemID: "user-2", eventID: "input-3"))
        XCTAssertEqual(captions.user, "Next turn")
    }

    func testCaptionTimelinePreservesEverySpeakerAndResponseAcrossOverlap() {
        var captions = VoiceCaptions()
        let chunk = String(repeating: "A", count: 3_000)
        captions.receive(.transcriptionDelta(delta: chunk, itemID: "user", eventID: "user-1"))
        captions.receive(.transcriptionDelta(delta: chunk, itemID: "user", eventID: "user-2"))
        captions.receive(.responseCreated(responseID: "one", delegationID: "delegation-1"))
        for _ in 0..<4 {
            captions.receive(.assistantTranscriptDelta(
                delta: chunk,
                responseID: "one",
                eventID: UUID().uuidString
            ))
        }
        XCTAssertEqual(captions.user, chunk + chunk)
        XCTAssertEqual(captions.assistant, String(repeating: chunk, count: 4))

        captions.receive(.transcriptionDelta(
            delta: "Next turn",
            itemID: "user-next",
            eventID: "user-next-1"
        ))
        captions.receive(.responseCreated(responseID: "two", delegationID: "delegation-2"))
        captions.receive(.assistantTranscriptDelta(
            delta: "New reply",
            responseID: "two",
            eventID: "reply-2"
        ))

        XCTAssertEqual(captions.user, "Next turn")
        XCTAssertEqual(captions.assistant, "New reply")
        XCTAssertEqual(captions.entries.map(\.speaker), [.dan, .jarvis, .dan, .jarvis])
        XCTAssertEqual(captions.entries.map(\.id), ["user", "one", "user-next", "two"])
        XCTAssertEqual(captions.entries[1].text, String(repeating: chunk, count: 4))
    }

    func testLateAndDuplicateAssistantDeltasKeepTheOriginalEntryAndSpeaker() {
        var captions = VoiceCaptions()
        captions.receive(.transcriptionDelta(
            delta: "Please try again",
            itemID: "user-1",
            eventID: "input-1"
        ))
        captions.receive(.responseCreated(responseID: "response-1", delegationID: "delegation-1"))
        captions.receive(.assistantTranscriptDelta(
            delta: "I could not save it. ",
            responseID: "response-1",
            eventID: "assistant-1"
        ))
        captions.receive(.transcriptionDelta(
            delta: "Correct it",
            itemID: "user-2",
            eventID: "input-2"
        ))
        captions.receive(.assistantTranscriptDelta(
            delta: "Try once more.",
            responseID: "response-1",
            eventID: "assistant-2"
        ))
        captions.receive(.assistantTranscriptDelta(
            delta: "Try once more.",
            responseID: "response-1",
            eventID: "assistant-2"
        ))

        XCTAssertEqual(captions.entries.map(\.id), ["user-1", "response-1", "user-2"])
        XCTAssertEqual(captions.entries.map(\.speaker), [.dan, .jarvis, .dan])
        XCTAssertEqual(captions.entries[1].text, "I could not save it. Try once more.")
    }

    func testVoiceProtocolDecodeRetainsResponseAndDeltaIdentity() {
        let started = VoiceServerMessage.decode(
            #"{"type":"jarvis.voice.response.started","responseId":"voice_1","delegationId":"delegate-1"}"#
        )
        XCTAssertEqual(started, .responseCreated(responseID: "voice_1", delegationID: "delegate-1"))

        let transcript = VoiceServerMessage.decode(
            #"{"type":"jarvis.voice.output_transcript.delta","responseId":"voice_1","delta":"Exact","eventId":"output-1"}"#
        )
        XCTAssertEqual(
            transcript,
            .assistantTranscriptDelta(delta: "Exact", responseID: "voice_1", eventID: "output-1")
        )

        let completed = VoiceServerMessage.decode(
            #"{"type":"jarvis.voice.response.completed","responseId":"voice_1"}"#
        )
        XCTAssertEqual(completed, .responseDone(responseID: "voice_1"))
    }

    func testWatchUserDeltaEventRoundTrips() throws {
        let event = WatchEvent(.voiceUserTranscriptDelta, requestID: UUID(), text: "Hello ", responseID: "user-1")
        let decoded = try JSONDecoder().decode(WatchEvent.self, from: JSONEncoder().encode(event))
        XCTAssertEqual(decoded.deliveryID, event.deliveryID)
        XCTAssertEqual(decoded.version, 2)
        XCTAssertEqual(decoded.kind, .voiceUserTranscriptDelta)
        XCTAssertEqual(decoded.text, "Hello ")
        XCTAssertEqual(decoded.responseID, "user-1")
    }

    func testWatchVoiceChunksPreserveLongUnicodeTextWithinWireLimit() throws {
        let text = String(repeating: "🏋️‍♀️\n\"\\", count: 4_000)
        let chunks = WatchLimits.voiceTextChunks(text)
        XCTAssertGreaterThan(chunks.count, 1)
        XCTAssertEqual(chunks.joined(), text)
        for chunk in chunks {
            XCTAssertLessThanOrEqual(chunk.utf8.count, 4_000)
            let event = WatchEvent(.voiceUserTranscriptDelta, requestID: UUID(), text: chunk, responseID: "user-1")
            XCTAssertLessThan(try WatchCodec.encode(WatchWire.event(event)).count, WatchLimits.wireBytes)
        }
        XCTAssertEqual(WatchLimits.voiceTextChunks(""), [""])
    }

    func testWatchHistoryUsesExplicitRolesWithoutOwnerGuessing() throws {
        let value = WatchHistoryMessage(id: "42", role: .jarvis, text: "Jarvis owns this reply.")
        let decoded = try JSONDecoder().decode(
            WatchHistoryMessage.self,
            from: JSONEncoder().encode(value)
        )
        XCTAssertEqual(decoded.role, .jarvis)
        XCTAssertEqual(decoded.text, "Jarvis owns this reply.")
    }

    func testAMessageOfFilesAloneReadsAsTheirNamesOnTheWatch() throws {
        func watchText(_ text: String) throws -> String {
            let raw = """
            {"id":"1","sessionId":"9","channel":"voice","language":"en","role":"dan","text":"\(text)","model":null,
             "interrupted":false,"voiceMinutes":null,"at":"2026-11-20T12:00:00.000Z","toolCalls":[],"blocks":[],
             "attachments":[{"id":"a","name":"Plan.pdf","contentType":"application/pdf","size":1},
                            {"id":"b","name":"Photo.jpg","contentType":"image/jpeg","size":1}]}
            """
            return WatchHistoryMessage(history: try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(raw.utf8))).text
        }
        XCTAssertEqual(try watchText(""), "Plan.pdf\nPhoto.jpg")
        XCTAssertEqual(try watchText("Look at these"), "Look at these")
    }

    func testRestoredWatchHistoryUsesMessageOrderWhenTimestampsTie() throws {
        func message(id: String, role: ConversationRole) throws -> ChatHistoryMessage {
            let raw = """
            {"id":"\(id)","sessionId":"9","channel":"voice","language":"en",
             "role":"\(role.rawValue)","text":"\(id)","model":null,"interrupted":false,
             "voiceMinutes":null,"at":"2026-11-20T12:00:00.000Z",
             "toolCalls":[],"attachments":[],"blocks":[]}
            """
            return try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(raw.utf8))
        }

        let messages = try [
            message(id: "104", role: .jarvis),
            message(id: "102", role: .jarvis),
            message(id: "101", role: .dan),
            message(id: "103", role: .dan),
        ]
        XCTAssertEqual(
            ChatHistoryOrdering.ordered(messages).map(\.id),
            ["101", "102", "103", "104"]
        )
    }

    func testCompactCaptionDisplayRecedesEarlierLinesToAtMostOnePreviousEntry() {
        let empty = VoiceCaptionDisplay.compact(from: [])
        XCTAssertNil(empty.previous)
        XCTAssertNil(empty.current)
        XCTAssertEqual(empty.hiddenEarlierCount, 0)
        XCTAssertFalse(empty.hasEarlierHistory)

        let single = VoiceCaptionDisplay.compact(from: [
            VoiceCaptionEntry(id: "1", speaker: .jarvis, text: "Current reply"),
        ])
        XCTAssertNil(single.previous)
        XCTAssertEqual(single.current?.id, "1")
        XCTAssertFalse(single.hasEarlierHistory)

        let pair = VoiceCaptionDisplay.compact(from: [
            VoiceCaptionEntry(id: "1", speaker: .dan, text: "First question"),
            VoiceCaptionEntry(id: "2", speaker: .jarvis, text: "Current reply"),
        ])
        XCTAssertEqual(pair.previous?.id, "1")
        XCTAssertEqual(pair.current?.id, "2")
        XCTAssertFalse(pair.hasEarlierHistory)

        let long = VoiceCaptionDisplay.compact(from: [
            VoiceCaptionEntry(id: "1", speaker: .dan, text: "First question"),
            VoiceCaptionEntry(id: "2", speaker: .jarvis, text: "First reply"),
            VoiceCaptionEntry(id: "3", speaker: .dan, text: "Follow-up question"),
            VoiceCaptionEntry(id: "4", speaker: .jarvis, text: "Current reply"),
            VoiceCaptionEntry(id: "5", speaker: .jarvis, text: "   "),
        ])
        XCTAssertEqual(long.previous?.id, "3")
        XCTAssertEqual(long.current?.id, "4")
        XCTAssertEqual(long.hiddenEarlierCount, 2)
        XCTAssertTrue(long.hasEarlierHistory)
    }

    func testCompactCaptionFollowTracksGrowingSingleEntryAndRespectsManualScroll() {
        var follow = VoiceCaptionCompactFollow()
        let start = VoiceCaptionEntry(id: "reply-1", speaker: .jarvis, text: "Checking the evening wind.")
        XCTAssertTrue(follow.captionChanged(to: start))
        XCTAssertTrue(follow.shouldFollow)

        // Repeated identical entry does not trigger redundant scroll calls.
        XCTAssertFalse(follow.captionChanged(to: start))

        // Same entry growing multiline keeps following the live tail.
        let grown = VoiceCaptionEntry(
            id: "reply-1",
            speaker: .jarvis,
            text: "Checking the evening wind. Gusts rise along the harbour around eight."
        )
        XCTAssertTrue(follow.captionChanged(to: grown))
        XCTAssertTrue(follow.shouldFollow)

        // Growing viewport content while pinned requests realignment to the bottom.
        let beforeGrow = ChatFollowState.Viewport(offset: 0, top: 0, bottom: 0)
        let afterGrow = ChatFollowState.Viewport(offset: 0, top: 0, bottom: 90)
        XCTAssertTrue(follow.viewportChanged(from: beforeGrow, to: afterGrow))
        XCTAssertTrue(follow.shouldFollow)

        // User scrolls up manually to read the start of the long caption: follow pauses.
        let atBottom = ChatFollowState.Viewport(offset: 90, top: 0, bottom: 90)
        let scrolledUp = ChatFollowState.Viewport(offset: 10, top: 0, bottom: 90)
        _ = follow.scrollPhaseChanged(.dragging)
        _ = follow.viewportChanged(from: atBottom, to: scrolledUp)
        _ = follow.scrollPhaseChanged(.idle)
        XCTAssertFalse(follow.shouldFollow)

        // Further streaming on the same entry does not yank the user back to the bottom.
        let grownMore = VoiceCaptionEntry(
            id: "reply-1",
            speaker: .jarvis,
            text: grown.text + " Latest streamed line stays at the bottom."
        )
        XCTAssertFalse(follow.captionChanged(to: grownMore))
        XCTAssertFalse(follow.shouldFollow)

        // A new caption entry resets compact following to the new live line.
        let next = VoiceCaptionEntry(id: "reply-2", speaker: .jarvis, text: "Next spoken turn.")
        XCTAssertTrue(follow.captionChanged(to: next))
        XCTAssertTrue(follow.shouldFollow)

        // Collapsing from expanded history back to compact resumes live-tail following.
        _ = follow.scrollPhaseChanged(.dragging)
        _ = follow.viewportChanged(from: atBottom, to: scrolledUp)
        _ = follow.scrollPhaseChanged(.idle)
        XCTAssertFalse(follow.shouldFollow)
        follow.resumedCompactMode()
        XCTAssertTrue(follow.shouldFollow)
    }

    func testShortCaptionTopPaddingCentersShortLinesAndDropsToZeroOnOverflow() {
        // Short two-line caption inside a 322 pt compact area (like build 210 capture163) gets optical vertical padding
        // so it no longer leaves a large empty band above the bottom controls, while leaving >= contentHeight below.
        let shortPadding = VoiceCaptionLayout.shortCaptionTopPadding(
            availableHeight: 322, headerHeight: 20, contentHeight: 48, lineSpacing: 6
        )
        XCTAssertEqual(shortPadding, (322 - 74) * VoiceCaptionLayout.shortCaptionCenterRatio, accuracy: 0.001)
        XCTAssertGreaterThanOrEqual(322 - shortPadding - 20 - 6, 48)

        // Overflowing streamed caption or AccessibilityL text drops padding straight to 0 without oscillation.
        XCTAssertEqual(
            VoiceCaptionLayout.shortCaptionTopPadding(
                availableHeight: 322, headerHeight: 20, contentHeight: 572, lineSpacing: 6
            ),
            0
        )
        XCTAssertEqual(
            VoiceCaptionLayout.shortCaptionTopPadding(
                availableHeight: 110, headerHeight: 34, contentHeight: 90, lineSpacing: 6
            ),
            0
        )
        // Missing header does not add stray line spacing.
        XCTAssertEqual(
            VoiceCaptionLayout.shortCaptionTopPadding(
                availableHeight: 200, headerHeight: 0, contentHeight: 50, lineSpacing: 6
            ),
            150 * VoiceCaptionLayout.shortCaptionCenterRatio,
            accuracy: 0.001
        )
    }

    // MARK: Live 1.2

    private func said(
        _ speaker: ConversationRole, _ delta: String, _ startMs: Double, _ endMs: Double, id: String? = nil
    ) -> LiveTranscriptFragment {
        .init(speaker: speaker, delta: delta, eventID: id, startMs: startMs, endMs: endMs)
    }

    private func lines(_ live: LiveCaptions) -> [String] {
        live.captions.entries.map { "\($0.speaker == .dan ? "Dan" : "Jarvis"): \($0.text)" }
    }

    func testLiveDecodesOnlyTranscriptEvents() {
        let spoken = #"{"type":"session.input_transcript.delta","event_id":"e1","delta":"Hi","start_ms":10,"end_ms":20}"#
        XCTAssertEqual(LiveTranscriptFragment.decode(Data(spoken.utf8)), said(.dan, "Hi", 10, 20, id: "e1"))
        // Unreadable optional fields do not cost the words.
        let reply = #"{"type":"session.output_transcript.delta","delta":"Hello","start_ms":"soon"}"#
        XCTAssertEqual(
            LiveTranscriptFragment.decode(Data(reply.utf8)), LiveTranscriptFragment(speaker: .jarvis, delta: "Hello"))
        for other in [
            #"{"type":"session.delegation.created","delta":"Hi"}"#,
            #"{"type":"session.output_transcript.delta","delta":""}"#,
            #"{"type":"session.output_transcript.delta"}"#,
            "not json",
            #"{"type":"session.output_transcript.delta","delta":"\#(String(repeating: "a", count: 70_000))"}"#,
        ] {
            XCTAssertNil(LiveTranscriptFragment.decode(Data(other.utf8)))
        }
    }

    func testLiveCaptionsKeepASpeakersTurnTogetherThroughOverlapAndLateWords() {
        var live = LiveCaptions()
        XCTAssertTrue(live.receive(said(.dan, " What is", 1_000, 1_400, id: "1")))
        XCTAssertTrue(live.receive(said(.jarvis, " Mm", 1_300, 1_500, id: "2")))
        XCTAssertTrue(live.receive(said(.dan, " the time?", 1_450, 1_900, id: "3")))
        XCTAssertFalse(live.receive(said(.dan, " the time?", 1_450, 1_900, id: "3")), "a repeated event adds nothing")
        XCTAssertTrue(live.receive(said(.jarvis, " It is six.", 2_600, 3_400, id: "4")))
        // His last word lands after the reply started.
        XCTAssertTrue(live.receive(said(.dan, " Please", 1_950, 2_200, id: "5")))
        XCTAssertEqual(lines(live), ["Dan: What is the time? Please", "Jarvis: Mm", "Jarvis: It is six."])
    }

    func testLiveCaptionsStartANewEntryForANewTurn() {
        var live = LiveCaptions()
        live.receive(said(.dan, "Hi", 0, 300))
        live.receive(said(.jarvis, "Hello, Dan.", 800, 1_600))
        live.receive(said(.dan, "Hello", 2_400, 2_700))
        live.receive(said(.jarvis, "Hello again, Dan.", 3_100, 3_900))
        live.receive(said(.jarvis, " Anything else?", 6_500, 7_000))
        XCTAssertFalse(live.receive(said(.jarvis, " ", 9_500, 9_600)), "silence alone opens no entry")
        XCTAssertEqual(lines(live), [
            "Dan: Hi", "Jarvis: Hello, Dan.", "Dan: Hello", "Jarvis: Hello again, Dan.", "Jarvis: Anything else?",
        ])
    }

    func testLiveCaptionsShowATypedTurnOnceAndItsSpokenReplyAfterIt() {
        var live = LiveCaptions()
        live.receive(said(.jarvis, "Morning.", 0, 500))
        XCTAssertTrue(live.typed("Hi", messageID: "m1"))
        XCTAssertFalse(live.typed("Hi", messageID: "m1"))
        live.receive(said(.jarvis, "Hello, Dan.", 4_000, 4_800))
        XCTAssertTrue(live.typed("Hi", messageID: "m2"))
        live.receive(said(.jarvis, "Hello again.", 5_600, 6_200))
        XCTAssertEqual(lines(live), [
            "Jarvis: Morning.", "Dan: Hi", "Jarvis: Hello, Dan.", "Dan: Hi", "Jarvis: Hello again.",
        ])
    }
}
