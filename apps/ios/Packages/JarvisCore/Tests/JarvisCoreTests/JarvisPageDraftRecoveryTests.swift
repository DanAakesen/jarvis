import XCTest
@testable import JarvisCore

final class JarvisPageDraftRecoveryTests: XCTestCase {
    private struct NewTask: Equatable {
        let title: String
        let due: String
        let scope: VaultTaskScope
    }

    @MainActor
    func testTemporaryLapseReturnsOnlyUnsentInputToTheSameOwnerOnce() async {
        let recovery = JarvisPageDraftRecovery<NewTask>()
        let task = NewTask(title: "Pack", due: "2027-01-02", scope: .personal)
        recovery.activate(ownerID: "one", epoch: 1)
        recovery.suspend(epoch: 1, home: "Ask about…", task: task, createUnconfirmed: false)
        // The covered shell may still render. A failed sign-in has not established another session.
        XCTAssertNil(recovery.take(for: 1))
        XCTAssertNil(recovery.take(for: 2))
        recovery.suspend(epoch: 1, home: "", task: nil, createUnconfirmed: false)
        recovery.activate(ownerID: "one", epoch: 2)
        XCTAssertNil(recovery.take(for: 1))
        let draft = recovery.take(for: 2)
        XCTAssertEqual(draft?.home, "Ask about…")
        XCTAssertEqual(draft?.task, task)
        XCTAssertEqual(draft?.createUnconfirmed, false)
        XCTAssertNil(recovery.take(for: 2))

        recovery.suspend(epoch: 2, home: "", task: task, createUnconfirmed: true)
        recovery.activate(ownerID: "one", epoch: 3)
        let afterAdd = recovery.take(for: 3)
        XCTAssertEqual(afterAdd?.task, task)
        XCTAssertTrue(afterAdd?.createUnconfirmed == true, "an uncertain create must not be sent twice")
    }

    @MainActor
    func testUnknownOwnerAccountChangeAndSignOutCannotRecoverDrafts() async {
        for owner in [nil, "", "two"] as [String?] {
            let recovery = JarvisPageDraftRecovery<String>()
            recovery.activate(ownerID: "one", epoch: 1)
            recovery.suspend(epoch: 1, home: "private", task: "private", createUnconfirmed: false)
            recovery.activate(ownerID: owner, epoch: 2)
            XCTAssertNil(recovery.take(for: 2))
            recovery.activate(ownerID: "one", epoch: 3)
            XCTAssertNil(recovery.take(for: 3))
        }
        let recovery = JarvisPageDraftRecovery<String>()
        recovery.activate(ownerID: nil, epoch: 0)
        recovery.suspend(epoch: 0, home: "legacy", task: "legacy", createUnconfirmed: false)
        recovery.activate(ownerID: "one", epoch: 1)
        XCTAssertNil(recovery.take(for: 1))
        recovery.suspend(epoch: 1, home: "private", task: "private", createUnconfirmed: false)
        recovery.clear()
        recovery.suspend(epoch: 1, home: "late", task: "late", createUnconfirmed: false)
        recovery.activate(ownerID: "one", epoch: 2)
        XCTAssertNil(recovery.take(for: 2))
    }
}
