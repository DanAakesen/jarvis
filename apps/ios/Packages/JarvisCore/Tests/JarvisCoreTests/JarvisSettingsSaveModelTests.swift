import Foundation
import XCTest
@testable import JarvisCore

/// A stand-in for the Jarvis server: applies each patch, can hold a save open and tells a test when one arrived.
private actor FakeSettingsServer {
    private var settings: JarvisSettingsValue
    private(set) var patches: [JarvisSettingsPatch] = []
    private var holding = false
    private var failures: [any Error] = []
    private var gates: [CheckedContinuation<Void, Never>] = []
    private var arrivals: [CheckedContinuation<Void, Never>] = []

    init(_ settings: JarvisSettingsValue) { self.settings = settings }

    func hold() { holding = true }

    /// The next save that reaches the server fails with this error and changes nothing.
    func failNext(_ error: any Error) { failures.append(error) }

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

    func save(_ patch: JarvisSettingsPatch) async throws -> JarvisSettingsResponse {
        patches.append(patch)
        arrivals.forEach { $0.resume() }
        arrivals = []
        if holding {
            await withCheckedContinuation { gates.append($0) }
            // A real request that is cancelled throws, so a cancelled save must too.
            try Task.checkCancellation()
        }
        if !failures.isEmpty { throw failures.removeFirst() }
        guard case .object(var areas) = settings else { throw JarvisSettingsClientError.invalidRequest }
        for (area, fields) in patch.areas {
            guard case .object(var current)? = areas[area] else { continue }
            for (key, value) in fields { current[key] = value }
            areas[area] = .object(current)
        }
        settings = .object(areas)
        return JarvisSettingsResponse(settings: settings, options: .object([:]), credentials: [])
    }
}

@MainActor
final class JarvisSettingsSaveModelTests: XCTestCase {
    private func response(showWork: Bool = false, parallel: Int = 4, soul: String = "Soul") -> JarvisSettingsResponse {
        JarvisSettingsResponse(
            settings: .object([
                "presentation": .object(["showWork": .boolean(showWork)]),
                "global": .object(["maxParallelTasks": .integer(parallel)]),
                "identity": .object(["description": .string(soul)]),
                "newProjects": .object(["defaultBranch": .string("main")]),
            ]),
            options: .object([:]),
            credentials: []
        )
    }

    /// Short waits return at once; the 6 second Undo window never ends, so a test controls it.
    private func make(_ server: FakeSettingsServer) -> JarvisSettingsSaveModel {
        let model = JarvisSettingsSaveModel(
            save: { try await server.save($0) },
            sleep: { duration in
                if duration >= .seconds(1) { try await Task.sleep(for: .seconds(3_600)) }
            }
        )
        model.receive(response())
        return model
    }

    func testQuickReversalEndsOnTheLastChoice() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        await server.hold()
        model.set("presentation.showWork", .boolean(true))
        await server.waitForSave(1)
        model.set("presentation.showWork", .boolean(false))
        await server.release()
        await model.settle()
        let patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(patches.last?.areas["presentation"]?["showWork"], .boolean(false))
        XCTAssertEqual(model.bool("presentation.showWork"), false)
        XCTAssertEqual(model.status, .saved)
        XCTAssertFalse(model.hasPending)
    }

    func testNewEditDoesNotCancelTheSaveInFlight() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        await server.hold()
        model.set("global.maxParallelTasks", .integer(5), timing: .afterPause)
        await server.waitForSave(1)
        model.set("global.maxParallelTasks", .integer(6), timing: .afterPause)
        await server.release()
        await model.settle()
        let patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(model.number("global.maxParallelTasks"), 6)
        XCTAssertEqual(model.status, .saved)
        XCTAssertFalse(model.hasPending)
    }

    func testReadThatStartedBeforeASaveIsDiscarded() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        let ticket = model.beginRead()
        model.set("presentation.showWork", .boolean(true))
        await model.settle()
        XCTAssertFalse(model.receive(response(showWork: false), since: ticket))
        XCTAssertEqual(model.bool("presentation.showWork"), true)
        XCTAssertTrue(model.receive(response(showWork: true), since: model.beginRead()))
    }

    func testUndoThatSendsNothingDoesNotBlockTheNextUndo() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        model.set("presentation.showWork", .boolean(true))
        await model.settle()
        XCTAssertNotNil(model.undoSteps)
        // The server already shows the old value again, so Undo has nothing to send.
        model.receive(response(showWork: false), since: model.beginRead())
        model.undoLast()
        await model.settle()
        let afterUndo = await server.patches.count
        XCTAssertEqual(afterUndo, 1)
        model.set("global.maxParallelTasks", .integer(5))
        await model.settle()
        XCTAssertEqual(model.undoSteps, ["global.maxParallelTasks": .integer(4)])
    }

    func testTypedTextWaitsForTheFieldToBeLeftAndAnEmptiedSoulAsksFirst() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        model.set("newProjects.defaultBranch", .string("dev"), timing: .staged)
        await model.settle()
        var count = await server.patches.count
        XCTAssertEqual(count, 0)
        XCTAssertTrue(model.isUnsaved("newProjects.defaultBranch"))
        model.commit("newProjects.defaultBranch")
        await model.settle()
        count = await server.patches.count
        XCTAssertEqual(count, 1)

        model.set("identity.description", .string(""), timing: .staged)
        XCTAssertTrue(model.isAwaitingEmpty("identity.description"))
        model.commit("identity.description")
        await model.settle()
        count = await server.patches.count
        XCTAssertEqual(count, 1)
        model.flush()
        await model.settle()
        count = await server.patches.count
        XCTAssertEqual(count, 1)
        XCTAssertEqual(model.string("identity.description"), "Soul")

        model.set("identity.description", .string(""), timing: .staged)
        model.confirmEmpty("identity.description")
        await model.settle()
        count = await server.patches.count
        XCTAssertEqual(count, 2)
        XCTAssertEqual(model.string("identity.description"), "")
    }

    func testSharedViewInstructionIsAbsentOnAnOlderServerAndABlankOneIsSavedAsBlankWithoutAsking() async {
        let server = FakeSettingsServer(.object(["voice": .object(["sharedViewInstruction": .string("Notice what matters.")])]))
        let model = JarvisSettingsSaveModel(
            save: { try await server.save($0) },
            sleep: { duration in
                if duration >= .seconds(1) { try await Task.sleep(for: .seconds(3_600)) }
            }
        )
        model.receive(response())
        XCTAssertNil(model.stored("voice.sharedViewInstruction"), "an older server that does not return the text has nothing to edit")

        model.receive(JarvisSettingsResponse(
            settings: .object(["voice": .object(["sharedViewInstruction": .string("Notice what matters.")])]),
            options: .object([:]), credentials: []))
        model.set("voice.sharedViewInstruction", .string(""), timing: .staged)
        XCTAssertFalse(model.isAwaitingEmpty("voice.sharedViewInstruction"), "a blank is a valid choice here, not a slip")
        model.commit("voice.sharedViewInstruction")
        await model.settle()
        let patches = await server.patches
        XCTAssertEqual(patches.count, 1)
        XCTAssertEqual(patches.first?.areas["voice"]?["sharedViewInstruction"], .string(""))
        XCTAssertEqual(model.stored("voice.sharedViewInstruction"), .string(""))
        XCTAssertNotNil(model.undoSteps, "Undo is the way back to the text")
    }

    func testNumbersNeverGuess() {
        let accepted: [(String, Double)] = [("2,5", 2.5), ("2.5", 2.5), ("0,25", 0.25), ("-3", -3), (" 7 ", 7), ("10", 10), ("0.5", 0.5)]
        for (text, expected) in accepted {
            XCTAssertEqual(JarvisSettingsInput.number(from: text), expected, text)
        }
        for text in ["1.000", "1,000", "1 000", "2 5", "1 00", "1.234,5", "1,234.5", "2,", ".5", "2,555", "2,5,1", "--1", "1-", "abc", "", "-"] {
            XCTAssertNil(JarvisSettingsInput.number(from: text), text)
        }
        // An integer field takes digits only, and a decimal field sends a plain number.
        XCTAssertEqual(JarvisSettingsInput.value(from: "5", integer: true), .integer(5))
        for text in ["5,0", "2.5", "-1", "1 0"] {
            XCTAssertNil(JarvisSettingsInput.value(from: text, integer: true), text)
        }
        XCTAssertEqual(JarvisSettingsInput.value(from: "2,5", integer: false), .number(2.5))
        XCTAssertEqual(JarvisSettingsInput.display(2.5, locale: Locale(identifier: "da_DK")), "2,5")
    }

    func testEachInvalidTextHasItsOwnProblem() {
        func problem(_ path: String, _ text: String) -> JarvisSettingsInput.Problem? {
            JarvisSettingsInput.problem(path: path, value: .string(text))
        }
        XCTAssertEqual(problem("newProjects.defaultBranch", "bad branch"), .branch)
        XCTAssertEqual(problem("newProjects.defaultBranch", ""), .empty)
        XCTAssertEqual(problem("newProjects.owner", "-owner"), .owner)
        XCTAssertEqual(problem("newProjects.templatesRepository", "owner-only"), .repository)
        XCTAssertEqual(problem("location.city", " Aarhus"), .outerSpaces)
        XCTAssertEqual(problem("identity.description", String(repeating: "a", count: 3_001)), .tooLong(limit: 3_000))
        XCTAssertNil(problem("newProjects.defaultBranch", "main"))
    }

    func testFailedSaveWithASecondEditLeavesItVisibleWithRetry() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        await server.hold()
        model.set("presentation.showWork", .boolean(true))
        await server.waitForSave(1)
        model.set("global.maxParallelTasks", .integer(5))
        await server.failNext(JarvisSettingsClientError.httpStatus(500))
        await server.release()
        await model.settle()
        XCTAssertEqual(model.bool("presentation.showWork"), false)
        XCTAssertTrue(model.isUnsaved("global.maxParallelTasks"))
        XCTAssertEqual(model.status, .unsaved)
        model.retry()
        await model.settle()
        let patches = await server.patches
        XCTAssertEqual(patches.count, 2)
        XCTAssertEqual(model.number("global.maxParallelTasks"), 5)
        XCTAssertEqual(model.status, .saved)
    }

    func testReadOnlyWritesNothingMore() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        await server.hold()
        model.set("presentation.showWork", .boolean(true))
        await server.waitForSave(1)
        model.set("global.maxParallelTasks", .integer(5))
        await server.failNext(JarvisSettingsClientError.notOwner)
        await server.release()
        await model.settle()
        XCTAssertTrue(model.readOnly)
        XCTAssertFalse(model.hasPending)
        XCTAssertEqual(model.status, .failed(.readOnly))
        model.flush()
        model.retry()
        await model.settle()
        let patches = await server.patches
        XCTAssertEqual(patches.count, 1)
    }

    func testRevertingAnOfflineFailedEditClearsTheUnsavedStatus() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        await server.failNext(JarvisSettingsClientError.offline)
        model.set("presentation.showWork", .boolean(true))
        await model.settle()
        XCTAssertEqual(model.status, .unsaved)
        model.set("presentation.showWork", .boolean(false))
        XCTAssertFalse(model.hasPending)
        XCTAssertNotEqual(model.status, .unsaved)
    }

    func testAnEmptiedTextIsKeptNotSavedWhenLeavingAndCanBeEmptiedNow() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        model.set("identity.description", .string(""), timing: .staged)
        model.flush()
        await model.settle()
        var count = await server.patches.count
        XCTAssertEqual(count, 0)
        XCTAssertEqual(model.string("identity.description"), "Soul")
        XCTAssertFalse(model.hasPending)
        XCTAssertTrue(model.keptText.contains("identity.description"))
        model.emptyNow("identity.description")
        await model.settle()
        count = await server.patches.count
        XCTAssertEqual(count, 1)
        XCTAssertEqual(model.string("identity.description"), "")
        XCTAssertTrue(model.keptText.isEmpty)
    }

    func testKeepTheTextWorksWhileASaveIsInFlight() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        await server.hold()
        model.set("identity.description", .string("abc"))
        await server.waitForSave(1)
        model.set("identity.description", .string(""), timing: .staged)
        XCTAssertTrue(model.isAwaitingEmpty("identity.description"))
        model.discard("identity.description")
        await server.release()
        await model.settle()
        let patches = await server.patches
        XCTAssertEqual(patches.count, 1)
        XCTAssertFalse(model.hasPending)
        XCTAssertEqual(model.string("identity.description"), "abc")
    }

    func testHomeBriefingInstructionIsEditedClearedAndReadBackAsSaved() async {
        let saved = "Speak plainly. Say what is worth knowing today."
        let initial = JarvisSettingsResponse(
            settings: .object(["homeBriefing": .object(["instruction": .string(saved)])]),
            options: .object(["homeBriefingFixed": .object([
                "format": .array([.string("Format one"), .string("Format two")]),
                "privacy": .array([.string("Privacy one")]),
                "checks": .array([.string("Check one")]),
                "instruction": .array([.string("Instruction handling one")]),
                "notice": .array([.string("Not sent. Remove that wording and save again.")]),
            ])]),
            credentials: []
        )
        let server = FakeSettingsServer(initial.settings)
        let model = make(server)
        model.receive(initial)
        XCTAssertEqual(model.string("homeBriefing.instruction"), saved)
        XCTAssertEqual(model.options("homeBriefingFixed", group: "format"), ["Format one", "Format two"])
        XCTAssertEqual(model.options("homeBriefingFixed", group: "privacy"), ["Privacy one"])
        XCTAssertEqual(model.options("homeBriefingFixed", group: "checks"), ["Check one"])
        XCTAssertEqual(model.options("homeBriefingFixed", group: "instruction"), ["Instruction handling one"])
        XCTAssertEqual(model.options("homeBriefingFixed", group: "notice"), ["Not sent. Remove that wording and save again."])
        XCTAssertTrue(model.options("homeBriefingFixed", group: "missing").isEmpty)

        // An edit waits for the field to be left, then replaces the saved wording.
        model.set("homeBriefing.instruction", .string("Short and warm."), timing: .staged)
        var count = await server.patches.count
        XCTAssertEqual(count, 0)
        model.commit("homeBriefing.instruction")
        await model.settle()
        XCTAssertEqual(model.string("homeBriefing.instruction"), "Short and warm.")

        // Clearing is saved at once, with no confirmation, and reads back empty: nothing puts a default back.
        model.set("homeBriefing.instruction", .string(""), timing: .staged)
        XCTAssertFalse(model.isAwaitingEmpty("homeBriefing.instruction"))
        model.flush()
        await model.settle()
        count = await server.patches.count
        XCTAssertEqual(count, 2)
        XCTAssertEqual(model.string("homeBriefing.instruction"), "")
        XCTAssertTrue(model.keptText.isEmpty)

        let reloaded = JarvisSettingsResponse(
            settings: .object(["homeBriefing": .object(["instruction": .string("")])]),
            options: initial.options, credentials: []
        )
        model.receive(reloaded)
        XCTAssertEqual(model.string("homeBriefing.instruction"), "")
    }

    func testHomeBriefingInstructionLimitMatchesTheServer() {
        func problem(_ text: String) -> JarvisSettingsInput.Problem? {
            JarvisSettingsInput.problem(path: "homeBriefing.instruction", value: .string(text))
        }
        XCTAssertTrue(JarvisSettingsSaveModel.isValid("homeBriefing.instruction", .string(String(repeating: "a", count: 2_000))))
        XCTAssertTrue(JarvisSettingsSaveModel.isValid("homeBriefing.instruction", .string("")))
        XCTAssertFalse(JarvisSettingsSaveModel.isValid("homeBriefing.instruction", .string(String(repeating: "a", count: 2_001))))
        XCTAssertFalse(JarvisSettingsSaveModel.isValid("homeBriefing.instruction", .string("bad\u{0007}")))
        XCTAssertEqual(problem(String(repeating: "a", count: 2_001)), .tooLong(limit: 2_000))
        XCTAssertEqual(problem("bad\u{0007}"), .controlCharacters)
        XCTAssertNil(problem("Speak to Dan."))
        // Only the instruction is a Home briefing setting.
        XCTAssertFalse(JarvisSettingsSaveModel.isValid("homeBriefing.other", .string("x")))
    }

    func testUndoWhileAnotherSaveIsInFlightShowsNoSecondUndo() async {
        let server = FakeSettingsServer(response().settings)
        let model = make(server)
        model.set("presentation.showWork", .boolean(true))
        await model.settle()
        XCTAssertNotNil(model.undoSteps)
        await server.hold()
        model.set("global.maxParallelTasks", .integer(5))
        await server.waitForSave(2)
        model.undoLast()
        await server.release()
        await model.settle()
        XCTAssertEqual(model.bool("presentation.showWork"), false)
        XCTAssertEqual(model.number("global.maxParallelTasks"), 5)
        XCTAssertNil(model.undoSteps)
        XCTAssertEqual(model.status, .saved)
    }

    func testSettingsSearchRedirectsProactiveTermsWithoutDuplicatingRows() {
        for query in [
            "proactive", "Proaktiv", "proactive settings", "proaktive indstillinger",
            "x", "X", "People and topics on X", "Personer og emner på X", "x updates", "x watch", "x-opdateringer",
            "quiet hours", "stille timer", "background location", "background location settings",
            "location settings", "lokation indstillinger", "baggrundslokation",
            "budget", "kilder", "rutine", "news feeds", "pro", "loc", "qui",
        ] {
            XCTAssertTrue(
                JarvisSettingsLogic.matchesProactiveRedirect(query: query, language: .en),
                "Expected Proactive Settings redirect for '\(query)'"
            )
        }
        for query in [
            "", "   ", "-",
            "a", "b", "e", "l", "p", "q", "r", "s", "t",
            "cat", "ion", "act", "our", "ed",
            "settings", "indstillinger", "on", "and", "watch", "location appearance",
            "appearance", "models", "factory", "apple health", "sign out",
        ] {
            XCTAssertFalse(
                JarvisSettingsLogic.matchesProactiveRedirect(query: query, language: .en),
                "Unexpected Proactive Settings redirect for '\(query)'"
            )
        }
    }

    func testReadOnlyTranscriptionAndRuntimeRolesMatchBackendContractAndUnionGenerically() async throws {
        // Matches real backend a626881c8: voice has runtimeRoles.voice.readOnly=true while settings.roles.voice
        // remains an editable preference; transcription is read-only (MAI-Transcribe-2-Streaming); any extra
        // runtimeRoles key (e.g. rerank) appears in visibleRoleNames as read-only while research is excluded.
        let settingsPayload = JarvisSettingsValue.object([
            "roles": .object([
                "voice": .object(["model": .string("gpt-realtime-2.1"), "reasoningEffort": .string("none")]),
                "research": .object(["model": .string("o3"), "reasoningEffort": .string("high")]),
            ]),
        ])
        let optionsPayload = JarvisSettingsValue.object([
            "roles": .object([
                "voice": .object(["models": .array([.string("gpt-realtime-2.1"), .string("gpt-realtime-1.5")])]),
                "transcription": .object([
                    "models": .array([]),
                    "readOnly": .boolean(true),
                ]),
            ]),
            "runtimeRoles": .object([
                "voice": .object([
                    "configuredDeployment": .string("gpt-realtime-2.1"),
                    "activeDeployment": .string("gpt-realtime-2.1"),
                    "deployed": .boolean(true),
                    "compatibleDeployments": .array([.string("gpt-realtime-2.1")]),
                    "readOnly": .boolean(true),
                ]),
                "transcription": .object([
                    "configuredDeployment": .string("MAI-Transcribe-2-Streaming"),
                    "activeDeployment": .string("MAI-Transcribe-2-Streaming"),
                    "deployed": .boolean(true),
                    "compatibleDeployments": .array([.string("MAI-Transcribe-2-Streaming")]),
                    "readOnly": .boolean(true),
                ]),
                "rerank": .object([
                    "configuredDeployment": .string("cohere-rerank"),
                    "activeDeployment": .null,
                    "deployed": .boolean(false),
                    "compatibleDeployments": .array([]),
                    "readOnly": .boolean(true),
                ]),
                "research": .object([
                    "configuredDeployment": .string("o3"),
                    "activeDeployment": .string("o3"),
                    "deployed": .boolean(true),
                    "compatibleDeployments": .array([.string("o3")]),
                    "readOnly": .boolean(true),
                ]),
            ]),
        ])
        let initial = JarvisSettingsResponse(settings: settingsPayload, options: optionsPayload, credentials: [])
        XCTAssertEqual(initial.visibleRoleNames, ["rerank", "transcription", "voice"])
        XCTAssertFalse(initial.isRoleReadOnly("voice"))
        XCTAssertTrue(initial.isRoleReadOnly("transcription"))
        XCTAssertTrue(initial.isRoleReadOnly("rerank"))
        XCTAssertEqual(initial.runtimeRole("voice")?.readOnly, true)
        XCTAssertEqual(initial.runtimeRole("transcription")?.activeDeployment, "MAI-Transcribe-2-Streaming")
        XCTAssertEqual(initial.runtimeRole("transcription")?.deployed, true)
        XCTAssertNil(initial.runtimeRole("rerank")?.activeDeployment)
        XCTAssertEqual(initial.runtimeRole("rerank")?.deployed, false)

        let server = FakeSettingsServer(settingsPayload)
        let model = JarvisSettingsSaveModel(save: { try await server.save($0) }, sleep: { _ in })
        _ = model.receive(initial)
        XCTAssertEqual(model.visibleRoleNames, ["rerank", "transcription", "voice"])

        // Read-only roles cannot be mutated via set.
        model.set("roles.transcription.model", .string("other-transcribe"))
        model.set("roles.rerank.model", .string("other-rerank"))
        await model.settle()
        var patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 0)

        // Editable voice preference can still be changed despite runtimeRoles.voice.readOnly=true.
        model.set("roles.voice.model", .string("gpt-realtime-1.5"))
        await model.settle()
        patchCount = await server.patches.count
        XCTAssertEqual(patchCount, 1)
        XCTAssertEqual(model.string("roles.voice.model"), "gpt-realtime-1.5")

        XCTAssertThrowsError(
            try JarvisSettingsLogic.validateSettingsPatch(
                JarvisSettingsPatch(role: "transcription", values: ["model": .string("other-transcribe")])
            )
        )
    }

    func testReadOnlyGuardBlocksUndoLastAndDeferredSaves() async throws {
        let baseSettings = JarvisSettingsValue.object([
            "jarvis": .object(["model": .string("gpt-5.4"), "reasoning": .string("medium")]),
            "roles": .object([
                "voice": .object(["model": .string("gpt-realtime-2.1"), "reasoningEffort": .string("none")]),
            ]),
        ])
        let editableOptions = JarvisSettingsValue.object([
            "roles": .object([
                "voice": .object(["models": .array([.string("gpt-realtime-2.1"), .string("gpt-realtime-1.5")])]),
            ]),
        ])
        let lockedOptions = JarvisSettingsValue.object([
            "roles": .object([
                "voice": .object([
                    "models": .array([.string("gpt-realtime-2.1")]),
                    "readOnly": .boolean(true),
                ]),
            ]),
        ])

        let server = FakeSettingsServer(baseSettings)
        let model = JarvisSettingsSaveModel(
            save: { try await server.save($0) },
            sleep: { duration in
                if duration >= .seconds(1) { try await Task.sleep(for: .seconds(3_600)) }
            }
        )
        _ = model.receive(JarvisSettingsResponse(settings: baseSettings, options: editableOptions, credentials: []))

        // Save an editable voice change so undoSteps captures roles.voice.model.
        model.set("roles.voice.model", .string("gpt-realtime-1.5"))
        await model.settle()
        XCTAssertEqual(model.undoSteps?["roles.voice.model"], .string("gpt-realtime-2.1"))

        // Stage a deferred edit on roles.voice.model while editable.
        model.set("roles.voice.model", .string("gpt-realtime-2.1"), timing: .staged)
        XCTAssertTrue(model.isUnsaved("roles.voice.model"))

        // Server refreshes and marks voice read-only: pending edit and undo step are stripped immediately.
        let updatedSettings = try XCTUnwrap(model.response?.settings)
        _ = model.receive(JarvisSettingsResponse(settings: updatedSettings, options: lockedOptions, credentials: []))
        XCTAssertFalse(model.isUnsaved("roles.voice.model"))
        XCTAssertNil(model.undoSteps)

        // Calling flush, retry, and undoLast must not emit any patch for the read-only role.
        model.flush()
        model.retry()
        model.undoLast()
        await model.settle()
        let patches = await server.patches
        XCTAssertEqual(patches.count, 1)
    }
}