import Foundation
import JarvisCore
import XCTest

final class JarvisNavigationBarTests: XCTestCase {
    private let pinnable: [JarvisDestination] = [.calendar, .notes, .health, .mail]
    /// 44 pt icons 26 pt apart on a 390 pt wide row whose top edge is at 700: the icons' centres are 70 pt apart
    /// around x 195.
    private let row = JarvisNavigationRow(frame: CGRect(x: 0, y: 700, width: 390, height: 52), icon: 44, spacing: 26)

    private func bar(_ raw: String) -> JarvisNavigationBar { JarvisNavigationBar(raw, pinnable: pinnable) }

    private func at(_ x: CGFloat, y: CGFloat = 730) -> CGPoint { CGPoint(x: x, y: y) }

    private func dropping(_ slot: JarvisNavigationSlot, at point: CGPoint?, on raw: String) -> String {
        let before = bar(raw)
        return before.applying(before.drop(slot, at: point, in: row), of: slot).raw
    }

    func testAnEmptyBarAndTheStoredPinsOfAnEarlierBuildKeepTheirPlaces() {
        XCTAssertEqual(bar("").raw, "today,chat,more")
        XCTAssertEqual(bar("notes,mail").raw, "today,chat,notes,mail,more")
        XCTAssertEqual(bar("notes").pins, [.notes])
    }

    func testARearrangedBarReadsBackAsItWasStored() {
        let stored = "more,calendar,chat,today,notes"
        XCTAssertEqual(bar(stored).raw, stored)
        let arranged = bar("notes,mail").moving(.more, to: 0).removing(.notes)
        XCTAssertEqual(bar(arranged.raw), arranged)
        XCTAssertEqual(arranged.raw, "more,today,chat,mail")
    }

    func testUnknownRepeatedAndSurplusEntriesAreDropped() {
        XCTAssertEqual(bar("today,chat,notes,notes,banking,x,health,mail,more,today").raw,
                       "today,chat,notes,health,more")
    }

    func testAHeldIconMovesToTheSlotUnderItWithoutRemovingOrRepeatingAnything() {
        // Five icons: centres 55, 125, 195, 265, 335.
        let full = "today,chat,notes,mail,more"
        XCTAssertEqual(dropping(.more, at: at(50), on: full), "more,today,chat,notes,mail")
        XCTAssertEqual(dropping(.page(.today), at: at(340), on: full), "chat,notes,mail,more,today")
        XCTAssertEqual(dropping(.page(.mail), at: at(190), on: full), "today,chat,mail,notes,more")
        // Past the ends is the end slot; where it already is changes nothing.
        XCTAssertEqual(dropping(.page(.chat), at: at(-40), on: full), "chat,today,notes,mail,more")
        XCTAssertEqual(dropping(.page(.chat), at: at(130), on: full), full)
    }

    func testACancelledHoldOrADropOffTheBarChangesNothing() {
        let full = "today,chat,notes,mail,more"
        XCTAssertEqual(dropping(.more, at: nil, on: full), full)
        XCTAssertEqual(dropping(.more, at: at(50, y: 677), on: full), full)
        XCTAssertNil(bar("").drop(.page(.health), at: at(195, y: 500), in: row))
        // Half an icon above the row still counts.
        XCTAssertNotNil(bar(full).drop(.more, at: at(50, y: 678), in: row))
    }

    func testAPageFromMoreComesInAtTheSlotItIsDroppedOn() {
        // Three icons make room for a fourth: centres 90, 160, 230, 300.
        XCTAssertEqual(dropping(.page(.health), at: at(90), on: ""), "health,today,chat,more")
        XCTAssertEqual(dropping(.page(.health), at: at(160), on: ""), "today,health,chat,more")
        XCTAssertEqual(dropping(.page(.health), at: at(230), on: ""), "today,chat,health,more")
        XCTAssertEqual(dropping(.page(.health), at: at(300), on: ""), "today,chat,more,health")
        // A page already pinned only moves (five is not reached, and it is never repeated).
        XCTAssertEqual(dropping(.page(.notes), at: at(90), on: "notes"), "notes,today,chat,more")
    }

    func testAFullBarReplacesOnlyThePinItIsDroppedOn() {
        let full = "today,chat,notes,mail,more"
        XCTAssertEqual(dropping(.page(.health), at: at(195), on: full), "today,chat,health,mail,more")
        XCTAssertEqual(dropping(.page(.health), at: at(285), on: full), "today,chat,notes,health,more")
        // Home, Chat, More and the gap between two pins take nothing, so no pin is lost on a miss.
        for x: CGFloat in [55, 125, 230, 335] {
            XCTAssertNil(bar(full).drop(.page(.health), at: at(x), in: row), "x \(x)")
            XCTAssertEqual(dropping(.page(.health), at: at(x), on: full), full)
        }
    }

    func testThePreviewShowsTheGapWhereTheDropWillGo() {
        let one = bar("notes")
        let slot = JarvisNavigationSlot.page(.health)
        XCTAssertEqual(one.preview(.place(at: 1), of: slot),
                       [.page(.today), nil, .page(.chat), .page(.notes), .more])
        XCTAssertEqual(one.preview(.place(at: 0), of: .more), [.more, .page(.today), .page(.chat), .page(.notes)])
        XCTAssertEqual(one.preview(nil, of: slot), [.page(.today), .page(.chat), .page(.notes), .more])
        XCTAssertEqual(bar("notes,mail").preview(.replace(.mail), of: slot).count, 5)
    }

    func testOnlyAPinIsRemovedAndPinningNeverPushesAnotherOut() {
        let full = bar("mail,today,chat,notes,more")
        XCTAssertEqual(full.removing(.notes).raw, "mail,today,chat,more")
        XCTAssertEqual(full.removing(.today), full)
        XCTAssertEqual(full.removing(.chat), full)
        XCTAssertEqual(full.pinning(.health), full)
        XCTAssertEqual(full.replacing(.mail, with: .health).raw, "health,today,chat,notes,more")
        XCTAssertEqual(full.replacing(.mail, with: .notes), full)
        XCTAssertEqual(bar("").pinning(.health).raw, "today,chat,health,more")
    }

    /// The wheel's order in the app.
    private let more: [JarvisDestination] = [
        .status, .proactive, .calendar, .notes, .health, .mail, .softwareFactory, .usage, .banking, .settings,
    ]

    func testMoreNeverListsAPinnedPageWhateverTheBarOrder() {
        let listed: [JarvisDestination] = [
            .status, .proactive, .notes, .health, .softwareFactory, .usage, .banking, .settings,
        ]
        XCTAssertEqual(bar("calendar,mail").morePages(in: more), listed)
        XCTAssertEqual(bar("mail,today,more,calendar,chat").morePages(in: more), listed)
        XCTAssertEqual(bar("").morePages(in: more), more)
    }

    func testMoreFollowsADropAnUnpinAReorderAndAReload() {
        var current = bar("calendar,mail")
        // Health onto Mail's pin (icons 55, 125, 195, 265, 335): Health leaves More and Mail comes back in its place.
        current = current.applying(current.drop(.page(.health), at: at(265), in: row), of: .page(.health))
        XCTAssertEqual(current.morePages(in: more),
                       [.status, .proactive, .notes, .mail, .softwareFactory, .usage, .banking, .settings])

        current = current.removing(.calendar)
        XCTAssertEqual(current.morePages(in: more),
                       [.status, .proactive, .calendar, .notes, .mail, .softwareFactory, .usage, .banking, .settings])

        let listed = current.morePages(in: more)
        current = current.moving(.page(.health), to: 0)
        XCTAssertEqual(current.morePages(in: more), listed)

        let reloaded = bar(current.raw)
        XCTAssertEqual(reloaded.raw, "health,today,chat,more")
        XCTAssertEqual(reloaded.morePages(in: more), listed)
    }
}
