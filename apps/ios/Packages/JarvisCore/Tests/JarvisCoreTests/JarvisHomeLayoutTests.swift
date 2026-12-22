import Foundation
import XCTest
@testable import JarvisCore

final class JarvisHomeLayoutTests: XCTestCase {
    private let all = Set(JarvisHomeSection.allCases)

    private func store() -> (JarvisHomeLayoutStore, UserDefaults) {
        let name = "jarvis.tests.home." + UUID().uuidString
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return (JarvisHomeLayoutStore(defaults: defaults), defaults)
    }

    func testBriefingMovesAboveActivityAndSurvivesRestart() {
        let (store, defaults) = store()
        var layout = store.load()
        XCTAssertEqual(layout.visible(available: all), [.activity, .briefing, .delivery, .due, .pinnedNotes])

        layout.apply(visibleOrder: [.briefing, .activity, .delivery, .due, .pinnedNotes], available: all)
        store.save(layout)

        // A new launch reads the same device storage.
        let restarted = JarvisHomeLayoutStore(defaults: defaults).load()
        XCTAssertEqual(restarted.visible(available: all), [.briefing, .activity, .delivery, .due, .pinnedNotes])
    }

    func testCancelKeepsTheSavedOrder() {
        let (store, _) = store()
        var saved = JarvisHomeLayout()
        saved.apply(visibleOrder: [.due, .activity, .briefing, .delivery, .pinnedNotes], available: all)
        store.save(saved)

        // The sheet edits a copy; Cancel never saves it.
        var draft = store.load()
        draft.apply(visibleOrder: [.pinnedNotes, .due, .activity, .briefing, .delivery], available: all)
        XCTAssertNotEqual(draft, store.load())
        XCTAssertEqual(store.load().visible(available: all), [.due, .activity, .briefing, .delivery, .pinnedNotes])
    }

    func testDefaultOrderIsNotStored() {
        let (store, defaults) = store()
        var layout = JarvisHomeLayout()
        layout.apply(visibleOrder: [.briefing, .activity, .due, .pinnedNotes], available: all)
        store.save(layout)
        XCTAssertNotNil(defaults.stringArray(forKey: JarvisHomeLayoutStore.key))

        layout.reset()
        store.save(layout)
        XCTAssertNil(defaults.stringArray(forKey: JarvisHomeLayoutStore.key))
    }

    func testStoredOrderIsRepairedWithoutLosingACard() {
        // An unknown name and a repeat are dropped; a card the stored order never named (a card added by an update)
        // comes last, offline, without any request.
        let layout = JarvisHomeLayout(stored: ["due", "retired", "due", "briefing"])
        XCTAssertEqual(layout.order, [.due, .briefing, .activity, .delivery, .pinnedNotes])
        XCTAssertEqual(Set(layout.order), all)
        // An order saved before Delivery existed stays as Dan left it and gets Delivery last.
        XCTAssertEqual(
            JarvisHomeLayout(stored: ["pinnedNotes", "due", "briefing", "activity"]).order,
            [.pinnedNotes, .due, .briefing, .activity, .delivery]
        )
        XCTAssertEqual(JarvisHomeLayout(stored: nil), JarvisHomeLayout())
        XCTAssertEqual(JarvisHomeLayout(stored: []), JarvisHomeLayout())
    }

    func testHiddenCardKeepsItsPlaceAndReturnsThere() {
        let withoutPins = all.subtracting([.pinnedNotes])
        var layout = JarvisHomeLayout(stored: ["pinnedNotes", "activity", "briefing", "delivery", "due"])
        XCTAssertEqual(layout.visible(available: withoutPins), [.activity, .briefing, .delivery, .due])

        layout.apply(visibleOrder: [.due, .activity, .briefing, .delivery], available: withoutPins)
        XCTAssertEqual(layout.order, [.pinnedNotes, .due, .activity, .briefing, .delivery])
        XCTAssertEqual(layout.visible(available: all), [.pinnedNotes, .due, .activity, .briefing, .delivery])
    }

    func testAPartialOrRepeatedListStillArrangesTheVisibleCards() {
        var layout = JarvisHomeLayout()
        layout.apply(visibleOrder: [.briefing], available: all)
        XCTAssertEqual(layout.order, [.briefing, .activity, .delivery, .due, .pinnedNotes])

        // A repeat and a card that is not visible are ignored; the cards it leaves out follow.
        let withoutPins = all.subtracting([.pinnedNotes])
        layout.reset()
        layout.apply(visibleOrder: [.pinnedNotes, .briefing, .briefing, .due], available: withoutPins)
        XCTAssertEqual(layout.order, [.briefing, .due, .activity, .delivery, .pinnedNotes])
        XCTAssertEqual(Set(layout.order), all)
    }
}
