import Foundation
import XCTest
@testable import JarvisCore

final class JarvisProactiveWakesTests: XCTestCase {
    func testWakesDecodeWithUnknownCodesAsNeutralLinesAndABadRowLeftOut() throws {
        let body = #"{"wakes":["#
            + #"{"id":"w2","at":"2026-12-13T08:05:00.000Z","trigger":"calendar_change","eventCount":3,"outcomes":["#
            + #"{"code":"running","line":"Still working","count":1},"#
            + #"{"code":"quiet","line":"Nothing worth telling you","count":2,"reason":"duplicate"},"#
            + #"{"code":"teleported","line":"Moved a meeting to the moon","count":1},"#
            + #"{"code":"calendar","line":"","count":1}],"messages":[{"id":"m1","text":"Your 9:00 moved."}]},"#
            + #"{"id":"bad"},"#
            + #"{"id":"w1","at":"2026-12-13T07:00:00Z","trigger":"morning","eventCount":0,"outcomes":[],"messages":[]}"#
            + #"]}"#
        let envelope = try JSONDecoder().decode(WakesEnvelope.self, from: Data(body.utf8))
        let wakes = envelope.wakes.elements
        XCTAssertEqual(wakes.map(\.id), ["w2", "w1"])

        let wake = wakes[0]
        XCTAssertTrue(wake.isRunning)
        XCTAssertEqual(wake.triggerTitle, "Calendar change")
        XCTAssertEqual(wake.outcomes.map(\.kind), [.running, .quiet, .other, .done])
        XCTAssertEqual(wake.outcomes.map { JarvisProactiveWake.text(for: $0) },
                       ["Still working", "Nothing worth telling you ×2", "Moved a meeting to the moon", "calendar"])
        XCTAssertEqual(wake.outcomes[1].reason, "duplicate")
        XCTAssertEqual(wake.messages.first?.text, "Your 9:00 moved.")
        XCTAssertNotNil(wake.date)

        XCTAssertFalse(wakes[1].isRunning)
        XCTAssertEqual(wakes[1].triggerTitle, "Morning")
    }

    func testOpeningProactiveSettingsProducesNoAutomaticSaveWhenOffOrPaused() {
        let sources = JarvisProactiveSourceID.allCases.map {
            JarvisProactiveToggle(id: $0, enabled: $0 != .x && $0 != .location)
        }
        let config = JarvisProactiveConfig(
            paused: true,
            monthlyBudgetDkk: 50,
            backgroundTurnsPerDay: 12,
            sources: sources,
            newsFeeds: [],
            brainInstructions: nil
        )
        var editor = JarvisProactiveSettingsEditor(settings: config)
        XCTAssertFalse(editor.isDirty)
        XCTAssertFalse(editor.canConfirm)
        XCTAssertNil(editor.beginSave(), "Opening Proactive Settings must never produce an automatic PATCH")
        XCTAssertEqual(editor.state, .idle)

        // Reloading with newer server revision still emits no save when untouched.
        let reloaded = JarvisProactiveConfig(
            paused: true,
            monthlyBudgetDkk: 50,
            backgroundTurnsPerDay: 12,
            sources: sources,
            revision: String(repeating: "b", count: 64)
        )
        editor.rebase(onto: reloaded)
        XCTAssertFalse(editor.isDirty)
        XCTAssertNil(editor.beginSave())
    }

    func testEditorSaveSucceededRebasesOnlyEditsAfterSentSnapshot() throws {
        let rev1 = String(repeating: "1", count: 64)
        let rev2 = String(repeating: "2", count: 64)
        let initial = makeConfig(revision: rev1, enabledSources: [])
        var editor = JarvisProactiveSettingsEditor(settings: initial)

        // Toggle A (x = true) and start save #1.
        setSource(&editor.draft, .x, enabled: true)
        let firstPatch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(firstPatch.expectedRevision, rev1)
        XCTAssertEqual(firstPatch.sources?.first { $0.id == .x }?.enabled, true)

        // While save #1 is in flight, flip A back to false and turn B (news) on.
        setSource(&editor.draft, .x, enabled: false)
        setSource(&editor.draft, .news, enabled: true)

        // Server responds to save #1 with A = true, B = false at rev2.
        let afterFirst = makeConfig(revision: rev2, enabledSources: [.x])
        editor.saveSucceeded(afterFirst)

        XCTAssertEqual(editor.saved.revision, rev2)
        XCTAssertEqual(editor.state, .idle)
        XCTAssertTrue(editor.isDirty)
        XCTAssertEqual(editor.draft.sources.first { $0.id == .x }?.enabled, false)
        XCTAssertEqual(editor.draft.sources.first { $0.id == .news }?.enabled, true)

        let secondPatch = try XCTUnwrap(editor.beginSave())
        XCTAssertEqual(secondPatch.expectedRevision, rev2)
        XCTAssertEqual(secondPatch.sources?.first { $0.id == .x }?.enabled, false)
        XCTAssertEqual(secondPatch.sources?.first { $0.id == .news }?.enabled, true)
    }

    @MainActor
    func testLateEditDuringInFlightSaveSurvivesFlushAndDrainsWithNewRevision() async throws {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        XCTAssertEqual(model.editor?.saved.revision, rev1)
        let initialCount = await server.patches.count
        XCTAssertEqual(initialCount, 0)

        await server.hold()
        // Toggle A (x) and start save #1.
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await server.waitForSave(1)

        // While save #1 is in flight, toggle B (news) and leave Proactive (flush).
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()

        // Immediately reopening Proactive > Settings must show the live local edits, not stale rev1.
        await model.load(force: false)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)
        XCTAssertTrue(model.isSaving)

        await server.release()
        await model.settle()

        let patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[0].expectedRevision, rev1)
        XCTAssertEqual(patches[0].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["x=true"])
        let rev2 = await server.revisionHistory[1]
        let rev3 = await server.revisionHistory[2]
        XCTAssertEqual(patches[1].expectedRevision, rev2)
        XCTAssertEqual(patches[1].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["news=true"])

        XCTAssertEqual(model.editor?.saved.revision, rev3)
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.editor?.isDirty, false)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)
    }

    @MainActor
    func testStaleReloadStartedBeforeSaveIsDiscarded() async {
        let rev1 = String(repeating: "a", count: 64)
        let staleConfig = makeConfig(revision: rev1, enabledSources: [])
        let server = FakeProactiveSettingsServer(config: staleConfig)
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        let staleTicket = model.beginRead()

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        let latestRevision = model.editor?.saved.revision
        XCTAssertNotEqual(latestRevision, rev1)

        // Late read from before the save must be rejected.
        let accepted = model.receiveSettings(staleConfig, since: staleTicket)
        XCTAssertFalse(accepted)
        XCTAssertEqual(model.editor?.saved.revision, latestRevision)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
    }

    @MainActor
    func testRejectedSaveDoesNotRetryInfinitelyAndRecoversOnExplicitRetry() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let failures = ErrorBox()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in },
            onFailure: { failures.append($0) }
        )

        await model.load()
        await server.failNextSave(JarvisClientError.httpStatus(400))

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        var patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 1, "Rejected save must not auto-retry")
        XCTAssertEqual(model.editor?.state, .failed(.failed))
        XCTAssertEqual(model.editor?.canRetry, true)
        XCTAssertEqual(failures.errors.count, 1)

        // Leaving/switching tabs must not retry a rejected save.
        model.flush()
        await model.settle()
        patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 1)

        // Explicit user retry sends once and succeeds.
        model.retry()
        await model.settle()
        patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 2)
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
    }

    @MainActor
    func testConflictRebasesOntoLatestRevisionAndRetriesOnceOnExplicitAction() async {
        let rev1 = String(repeating: "a", count: 64)
        let revOther = String(repeating: "c", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        // Another device updated monthly budget to 80 at revOther.
        await server.setServerConfig(makeConfig(revision: revOther, monthlyBudgetDkk: 80, enabledSources: []))

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        var patches = await server.patches
        XCTAssertEqual(patches.count, 1)
        XCTAssertEqual(model.editor?.state, .failed(.conflict))
        XCTAssertEqual(model.editor?.saved.revision, revOther)
        XCTAssertEqual(model.draft?.budget, 80)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)

        model.retry()
        await model.settle()
        patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[1].expectedRevision, revOther)
        XCTAssertNil(patches[1].monthlyBudgetDkk)
        XCTAssertEqual(patches[1].sources?.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.editor?.state, .saved)
    }

    @MainActor
    func testForbiddenAndSignInErrorsLockReadOnlyAndSurfaceWithoutSwallowing() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let captured = ErrorBox()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in },
            onFailure: { captured.append($0) }
        )

        await model.load()
        await server.failNextSave(JarvisClientError.notOwner)
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await model.settle()

        XCTAssertTrue(model.readOnly)
        XCTAssertEqual(model.accessFailure, .forbidden)
        XCTAssertFalse(model.canEdit)
        XCTAssertEqual(captured.errors.count, 1)

        // Further edits and retries are blocked while read-only.
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.retry()
        await model.settle()
        let patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 1)

        // Sign-in required on initial load surfaces cleanly without hiding X path.
        let signInErrors = ErrorBox()
        let signInModel = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { throw JarvisClientError.signInRequired },
            saveSettings: { _ in throw JarvisClientError.signInRequired },
            sleep: { _ in },
            onFailure: { signInErrors.append($0) }
        )
        await signInModel.load()
        XCTAssertTrue(signInModel.readOnly)
        XCTAssertEqual(signInModel.accessFailure, .signInRequired)
        XCTAssertEqual(signInModel.loadState, .failed(.signInRequired))
        XCTAssertEqual(signInErrors.errors.count, 1)
    }

    @MainActor
    func testOpeningAndLeavingWithoutEditsNeverWrites() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        model.flush()
        await model.settle()

        let patches = await server.patches
        XCTAssertTrue(patches.isEmpty)
        XCTAssertEqual(model.editor?.state, .idle)
    }

    @MainActor
    func testLateEditAndFlushDuringPostSaveCallbackDrainsOnceWithNewRevisionAndDoesNotRetryFailure() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let callbackGate = AsyncGate()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in },
            onSettingsChanged: { await callbackGate.enter() }
        )

        await model.load()
        await callbackGate.hold()

        // Toggle A (x) and flush; save A completes and drain() suspends inside onSettingsChanged.
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await callbackGate.waitForEntry(1)

        // While onSettingsChanged is held, toggle B (news) and switch tabs / leave (flush).
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()
        await model.load(force: false)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .x }?.enabled, true)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)

        await callbackGate.release()
        await model.settle()

        var patches = await server.patches
        let rev2 = await server.revisionHistory[1]
        let rev3 = await server.revisionHistory[2]
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[0].expectedRevision, rev1)
        XCTAssertEqual(patches[0].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["x=true"])
        XCTAssertEqual(patches[1].expectedRevision, rev2)
        XCTAssertEqual(patches[1].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["news=true"])
        XCTAssertEqual(model.editor?.saved.revision, rev3)
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.editor?.isDirty, false)

        // Now verify a late edit during onSettingsChanged whose save fails is sent once and never auto-retried.
        await callbackGate.hold()
        model.edit { setProactiveSource(&$0, .mail, enabled: true) }
        model.flush()
        await callbackGate.waitForEntry(3)

        await server.failNextSave(JarvisClientError.httpStatus(400))
        model.edit { setProactiveSource(&$0, .calendar, enabled: true) }
        model.flush()

        await callbackGate.release()
        await model.settle()

        patches = await server.patches
        let rev4 = await server.revisionHistory[3]
        XCTAssertEqual(patches.count, 4)
        XCTAssertEqual(patches[3].expectedRevision, rev4)
        XCTAssertEqual(patches[3].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["calendar=true"])
        XCTAssertEqual(model.editor?.state, .failed(.failed))

        // Leaving again must not retry the rejected save.
        model.flush()
        await model.settle()
        let finalCount = await server.patches.count
        XCTAssertEqual(finalCount, 4)
    }

    @MainActor
    func testSessionResetPreventsEarlierDrainCleanupFromClearingNewSession() async {
        let rev1 = String(repeating: "a", count: 64)
        let revNew = String(repeating: "e", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        await server.hold()
        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await server.waitForSave(1)

        // Reset session while old drain is suspended, then start a new save in the new session.
        model.resetSession()
        await server.setServerConfig(makeConfig(revision: revNew, enabledSources: []))
        await model.load()
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()
        await server.waitForSave(2)

        // Release only the earlier cancelled save first and let its defer unwind; it must not clear the new session's saving state.
        await server.releaseFirst()
        await Task.yield()
        await Task.yield()
        XCTAssertTrue(model.isSaving)

        // Now release the new session's save and verify it completes cleanly.
        await server.release()
        await model.settle()

        let patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[1].expectedRevision, revNew)
        XCTAssertEqual(patches[1].sources?.map { "\($0.id.rawValue)=\($0.enabled)" }, ["news=true"])
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertEqual(model.draft?.sources.first { $0.id == .news }?.enabled, true)
    }

    @MainActor
    func testNormalizedUnchangedBudgetAndFeedsSettleWithoutSavingOrTimerLoopAndAllowLaterSave() async {
        let rev1 = String(repeating: "a", count: 64)
        let initialFeed = "https://example.com/rss"
        let server = FakeProactiveSettingsServer(
            config: makeConfig(revision: rev1, monthlyBudgetDkk: 50, enabledSources: [], newsFeeds: [initialFeed])
        )
        let sleepCounter = SleepCounter(limit: 5)
        let callbackGate = AsyncGate()
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in try await sleepCounter.tick() },
            onSettingsChanged: { await callbackGate.enter() }
        )

        await model.load()

        // Variant 1: budget equal to saved value with trailing whitespace or leading zero.
        model.edit { $0.budgetText = "50 " }
        await model.settle()
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.canConfirm, false)
        XCTAssertEqual(model.editor?.state, .idle)

        model.edit { $0.budgetText = "050" }
        model.flush()
        await model.settle()
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.canConfirm, false)
        XCTAssertEqual(model.editor?.state, .idle)

        // Variant 2: unchanged feeds with extra blank lines and spaces.
        model.edit { $0.feedsText = "\(initialFeed)\n\n  \n" }
        model.flush()
        await model.settle()
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.canConfirm, false)
        XCTAssertEqual(model.editor?.state, .idle)

        var patches = await server.patches
        var sleepCount = await sleepCounter.count
        XCTAssertTrue(patches.isEmpty)
        XCTAssertEqual(sleepCount, 0)

        // No-op raw text edit + flush during a held post-save callback must also settle cleanly without looping.
        await callbackGate.hold()
        model.edit({ setProactiveSource(&$0, .x, enabled: true) }, immediate: true)
        await callbackGate.waitForEntry(1)
        model.edit {
            $0.budgetText = " 050 "
            $0.feedsText = "\n\(initialFeed)\n\n"
        }
        model.flush()
        await callbackGate.release()
        await model.settle()

        patches = await server.patches
        sleepCount = await sleepCounter.count
        XCTAssertEqual(patches.count, 1)
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.editor?.isFailed, false)
        XCTAssertEqual(sleepCount, 0)

        // Invalid input must remain invalid and unconfirmed (not masked).
        model.edit { $0.budgetText = "101" }
        XCTAssertEqual(model.draft?.isValid, false)
        XCTAssertEqual(model.draft?.issues.contains(.budgetOutOfRange), true)
        XCTAssertEqual(model.editor?.canConfirm, false)
        model.flush()
        await model.settle()
        let countAfterInvalid = await server.patches.count
        XCTAssertEqual(countAfterInvalid, 1)

        // A later real change saves normally.
        let addedFeed = "https://example.org/feed"
        model.edit {
            $0.budgetText = "75"
            $0.feedsText = "\(initialFeed)\n\(addedFeed)"
        }
        model.flush()
        await model.settle()

        patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches[1].monthlyBudgetDkk, 75)
        XCTAssertEqual(patches[1].newsFeeds, [initialFeed, addedFeed])
        XCTAssertEqual(model.editor?.state, .saved)
        XCTAssertFalse(model.isSaving)
    }

    @MainActor
    func testConsumedFlushDoesNotSaveTypingAfterTextRefocusBeforeBlur() async {
        let rev1 = String(repeating: "a", count: 64)
        let server = FakeProactiveSettingsServer(config: makeConfig(revision: rev1, enabledSources: []))
        let model = JarvisProactiveSettingsModel(
            debounceDuration: .zero,
            loadSettings: { try await server.load() },
            saveSettings: { try await server.save($0) },
            sleep: { _ in }
        )

        await model.load()
        await server.hold()

        model.edit { setProactiveSource(&$0, .x, enabled: true) }
        model.flush()
        await server.waitForSave(1)

        // Queue a second edit with flushRequested = true, then let save 1 finish so save 2 consumes the flush.
        model.edit { setProactiveSource(&$0, .news, enabled: true) }
        model.flush()
        await server.releaseFirst()
        await server.waitForSave(2)

        // While save 2 (which consumed the flush) is in flight, refocus the text field and start typing.
        model.setTextFocused(true)
        model.edit { $0.brainInstructions = "Half" }

        await server.release()
        await model.settle()

        var patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(model.draft?.brainInstructions, "Half")
        XCTAssertFalse(model.isSaving)

        // Finishing the edit and blurring flushes once against the new revision.
        model.edit { $0.brainInstructions = "Halfway done" }
        model.setTextFocused(false)
        await model.settle()

        patches = await server.patches
        let rev3 = await server.revisionHistory[2]
        XCTAssertEqual(patches.count, 3)
        XCTAssertEqual(patches[2].expectedRevision, rev3)
        XCTAssertEqual(patches[2].brainInstructions, "Halfway done")
        XCTAssertEqual(model.editor?.state, .saved)
    }

    private func makeConfig(
        revision: String,
        monthlyBudgetDkk: Int = 50,
        enabledSources: Set<JarvisProactiveSourceID>,
        newsFeeds: [String] = []
    ) -> JarvisProactiveConfig {
        JarvisProactiveConfig(
            paused: false,
            monthlyBudgetDkk: monthlyBudgetDkk,
            backgroundTurnsPerDay: 12,
            sources: JarvisProactiveSourceID.allCases.map {
                JarvisProactiveToggle(id: $0, enabled: enabledSources.contains($0))
            },
            newsFeeds: newsFeeds,
            brainInstructions: nil,
            revision: revision
        )
    }

    private func setSource(_ draft: inout JarvisProactiveSettingsDraft, _ id: JarvisProactiveSourceID, enabled: Bool) {
        setProactiveSource(&draft, id, enabled: enabled)
    }
}

private func setProactiveSource(
    _ draft: inout JarvisProactiveSettingsDraft,
    _ id: JarvisProactiveSourceID,
    enabled: Bool
) {
    if let index = draft.sources.firstIndex(where: { $0.id == id }) {
        draft.sources[index].enabled = enabled
    }
}

@MainActor
private final class ErrorBox {
    private(set) var errors: [Error] = []
    func append(_ error: Error) { errors.append(error) }
}

private actor SleepCounter {
    private(set) var count = 0
    private let limit: Int

    init(limit: Int = 5) {
        self.limit = limit
    }

    func tick() throws {
        try Task.checkCancellation()
        count += 1
        if count > limit { throw CancellationError() }
    }
}

private actor AsyncGate {
    private var holding = false
    private var entries = 0
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var entryWaiters: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []

    func hold() { holding = true }

    func release() {
        holding = false
        let pending = waiters
        waiters = []
        pending.forEach { $0.resume() }
    }

    func waitForEntry(_ count: Int) async {
        while entries < count {
            await withCheckedContinuation { entryWaiters.append((count, $0)) }
        }
    }

    func enter() async {
        entries += 1
        var remaining: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []
        for waiter in entryWaiters {
            if entries >= waiter.target {
                waiter.continuation.resume()
            } else {
                remaining.append(waiter)
            }
        }
        entryWaiters = remaining
        if holding {
            await withCheckedContinuation { waiters.append($0) }
        }
    }
}

private actor FakeProactiveSettingsServer {
    private var config: JarvisProactiveConfig
    private(set) var patches: [JarvisProactiveSettingsPatch] = []
    private(set) var revisionHistory: [String]
    private var holding = false
    private var nextSaveFailure: (any Error)?
    private var gates: [CheckedContinuation<Void, Never>] = []
    private var arrivals: [CheckedContinuation<Void, Never>] = []

    init(config: JarvisProactiveConfig) {
        self.config = config
        self.revisionHistory = [config.revision]
    }

    func hold() { holding = true }

    func failNextSave(_ error: any Error) { nextSaveFailure = error }

    func setServerConfig(_ updated: JarvisProactiveConfig) {
        config = updated
        revisionHistory.append(updated.revision)
    }

    func releaseFirst() {
        guard !gates.isEmpty else { return }
        let first = gates.removeFirst()
        first.resume()
    }

    func release() {
        holding = false
        gates.forEach { $0.resume() }
        gates = []
    }

    func waitForSave(_ count: Int) async {
        while patches.count < count {
            await withCheckedContinuation { arrivals.append($0) }
        }
    }

    func load() async throws -> JarvisProactiveConfig {
        config
    }

    func save(_ patch: JarvisProactiveSettingsPatch) async throws -> JarvisProactiveConfig {
        patches.append(patch)
        arrivals.forEach { $0.resume() }
        arrivals = []
        if holding {
            await withCheckedContinuation { gates.append($0) }
            try Task.checkCancellation()
        }
        if let failure = nextSaveFailure {
            nextSaveFailure = nil
            throw failure
        }
        if patch.expectedRevision != config.revision {
            throw JarvisClientError.httpStatus(409)
        }
        var nextSources = config.sources
        if let patchedSources = patch.sources {
            for toggle in patchedSources {
                if let index = nextSources.firstIndex(where: { $0.id == toggle.id }) {
                    nextSources[index].enabled = toggle.enabled
                }
            }
        }
        var nextCategories = config.categories
        if let patchedCategories = patch.categories {
            for toggle in patchedCategories {
                if let index = nextCategories.firstIndex(where: { $0.id == toggle.id }) {
                    nextCategories[index].enabled = toggle.enabled
                }
            }
        }
        let hex = String(revisionHistory.count + 1, radix: 16)
        let nextRev = String(repeating: "0", count: max(0, 64 - hex.count)) + hex
        config = JarvisProactiveConfig(
            paused: patch.paused ?? config.paused,
            monthlyBudgetDkk: patch.monthlyBudgetDkk ?? config.monthlyBudgetDkk,
            backgroundTurnsPerDay: patch.backgroundTurnsPerDay ?? config.backgroundTurnsPerDay,
            sources: nextSources,
            categories: nextCategories,
            suggestionScope: patch.suggestionScope ?? config.suggestionScope,
            newsFeeds: patch.newsFeeds ?? config.newsFeeds,
            brainInstructions: patch.brainInstructions ?? config.brainInstructions,
            revision: nextRev
        )
        revisionHistory.append(nextRev)
        return config
    }
}
