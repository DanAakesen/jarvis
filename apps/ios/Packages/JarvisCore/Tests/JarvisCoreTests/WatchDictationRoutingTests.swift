import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class WatchDictationRoutingTests: XCTestCase {
    @MainActor private final class Gate<Value> {
        private var blocked: CheckedContinuation<Value, Never>?
        private var observer: CheckedContinuation<CheckedContinuation<Value, Never>, Never>?

        func wait() async -> Value {
            await withCheckedContinuation { continuation in
                if let observer {
                    self.observer = nil
                    observer.resume(returning: continuation)
                } else { blocked = continuation }
            }
        }

        func next() async -> CheckedContinuation<Value, Never> {
            if let blocked { self.blocked = nil; return blocked }
            return await withCheckedContinuation { observer = $0 }
        }
    }

    func testDirectSuccessNeverCallsPhone() async throws {
        var calls: [String] = []
        let text = try await WatchDictationRouting.transcribe(direct: {
            calls.append("direct"); return "Draft only"
        }, phone: {
            calls.append("phone"); return "Wrong route"
        })
        XCTAssertEqual(text, "Draft only")
        XCTAssertEqual(calls, ["direct"])
    }

    func testDirectFailureFallsBackExactlyOnce() async throws {
        var calls: [String] = []
        let text = try await WatchDictationRouting.transcribe(direct: {
            calls.append("direct"); throw WatchFailure.network
        }, phone: {
            calls.append("phone"); return "Phone transcript"
        }, onDirectFailure: { _ in calls.append("failure") })
        XCTAssertEqual(text, "Phone transcript")
        XCTAssertEqual(calls, ["direct", "failure", "phone"])
    }

    func testUnavailableDirectRouteUsesPhoneBeforeTheTranscriptionDeadline() async throws {
        #if canImport(Darwin)
        XCTAssertFalse(WatchDictationRouting.directSessionConfiguration().waitsForConnectivity)
        #endif
        let direct = Gate<Void>()
        let timer = Gate<Void>()
        let phoneStarted = XCTestExpectation(description: "Phone fallback without advancing the direct deadline")
        phoneStarted.assertForOverFulfill = true
        let task = Task {
            try await WatchDictationRouting.transcribe(direct: {
                await direct.wait()
                throw WatchFailure.network
            }, phone: {
                phoneStarted.fulfill()
                return "Phone transcript"
            }, sleep: { _ in await timer.wait() })
        }
        let noRoute = await direct.next()
        let deadline = await timer.next()
        noRoute.resume()
        let outcome = await XCTWaiter.fulfillment(of: [phoneStarted], timeout: 1)
        deadline.resume()
        XCTAssertEqual(outcome, .completed)
        let text = try await task.value
        XCTAssertEqual(text, "Phone transcript")
    }

    func testGatewayTimeoutUsesTimeoutRecoveryInsteadOfNetworkFailure() async {
        XCTAssertEqual(WatchDictationError.forHTTPStatus(504), .timedOut)
        XCTAssertNil(WatchDictationError.forHTTPStatus(503))
        for failure in [WatchFailure.unavailable, .network, .failed] {
            do {
                _ = try await WatchDictationRouting.transcribe(direct: {
                    throw WatchDictationError.timedOut
                }, phone: { throw failure })
                XCTFail("Expected timeout")
            } catch {
                XCTAssertEqual(error as? WatchDictationError, .timedOut)
                XCTAssertEqual((error as? WatchDictationError)?.message,
                               "Transcription timed out. Try again, or tap Write to type.")
            }
        }
    }

    func testActionablePhoneErrorsTakePrecedenceOverDirectTimeout() async {
        for failure in [WatchFailure.signInRequired, .credentialStorage, .dictationSetup, .busy] {
            do {
                _ = try await WatchDictationRouting.transcribe(direct: {
                    throw WatchDictationError.timedOut
                }, phone: { throw failure })
                XCTFail("Expected actionable phone failure")
            } catch {
                XCTAssertEqual(error as? WatchFailure, failure)
            }
        }
    }

    func testPhoneSuccessRecoversFromDirectTimeout() async throws {
        let text = try await WatchDictationRouting.transcribe(direct: {
            throw WatchDictationError.timedOut
        }, phone: { "Phone transcript" })
        XCTAssertEqual(text, "Phone transcript")
    }

    func testFiveDictationsAppendExactlyOneTranscriptEachAfterDirectAndPhoneRecovery() async throws {
        var composer = WatchComposer()
        composer.draft = "Typed"
        var phoneCalls = 0
        for clip in 1...5 {
            let text = try await WatchDictationRouting.transcribe(direct: {
                if clip.isMultiple(of: 2) { throw WatchFailure.network }
                return " \(clip)\n"
            }, phone: {
                phoneCalls += 1
                return "\(clip)"
            })
            composer.appendDictation(text)
        }
        XCTAssertEqual(phoneCalls, 2)
        XCTAssertEqual(composer.draft, "Typed 1 2 3 4 5")
        XCTAssertFalse(composer.sending)
    }

    func testRetryResendsTheFailedRequestWhateverTheDraftSays() {
        let failed = WatchRequest(action: .sendTurn, text: "Call the dentist")
        let unsent = WatchUnsentTurn(messageID: "m1", request: failed)
        var composer = WatchComposer()
        composer.draft = "Something else"
        XCTAssertTrue(composer.beginResend())
        XCTAssertFalse(composer.beginResend())
        composer.finishResend(text: unsent.text, success: true)
        XCTAssertEqual(composer.draft, "Something else")
        XCTAssertFalse(composer.sending)
        // The iPhone only treats a request as a duplicate when id and content match, so the stored request is resent as it is.
        XCTAssertEqual(unsent.request, failed)
        composer.draft = " Call the dentist "
        XCTAssertTrue(composer.beginResend())
        composer.finishResend(text: unsent.text, success: true)
        XCTAssertEqual(composer.draft, "")
    }

    func testDraftEditSavesOnDoneDeletesOnlyTheDraftAndSendsOnce() {
        var composer = WatchComposer()
        composer.draft = "Test Shaun"
        let first = composer.editDraft()!
        XCTAssertEqual(first.text, "Test Shaun")
        XCTAssertTrue(composer.save("Test Sean", from: first))
        XCTAssertEqual(composer.draft, "Test Sean")
        XCTAssertFalse(composer.sending)
        // Cancel is an edit that is never handed back.
        let cancelled = composer.editDraft()!
        XCTAssertEqual(cancelled.text, "Test Sean")
        XCTAssertEqual(composer.draft, "Test Sean")
        XCTAssertTrue(composer.discard(composer.editDraft()!))
        XCTAssertEqual(composer.draft, "")
        XCTAssertNil(composer.editDraft())
        // Nothing from before the delete can bring the words back, even after the same words are written again.
        composer.draft = "Test Sean"
        XCTAssertFalse(composer.save("Old words", from: cancelled))
        XCTAssertFalse(composer.discard(cancelled))

        composer.draft = "New draft"
        let beforeSend = composer.editDraft()!
        XCTAssertEqual(composer.beginSend(), "New draft")
        XCTAssertNil(composer.beginSend())
        XCTAssertNil(composer.editDraft())
        XCTAssertFalse(composer.save("Changed in flight", from: beforeSend))
        XCTAssertFalse(composer.discard(beforeSend))
        composer.finishSend(success: true)
        XCTAssertFalse(composer.save("Late", from: beforeSend))
        XCTAssertEqual(composer.draft, "")
    }

    func testDraftEditFromBeforeSignOutNeverReachesTheNextAccount() {
        var composer = WatchComposer()
        composer.draft = "Call mum"
        let edit = composer.editDraft()!
        composer = WatchComposer()
        composer.draft = "Call mum"
        XCTAssertFalse(composer.save("Changed", from: edit))
        XCTAssertFalse(composer.discard(edit))
        XCTAssertEqual(composer.draft, "Call mum")
    }

    func testDirectNoSpeechDoesNotSendTheSameClipToThePhone() async {
        do {
            _ = try await WatchDictationRouting.transcribe(direct: { " \n" }, phone: {
                XCTFail("A successful request with no words should not replay the audio")
                return "Unexpected"
            })
            XCTFail("Expected a no-speech error")
        } catch { XCTAssertEqual(error as? WatchDictationError, .noSpeech) }
    }

    func testPhoneNoSpeechIsReportedRatherThanTheEarlierDirectTimeout() async {
        do {
            _ = try await WatchDictationRouting.transcribe(direct: {
                throw WatchDictationError.timedOut
            }, phone: { "" })
            XCTFail("Expected a no-speech error")
        } catch { XCTAssertEqual(error as? WatchDictationError, .noSpeech) }
    }

    func testStalledDirectRequestLeavesTimeForPhoneWithoutWaitingForCancellation() async throws {
        let direct = Gate<String>()
        let timer = Gate<Void>()
        var timerDuration: Duration?
        var phoneCalls = 0
        var directCancelled = false
        var directFinished: CheckedContinuation<Void, Never>?
        let task = Task {
            try await WatchDictationRouting.transcribe(direct: {
                let result = await direct.wait()
                directCancelled = Task.isCancelled
                directFinished?.resume()
                directFinished = nil
                return result
            }, phone: {
                phoneCalls += 1
                return "Phone transcript"
            }, sleep: { duration in
                timerDuration = duration
                await timer.wait()
            })
        }
        let directWait = await direct.next()
        let timerWait = await timer.next()
        XCTAssertEqual(timerDuration, .seconds(WatchDictationDeadline.directSeconds))
        XCTAssertGreaterThan(WatchDictationDeadline.directSeconds, 30 + 20)
        timerWait.resume()
        let text = try await task.value
        XCTAssertEqual(text, "Phone transcript")
        XCTAssertEqual(phoneCalls, 1)
        await withCheckedContinuation { directFinished = $0; directWait.resume(returning: "Stale transcript") }
        XCTAssertTrue(directCancelled)
        XCTAssertEqual(phoneCalls, 1)
    }

    func testDirectResultReceivedBeforeDeadlineDoesNotStartPhoneTranscription() async throws {
        let direct = Gate<String>()
        let timer = Gate<Void>()
        let task = Task {
            try await WatchDictationRouting.transcribe(direct: {
                await direct.wait()
            }, phone: {
                XCTFail("A completed direct lookup must not be repeated on the phone")
                return "Duplicate transcript"
            }, sleep: { duration in
                XCTAssertGreaterThan(duration, .seconds(50))
                await timer.wait()
            })
        }
        let directWait = await direct.next()
        let timerWait = await timer.next()
        directWait.resume(returning: "Watch transcript")
        let text = try await task.value
        XCTAssertEqual(text, "Watch transcript")
        timerWait.resume()
    }

    func testCancellationDuringStalledDirectDoesNotStartPhoneFallback() async {
        let direct = Gate<String>()
        let timer = Gate<Void>()
        var phoneCalls = 0
        let task = Task {
            try await WatchDictationRouting.transcribe(direct: {
                await direct.wait()
            }, phone: {
                phoneCalls += 1
                return "Unexpected"
            }, sleep: { _ in await timer.wait() })
        }
        let directWait = await direct.next()
        let timerWait = await timer.next()
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(phoneCalls, 0)
        directWait.resume(returning: "Stale")
        timerWait.resume()
    }

    func testCancellationBeforeDirectRaceStartsDoesNotLaunchWork() async {
        let race = DirectRace()
        var directCalls = 0
        var timerCalls = 0
        race.finish(.failure(CancellationError()))
        do {
            let _: String = try await withCheckedThrowingContinuation { continuation in
                race.start(continuation: continuation, direct: {
                    directCalls += 1
                    return "Unexpected"
                }, sleep: { _ in timerCalls += 1 })
            }
            XCTFail("Expected cancellation")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(directCalls, 0)
        XCTAssertEqual(timerCalls, 0)
    }

    func testPhoneCancellationTakesPrecedenceOverDirectTimeout() async {
        do {
            _ = try await WatchDictationRouting.transcribe(direct: {
                throw WatchDictationError.timedOut
            }, phone: { throw CancellationError() })
            XCTFail("Expected cancellation")
        } catch { XCTAssertTrue(error is CancellationError) }
    }

    func testMissingCredentialUsesPhoneWithoutClaimingSignedOut() async throws {
        let text = try await WatchDictationRouting.transcribe(direct: nil, phone: { "Phone transcript" })
        XCTAssertEqual(text, "Phone transcript")
        do {
            _ = try await WatchDictationRouting.transcribe(direct: nil, phone: { throw WatchFailure.unavailable })
            XCTFail("Expected setup guidance")
        } catch {
            XCTAssertEqual(error as? WatchFailure, .dictationSetup)
        }
    }

    func testPhoneAuthenticationFailureTakesPrecedenceOverDirectNetworkFailure() async {
        do {
            _ = try await WatchDictationRouting.transcribe(direct: { throw WatchFailure.network },
                                                           phone: { throw WatchFailure.signInRequired })
            XCTFail("Expected authentication guidance")
        } catch { XCTAssertEqual(error as? WatchFailure, .signInRequired) }
    }

    func testUnavailablePhonePreservesMeaningfulDirectError() async {
        for failure in [WatchFailure.network, .signInRequired, .credentialStorage] {
            do {
                _ = try await WatchDictationRouting.transcribe(direct: { throw failure },
                                                               phone: { throw WatchFailure.unavailable })
                XCTFail("Expected direct error")
            } catch { XCTAssertEqual(error as? WatchFailure, failure) }
        }
    }

    func testTransientPhoneLossDoesNotCancelDirectTranscription() async throws {
        var reachable = true
        var phoneCalls = 0
        let text = try await WatchDictationRouting.transcribe(direct: {
            reachable = false
            await Task.yield()
            try Task.checkCancellation()
            reachable = true
            return "Retained recording"
        }, phone: {
            phoneCalls += 1
            throw WatchFailure.unavailable
        })
        XCTAssertEqual(text, "Retained recording")
        XCTAssertTrue(reachable)
        XCTAssertEqual(phoneCalls, 0)
    }

    func testCancellationNeverFallsBackOrReportsAuthentication() async {
        for failure: Error in [CancellationError(), URLError(.cancelled)] {
            var phoneCalls = 0
            var reportedFailures = 0
            do {
                _ = try await WatchDictationRouting.transcribe(direct: { throw failure }, phone: {
                    phoneCalls += 1
                    return "Must not run"
                }, onDirectFailure: { _ in reportedFailures += 1 })
                XCTFail("Expected cancellation")
            } catch { XCTAssertTrue(error is CancellationError) }
            XCTAssertEqual(phoneCalls, 0)
            XCTAssertEqual(reportedFailures, 0)
        }
    }

    func testAlreadyCancelledOperationDoesNotStartEitherTransport() async {
        var calls = 0
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await WatchDictationRouting.transcribe(direct: {
                calls += 1; return "Must not run"
            }, phone: {
                calls += 1; return "Must not run"
            })
        }
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(calls, 0)
    }

    func testLateDirectResultAfterCancellationIsDiscarded() async {
        var phoneCalls = 0
        var task: Task<String, Error>!
        let response: CheckedContinuation<String, Never> = await withCheckedContinuation { ready in
            task = Task {
                try await WatchDictationRouting.transcribe(direct: {
                    await withCheckedContinuation { ready.resume(returning: $0) }
                }, phone: {
                    phoneCalls += 1
                    return "Must not run"
                })
            }
        }
        task.cancel()
        response.resume(returning: "Stale transcript")
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(phoneCalls, 0)
    }

    func testLatePhoneResultAfterCancellationIsDiscarded() async {
        var task: Task<String, Error>!
        let response: CheckedContinuation<String, Never> = await withCheckedContinuation { ready in
            task = Task {
                try await WatchDictationRouting.transcribe(direct: nil, phone: {
                    await withCheckedContinuation { ready.resume(returning: $0) }
                })
            }
        }
        task.cancel()
        response.resume(returning: "Stale transcript")
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch { XCTAssertTrue(error is CancellationError) }
    }
}
