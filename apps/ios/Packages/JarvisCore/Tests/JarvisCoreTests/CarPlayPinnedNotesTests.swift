import Foundation
import XCTest
@testable import JarvisCore

final class CarPlayPinnedNotesTests: XCTestCase {
    func testExistingPinsSurviveCacheEvictionAndClearOnSignOut() async throws {
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: scratch) }
        let cache = scratch.appendingPathComponent("Caches")
        let preferences = scratch.appendingPathComponent("Preferences")
        let paths = ["Work/P0.md", "Personal/Groceries.md"]
        let original = JarvisCache(storage: JarvisFileCacheStorage(root: cache))
        await original.bind(account: "owner")
        await original.setPinnedNotePaths(paths)

        func reopened() -> JarvisCache {
            JarvisCache(storage: JarvisFileCacheStorage(root: cache, preferencesRoot: preferences))
        }
        let migrated = reopened()
        await migrated.bind(account: "owner")
        let ordered = await migrated.pinnedNotePaths()
        XCTAssertEqual(ordered, paths)
        try FileManager.default.removeItem(at: cache)
        let restarted = reopened()
        await restarted.bind(account: "owner")
        let retained = await restarted.pinnedNotePaths()
        XCTAssertEqual(retained, paths)
        await restarted.clear()
        await restarted.bind(account: "owner")
        let cleared = await restarted.pinnedNotePaths()
        XCTAssertTrue(cleared.isEmpty)
    }
}
