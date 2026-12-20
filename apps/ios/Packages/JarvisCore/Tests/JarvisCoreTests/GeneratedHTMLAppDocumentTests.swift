import XCTest
@testable import JarvisCore

final class GeneratedHTMLAppDocumentTests: XCTestCase {
    func testPolicyKeepsImagesButGivesTheAppNoOtherRequests() {
        let directives = Dictionary(uniqueKeysWithValues: GeneratedHTMLAppDocument.contentSecurityPolicy
            .components(separatedBy: "; ").map { part -> (String, String) in
                let words = part.split(separator: " ", maxSplits: 1).map(String.init)
                return (words[0], words.count > 1 ? words[1] : "")
            })

        XCTAssertEqual(directives["default-src"], "'none'")
        XCTAssertEqual(directives["connect-src"], "'none'")
        XCTAssertEqual(directives["frame-src"], "'none'")
        XCTAssertEqual(directives["form-action"], "'none'")
        XCTAssertEqual(Set((directives["img-src"] ?? "").split(separator: " ").map(String.init)), ["data:", "blob:", "https:"])
        XCTAssertEqual(directives["font-src"], "data:")
    }

    func testPolicyAndThemeComeBeforeEverythingTheAppWrote() throws {
        let page = GeneratedHTMLAppDocument.sandboxedDocument(
            "  <!DOCTYPE html><html><head><script>run()</script></head></html>", themeCSS: ":root{}"
        )

        let policy = try XCTUnwrap(page.range(of: "Content-Security-Policy"))
        let theme = try XCTUnwrap(page.range(of: GeneratedHTMLAppDocument.themeStyleID))
        let script = try XCTUnwrap(page.range(of: "<script>run()"))
        XCTAssertLessThan(policy.lowerBound, theme.lowerBound)
        XCTAssertLessThan(theme.lowerBound, script.lowerBound)
        XCTAssertTrue(page.hasPrefix("  <!DOCTYPE html>"))
        XCTAssertTrue(page.contains(#"name="referrer" content="no-referrer""#))
    }

    func testAFragmentWithoutADoctypeIsStillGuarded() {
        let page = GeneratedHTMLAppDocument.sandboxedDocument("<button>Go</button>", themeCSS: nil)

        XCTAssertTrue(page.hasPrefix("<meta http-equiv=\"Content-Security-Policy\""))
        XCTAssertTrue(page.hasSuffix("<button>Go</button>"))
        XCTAssertFalse(page.contains(GeneratedHTMLAppDocument.themeStyleID))
    }

    func testOnlyUsableHeightsAreReported() {
        XCTAssertEqual(GeneratedHTMLAppDocument.reportedHeight(312.2), 313)
        XCTAssertEqual(GeneratedHTMLAppDocument.reportedHeight(0), 0)
        XCTAssertEqual(GeneratedHTMLAppDocument.reportedHeight(1_000_000), GeneratedHTMLAppDocument.maximumReportedHeight)
        XCTAssertNil(GeneratedHTMLAppDocument.reportedHeight(nil))
        XCTAssertNil(GeneratedHTMLAppDocument.reportedHeight(-4))
        XCTAssertNil(GeneratedHTMLAppDocument.reportedHeight(.nan))
        XCTAssertNil(GeneratedHTMLAppDocument.reportedHeight(.infinity))
    }

    func testChatStartsFromTheProbeAndThenShowsTheWholePage() {
        // Before the page reports it is laid out in the same viewport it always was.
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: 800), 480)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: 500), 300)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: 40), 48)

        var sizer = GeneratedHTMLInlineSizer()
        XCTAssertNil(sizer.height)
        // A short reply keeps its own size, a tall page is never cut to part of the screen, and a page that
        // changes later (a tab, a section, a chart loading) follows in both directions.
        XCTAssertTrue(sizer.receive(150, at: 0))
        XCTAssertEqual(sizer.height, 150)
        XCTAssertTrue(sizer.receive(0, at: 1))
        XCTAssertEqual(sizer.height, 48)
        XCTAssertTrue(sizer.receive(2_400, at: 2))
        XCTAssertEqual(sizer.height, 2_400)
        XCTAssertTrue(sizer.receive(900, at: 5))
        XCTAssertEqual(sizer.height, 900)
        XCTAssertFalse(sizer.isViewportDependent)
    }

    /// A page as the web view sees it: its raw height is `multiple` times the frame (the viewport) plus `fixed`, it
    /// reports a change only when the raw height changes, and the sizer's answer becomes the frame it is laid out in.
    private struct SimulatedPage {
        var sizer = GeneratedHTMLInlineSizer()
        var time = 0.0
        var frame = 480.0
        var highestFrame = 480.0
        var multiple: Double
        var fixed: Double
        private var lastRaw: Double?

        init(multiple: Double, fixed: Double = 0) {
            self.multiple = multiple
            self.fixed = fixed
        }

        var isHeld: Bool { sizer.isViewportDependent }

        private mutating func follow() {
            frame = sizer.height ?? frame
            highestFrame = max(highestFrame, frame)
        }

        /// Lays the page out, reports what it needs and follows the sizer until neither changes.
        mutating func layOut() {
            for _ in 0..<60 {
                let raw = (multiple * frame + fixed).rounded(.up)
                guard raw != lastRaw, let reported = GeneratedHTMLAppDocument.reportedHeight(raw) else { return }
                lastRaw = raw
                time += 0.02
                if sizer.receive(reported, at: time, startingFrame: frame) {
                    follow()
                }
            }
        }

        /// Lets the page go quiet long enough for the sizer to settle, as often as it has something to apply.
        mutating func rest(_ seconds: Double = 1) {
            for _ in 0..<8 {
                time += seconds
                if sizer.settle(at: time) {
                    follow()
                }
                layOut()
            }
        }

        mutating func changeWidth(to width: Double) {
            if sizer.viewportWidthChanged(width, at: time) {
                follow()
            }
            layOut()
            rest()
        }

        /// Content that arrives later, one step every 20ms.
        mutating func burst(of steps: Int, adding growth: Double) {
            for _ in 0..<steps {
                fixed += growth
                layOut()
            }
        }
    }

    func testAPageSizedByTheViewportIsHeldInsteadOfCompounding() {
        // 300vh in one body and three 100vh sections both report three times the frame, which would compound the
        // frame 480, 1440, 4320, 12960, 20000 if every report were followed.
        var page = SimulatedPage(multiple: 3)
        page.layOut()
        page.rest()
        XCTAssertTrue(page.isHeld)
        XCTAssertLessThan(page.highestFrame, 1_600)
        XCTAssertEqual(page.frame, 1_440)

        // It stays there, whatever the page reports, until a different page is loaded.
        page.rest(60)
        XCTAssertEqual(page.frame, 1_440)
        XCTAssertFalse(page.sizer.receive(5_000, at: 600))
        page.sizer.newPage()
        XCTAssertFalse(page.isHeld)
        XCTAssertTrue(page.sizer.receive(700, at: 700))
        XCTAssertEqual(page.sizer.height, 700)
    }

    func testReportsClampedAtTheCapStillHoldAViewportPage() {
        // Far past the cap every answer reads as the cap, so only the first nudge and the return can tell a page
        // that follows its viewport from a genuinely very tall page.
        for multiple in [10.0, 50.0] {
            var page = SimulatedPage(multiple: multiple)
            page.layOut()
            page.rest()
            XCTAssertTrue(page.isHeld, "\(multiple)vh")
            XCTAssertLessThan(page.highestFrame, 5_400, "\(multiple)vh")
        }
        var page = SimulatedPage(multiple: 2, fixed: 150)
        page.layOut()
        page.rest()
        XCTAssertTrue(page.isHeld)
        XCTAssertLessThan(page.highestFrame, 1_200)
    }

    func testAPageThatAddsToItsViewportIsHeldAtItsOwnSize() {
        // 100vh plus padding reports 40 more than its frame, every time.
        var page = SimulatedPage(multiple: 1, fixed: 40)
        page.layOut()
        page.rest()
        XCTAssertTrue(page.isHeld)
        XCTAssertLessThan(page.highestFrame, 700)
    }

    func testTallOrdinaryContentIsReadInFullAndNeverHeld() {
        for fixed in [1_200.0, 3_000.0, 5_000.0, 12_000.0] {
            var page = SimulatedPage(multiple: 0, fixed: fixed)
            page.layOut()
            page.rest()
            XCTAssertFalse(page.isHeld, "\(fixed)")
            XCTAssertEqual(page.frame, fixed, "\(fixed)")
        }

        // A static page taller than the report cap is shown at the cap after one small check.
        var capped = SimulatedPage(multiple: 0, fixed: 25_000)
        capped.layOut()
        capped.rest()
        XCTAssertFalse(capped.isHeld)
        XCTAssertEqual(capped.frame, GeneratedHTMLAppDocument.maximumReportedHeight)
        XCTAssertLessThan(capped.highestFrame - capped.frame, 1)
    }

    func testRepeatedBurstsOfLateImagesAreFollowedToTheirFullHeight() {
        var page = SimulatedPage(multiple: 0, fixed: 400)
        page.layOut()
        page.rest()
        XCTAssertEqual(page.frame, 400)

        // Each burst is well past the steps that are followed one by one, so it waits for the page to go quiet;
        // none of them, nor the quiet gaps between them, freezes the page.
        for (index, growth) in [150.0, 90.0, 150.0, 220.0].enumerated() {
            page.burst(of: 12, adding: growth)
            page.rest()
            XCTAssertFalse(page.isHeld, "burst \(index)")
            XCTAssertEqual(page.frame, page.fixed, "burst \(index)")
            page.time += 5
        }

        // A single late image after all that is followed straight away.
        page.fixed += 600
        page.layOut()
        XCTAssertEqual(page.frame, page.fixed)
        XCTAssertFalse(page.isHeld)
    }

    func testAnAnimatingPageEndsAtItsTrueHeight() {
        var sizer = GeneratedHTMLInlineSizer()
        sizer.receive(300, at: 0)
        // A transition reports every frame. Steady growth can look like an answer to a resize, but a transition
        // never reports the same height twice, so it is followed to the end and never held.
        for frame in 1...20 {
            sizer.receive(300 + Double(frame) * 40, at: 1 + Double(frame) * 0.016)
            XCTAssertFalse(sizer.isViewportDependent)
        }
        sizer.settle(at: 1.7)
        XCTAssertEqual(sizer.height, 1_100)
        XCTAssertFalse(sizer.hasPending)
        XCTAssertFalse(sizer.isViewportDependent)
        // Nothing answers that resize, so the page keeps following.
        XCTAssertTrue(sizer.receive(1_500, at: 3))
        XCTAssertEqual(sizer.height, 1_500)
    }

    func testRotationVerifiesAHeldPageAgainAndLeavesOrdinaryPagesAlone() {
        var held = SimulatedPage(multiple: 3)
        XCTAssertFalse(held.sizer.viewportWidthChanged(390, at: 0))
        held.layOut()
        held.rest()
        XCTAssertTrue(held.isHeld)
        let before = held.highestFrame

        // The same width again, or a sub-point difference, changes nothing.
        XCTAssertFalse(held.sizer.viewportWidthChanged(390.3, at: held.time))
        XCTAssertFalse(held.sizer.viewportWidthChanged(.nan, at: held.time))
        XCTAssertFalse(held.sizer.viewportWidthChanged(0, at: held.time))
        XCTAssertTrue(held.isHeld)

        // A rotation checks it again with a small resize: it is held again, nowhere near three times taller.
        for width in [844.0, 390.0, 844.0] {
            held.changeWidth(to: width)
            XCTAssertTrue(held.isHeld, "\(width)")
            XCTAssertLessThan(held.highestFrame, before * 1.1, "\(width)")
        }

        var ordinary = SimulatedPage(multiple: 0, fixed: 800)
        XCTAssertFalse(ordinary.sizer.viewportWidthChanged(390, at: 0))
        ordinary.layOut()
        ordinary.rest()
        ordinary.changeWidth(to: 844)
        XCTAssertEqual(ordinary.frame, 800)
        XCTAssertFalse(ordinary.isHeld)
    }

    func testAHeldPageIsReleasedWhenItsContentStopsFollowingTheViewport() {
        // A rotation of a page that was held while it was an animation: its content no longer moves with the
        // frame, so the nudge gets no answer and its latest report is applied.
        var page = SimulatedPage(multiple: 3)
        XCTAssertFalse(page.sizer.viewportWidthChanged(390, at: 0))
        page.layOut()
        page.rest()
        XCTAssertTrue(page.isHeld)
        page.multiple = 0
        page.fixed = 2_000
        page.changeWidth(to: 844)
        XCTAssertFalse(page.isHeld)
        XCTAssertEqual(page.frame, 2_000)
    }

    func testShrinkingAndExpandingFollowThePageBothWays() {
        var page = SimulatedPage(multiple: 0, fixed: 1_800)
        page.layOut()
        page.rest()
        XCTAssertEqual(page.frame, 1_800)

        // A section collapses, then everything goes, then an accordion opens far past where it was.
        page.fixed = 500
        page.layOut()
        XCTAssertEqual(page.frame, 500)
        page.time += 5
        page.fixed = 0
        page.layOut()
        XCTAssertEqual(page.frame, 48)
        page.time += 5
        page.fixed = 3_200
        page.layOut()
        page.rest()
        XCTAssertEqual(page.frame, 3_200)
        XCTAssertFalse(page.isHeld)
    }

    func testARevisionNeverGivesWayToAnOlderOneAndAReopenedVersionIsExact() {
        XCTAssertTrue(GeneratedHTMLAppRevision.accepts(current: 2, incoming: 3))
        XCTAssertTrue(GeneratedHTMLAppRevision.accepts(current: 3, incoming: 3))
        XCTAssertFalse(GeneratedHTMLAppRevision.accepts(current: 3, incoming: 2))
        XCTAssertTrue(GeneratedHTMLAppRevision.accepts(current: 3, incoming: nil))
        XCTAssertTrue(GeneratedHTMLAppRevision.servesRequestedVersion(2, answered: 2))
        XCTAssertFalse(GeneratedHTMLAppRevision.servesRequestedVersion(2, answered: 3))
        XCTAssertTrue(GeneratedHTMLAppRevision.servesRequestedVersion(2, answered: nil))
        XCTAssertTrue(GeneratedHTMLAppRevision.servesRequestedVersion(nil, answered: 5))
    }

    func testALiveUpdateIsAppliedOnceAndNeverOverwrittenByAnOlderOne() {
        var ledger = WorkspaceViewCommandLedger()
        let first = "2026-11-16T16:02:00.100Z", second = "2026-11-16T16:02:05.000Z"

        XCTAssertEqual(ledger.admit(commandId: "c1", viewId: "html-a", updatedAt: first, isUpdate: true), .apply)
        XCTAssertEqual(ledger.admit(commandId: "c2", viewId: "html-a", updatedAt: second, isUpdate: true), .apply)
        XCTAssertEqual(ledger.admit(commandId: "c2", viewId: "html-a", updatedAt: second, isUpdate: true), .duplicate)
        XCTAssertEqual(ledger.admit(commandId: "c1", viewId: "html-a", updatedAt: first, isUpdate: true), .duplicate)
        XCTAssertEqual(
            ledger.admit(commandId: "c0", viewId: "html-a", updatedAt: "2026-11-16T16:01:00Z", isUpdate: true), .superseded
        )
        // Another view has its own order, and a command without a stamp cannot be ordered.
        XCTAssertEqual(ledger.admit(commandId: "c3", viewId: "html-b", updatedAt: first, isUpdate: true), .apply)
        XCTAssertEqual(ledger.admit(commandId: "c4", viewId: "html-a", updatedAt: nil, isUpdate: true), .apply)
    }

    func testReopeningASavedItemAfterAnUpdateAppliesEvenThoughItCarriesItsCreationTime() {
        var ledger = WorkspaceViewCommandLedger()
        let created = "2026-11-16T16:00:00Z", updated = "2026-11-16T16:05:00Z"

        XCTAssertEqual(ledger.admit(commandId: "open-1", viewId: "html-a", updatedAt: created, isUpdate: false), .apply)
        XCTAssertEqual(ledger.admit(commandId: "up-1", viewId: "html-a", updatedAt: updated, isUpdate: true), .apply)
        // Dan opens the saved item again: an explicit open, stamped with when the item was created.
        XCTAssertEqual(ledger.admit(commandId: "open-2", viewId: "html-a", updatedAt: created, isUpdate: false), .apply)
        // The reopen did not lower what is newest, so an update older than the one shown is still refused.
        XCTAssertEqual(
            ledger.admit(commandId: "up-0", viewId: "html-a", updatedAt: "2026-11-16T16:03:00Z", isUpdate: true), .superseded
        )
        XCTAssertEqual(ledger.admit(commandId: "up-2", viewId: "html-a", updatedAt: "2026-11-16T16:06:00Z", isUpdate: true), .apply)
    }

    func testAClosedViewStartsOverAndAResetForgetsEverything() {
        var ledger = WorkspaceViewCommandLedger()
        let early = "2026-11-16T16:00:00Z", late = "2026-11-16T16:05:00Z"
        _ = ledger.admit(commandId: "c1", viewId: "html-a", updatedAt: late, isUpdate: true)
        _ = ledger.admit(commandId: "c2", viewId: "html-b", updatedAt: late, isUpdate: true)

        ledger.forget(viewId: "html-a")
        XCTAssertEqual(ledger.admit(commandId: "c3", viewId: "html-a", updatedAt: early, isUpdate: true), .apply)
        XCTAssertEqual(ledger.admit(commandId: "c4", viewId: "html-b", updatedAt: early, isUpdate: true), .superseded)

        ledger.forgetViews()
        XCTAssertEqual(ledger.admit(commandId: "c5", viewId: "html-b", updatedAt: early, isUpdate: true), .apply)
        // A redelivered command is still refused after the views are forgotten, but not after a reset.
        XCTAssertEqual(ledger.admit(commandId: "c5", viewId: "html-b", updatedAt: early, isUpdate: true), .duplicate)
        ledger.reset()
        XCTAssertEqual(ledger.admit(commandId: "c5", viewId: "html-b", updatedAt: early, isUpdate: true), .apply)
    }

    func testAPinnedVersionDistinguishesAnOmittedVersionFromAMismatchedOne() {
        XCTAssertEqual(GeneratedHTMLAppRevision.confirm(requested: nil, answered: 3), .exact)
        XCTAssertEqual(GeneratedHTMLAppRevision.confirm(requested: 2, answered: 2), .exact)
        XCTAssertEqual(GeneratedHTMLAppRevision.confirm(requested: 2, answered: nil), .unreported)
        XCTAssertEqual(GeneratedHTMLAppRevision.confirm(requested: 2, answered: 3), .mismatched)
    }

    func testAPinChangeIsNotANewPageButAChangedVersionIs() throws {
        func artifact(pinned: Bool, version: Int?, html: String = "<p>x</p>") throws -> HtmlArtifact {
            let versionKey = version.map { ",\"version\":\($0)" } ?? ""
            let json = """
            {"id":"3F2504E0-4F89-41D3-9A0C-0305E82C3301","kind":"html","title":"Planner","html":"\(html)","sources":[],
             "createdAt":"2026-11-16T16:02:00.000Z","pinned":\(pinned)\(versionKey)}
            """
            return try JSONDecoder().decode(HtmlArtifact.self, from: Data(json.utf8))
        }
        let base = try artifact(pinned: false, version: 2)
        XCTAssertTrue(base.showsSamePage(as: try artifact(pinned: true, version: 2)))
        XCTAssertFalse(base.showsSamePage(as: try artifact(pinned: false, version: 3)))
        XCTAssertFalse(base.showsSamePage(as: try artifact(pinned: false, version: 2, html: "<p>y</p>")))
    }

    func testTheSessionRegistryKeepsShownPagesDropsOldHiddenOnesAndClearsEverything() {
        final class Page { var visible = false }
        var registry = HTMLAppSessionRegistry<Page>()
        let latest = HTMLAppSessionRegistry<Page>.key(artifactId: "ABC", version: nil)
        XCTAssertEqual(latest, HTMLAppSessionRegistry<Page>.key(artifactId: "abc", version: nil))
        XCTAssertFalse(latest == HTMLAppSessionRegistry<Page>.key(artifactId: "abc", version: 1))

        // The live window of a Voice view is its own page, so an older Chat row replaying the same artifact at the same
        // version can never take it; the live hosts of one view and the replay hosts of Chat each share theirs.
        let replay = HTMLAppSessionRegistry<Page>.key(artifactId: "ABC", version: 2)
        let live = HTMLAppSessionRegistry<Page>.key(artifactId: "abc", version: 2, scope: .live(viewId: "view-1"))
        XCTAssertEqual(replay, HTMLAppSessionRegistry<Page>.key(artifactId: "abc", version: 2, scope: .replay))
        XCTAssertEqual(live, HTMLAppSessionRegistry<Page>.key(artifactId: "ABC", version: 2, scope: .live(viewId: "view-1")))
        XCTAssertNotEqual(replay, live)
        XCTAssertNotEqual(live, HTMLAppSessionRegistry<Page>.key(artifactId: "abc", version: 2, scope: .live(viewId: "view-2")))
        XCTAssertNotEqual(live, HTMLAppSessionRegistry<Page>.key(artifactId: "abc", version: 3, scope: .live(viewId: "view-1")))
        XCTAssertNotEqual(
            HTMLAppSessionRegistry<Page>.key(artifactId: "b|2", version: 2, scope: .live(viewId: "a")),
            HTMLAppSessionRegistry<Page>.key(artifactId: "2", version: 2, scope: .live(viewId: "a|b"))
        )

        let shown = registry.value(for: "shown") { Page() }
        shown.visible = true
        let oldest = registry.value(for: "oldest") { Page() }
        let newer = registry.value(for: "newer") { Page() }
        XCTAssertTrue(registry.value(for: "oldest") { Page() } === oldest)

        let dropped = registry.evictHidden(keeping: 1, isVisible: { $0.visible })
        XCTAssertEqual(dropped.count, 1)
        XCTAssertTrue(dropped[0] === newer)
        XCTAssertEqual(registry.count, 2)

        XCTAssertEqual(registry.removeAll().count, 2)
        XCTAssertEqual(registry.count, 0)
    }

    func testAnArtifactAnswerReportsItsVersionOnlyWhenItHasOne() throws {
        func artifact(_ extra: String) throws -> HtmlArtifact {
            let json = """
            {"id":"\(UUID().uuidString)","kind":"html","title":"Planner","html":"<p>x</p>","sources":[],
             "createdAt":"2026-11-16T16:02:00.000Z","pinned":false\(extra)}
            """
            return try JSONDecoder().decode(HtmlArtifact.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try artifact(#","version":4"#).version, 4)
        XCTAssertNil(try artifact("").version)
        XCTAssertThrowsError(try artifact(#","version":0"#))
        XCTAssertThrowsError(try artifact(#","version":1.5"#))
    }

    func testOnlyTheSameArtifactAtTheSameVersionCountsAsARepeat() throws {
        func block(artifact: String, version: Int?, title: String = "Planner") throws -> ChatBlock {
            let versionKey = version.map { ",\"artifactVersion\":\($0)" } ?? ""
            let json = """
            {"version":1,"id":"\(UUID().uuidString)","type":"view"\(versionKey),"title":"\(title)",
             "source":{"label":"Jarvis","issuedAt":"2026-11-16T16:02:00Z"},"summary":"\(title)",
             "data":{"view":{"version":1,"title":"\(title)","renderer":"html-app","source":{"id":"html_generation","status":"complete"},
                             "data":{"artifactId":"\(artifact)"}}}}
            """
            return try JSONDecoder().decode(ChatBlock.self, from: Data(json.utf8))
        }
        let a = UUID().uuidString, b = UUID().uuidString
        let blocks = [
            try block(artifact: a, version: 1), try block(artifact: a, version: 1),
            try block(artifact: a, version: 2), try block(artifact: b, version: 1),
            try block(artifact: a, version: nil), try block(artifact: a, version: nil),
        ]

        XCTAssertEqual(blocks.withoutRepeatedHTMLApps.map(\.id), [0, 2, 3, 4, 5].map { blocks[$0].id })
    }
}
