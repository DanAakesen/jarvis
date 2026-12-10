import Foundation
import XCTest
@testable import JarvisCore

/// A stand-in for the Jarvis server: applies each patch, can hold a save open and tells a test when one arrived.
private actor FakeSettingsServer {
    private var settings: JarvisSettingsValue
    private(set) var patches: [JarvisSettingsPatch] = []
    private var holding = false
    private var gates: [CheckedContinuation<Void, Never>] = []
    private var arrivals: [CheckedContinuation<Void, Never>] = []

    init(_ settings: JarvisSettingsValue) { self.settings = settings }

    func hold() { holding = true }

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
        guard case .object(var areas) = settings else { throw JarvisSettingsClientError.invalidRequest }
        for (area, fields) in patch.areas {
            guard case .object(var current)? = areas[area] else { continue }
            for (key, value) in fields { current[key] = value }
            areas[area] = .object(current)
        }
        settings = .object(areas)
        let snapshot = JarvisSettingsResponse(settings: settings, options: .object([:]), credentials: [])
        arrivals.forEach { $0.resume() }
        arrivals = []
        if holding {
            await withCheckedContinuation { gates.append($0) }
            // A real request that is cancelled throws, so a cancelled save must too.
            try Task.checkCancellation()
        }
        return snapshot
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

    func testNumbersAcceptACommaOrADot() {
        XCTAssertEqual(JarvisSettingsInput.number(from: "2,5"), 2.5)
        XCTAssertEqual(JarvisSettingsInput.number(from: "2.5"), 2.5)
        XCTAssertEqual(JarvisSettingsInput.number(from: " 1.234,5 "), 1_234.5)
        XCTAssertEqual(JarvisSettingsInput.number(from: "1,234.5"), 1_234.5)
        XCTAssertNil(JarvisSettingsInput.number(from: "2,5,1"))
        XCTAssertNil(JarvisSettingsInput.number(from: "abc"))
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
}
