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
        XCTAssertEqual(sizer.frameHeight(containerHeight: 800), 480)
        // A short reply keeps its own size, a tall page is never cut to part of the screen, and a page that
        // changes later (a tab, a section, a chart loading) follows in both directions.
        XCTAssertTrue(sizer.receive(150, at: 0))
        XCTAssertEqual(sizer.frameHeight(containerHeight: 800), 150)
        XCTAssertTrue(sizer.receive(0, at: 1))
        XCTAssertEqual(sizer.frameHeight(containerHeight: 800), 48)
        XCTAssertTrue(sizer.receive(2_400, at: 2))
        XCTAssertEqual(sizer.frameHeight(containerHeight: 40), 2_400)
        XCTAssertTrue(sizer.receive(GeneratedHTMLAppDocument.maximumReportedHeight, at: 3))
        XCTAssertFalse(sizer.receive(GeneratedHTMLAppDocument.maximumReportedHeight, at: 4))
        XCTAssertTrue(sizer.receive(900, at: 5))
        XCTAssertEqual(sizer.height, 900)
        XCTAssertFalse(sizer.isViewportDependent)
    }

    func testAnAnimatingPageEndsAtItsTrueHeight() {
        var sizer = GeneratedHTMLInlineSizer()
        sizer.receive(300, at: 0)
        // A transition reports every frame; the first steps are followed and the rest wait for the page to be quiet.
        for frame in 1...20 { sizer.receive(300 + Double(frame) * 40, at: 1 + Double(frame) * 0.016) }
        XCTAssertTrue(sizer.hasPending)
        XCTAssertLessThan(sizer.height ?? 0, 1_100)

        XCTAssertTrue(sizer.settle(at: 1.7))
        XCTAssertEqual(sizer.height, 1_100)
        XCTAssertFalse(sizer.hasPending)
        // Nothing answers that resize, so the page is not tied to its viewport and keeps following.
        XCTAssertTrue(sizer.receive(1_500, at: 3))
        XCTAssertFalse(sizer.isViewportDependent)
    }

    /// A page of `100vh` plus padding: whatever frame it is given, it reports 40 more. Returns the time after the
    /// run; the sizer is left holding a report, or held at its height.
    private func runViewportPage(_ sizer: inout GeneratedHTMLInlineSizer, from start: Double) -> Double {
        var time = start
        var frame = sizer.frameHeight(containerHeight: 800)
        for _ in 0..<40 {
            guard sizer.receive(frame + 40, at: time) else { break }
            frame = sizer.frameHeight(containerHeight: 800)
            time += 0.02
        }
        return time
    }

    func testAPageSizedByTheViewportStopsGrowingInsteadOfLoopingForEver() {
        var sizer = GeneratedHTMLInlineSizer()
        var time = runViewportPage(&sizer, from: 0)
        XCTAssertTrue(sizer.hasPending)
        XCTAssertEqual(sizer.height, 480 + 40 * Double(1 + GeneratedHTMLInlineSizer.maximumChainedSteps))

        // The page goes quiet and the held height is applied. One answer to that is not yet proof ...
        for cycle in 1..<GeneratedHTMLInlineSizer.loopCyclesBeforeHolding {
            time += GeneratedHTMLInlineSizer.settleInterval
            XCTAssertTrue(sizer.settle(at: time), "cycle \(cycle)")
            time += 0.02
            time = runViewportPage(&sizer, from: time)
            XCTAssertFalse(sizer.isViewportDependent)
            XCTAssertTrue(sizer.hasPending)
        }

        // ... the last answer shows that it follows its viewport, and it is held where it is.
        time += GeneratedHTMLInlineSizer.settleInterval
        XCTAssertTrue(sizer.settle(at: time))
        let settled = sizer.frameHeight(containerHeight: 800)
        XCTAssertFalse(sizer.receive(settled + 40, at: time + 0.02))
        XCTAssertTrue(sizer.isViewportDependent)
        XCTAssertEqual(sizer.height, settled)

        // It stays there, whatever the page reports, until a different page is loaded.
        XCTAssertFalse(sizer.receive(5_000, at: 60))
        XCTAssertEqual(sizer.height, settled)
        sizer.newPage()
        XCTAssertFalse(sizer.isViewportDependent)
        XCTAssertTrue(sizer.receive(700, at: 120))
        XCTAssertEqual(sizer.height, 700)
    }

    func testABurstOfLateImagesAndAnimationsNeverHoldsAnOrdinaryPage() {
        var sizer = GeneratedHTMLInlineSizer()
        sizer.receive(400, at: 0)
        // Images land in a burst well past the followed steps, the page goes quiet, and one more image lands right
        // after the settled resize: that is one answer, not a loop.
        var time = 1.0
        var reported = 400.0
        for _ in 0..<12 {
            reported += 150
            sizer.receive(reported, at: time)
            time += 0.02
        }
        XCTAssertTrue(sizer.hasPending)
        time += GeneratedHTMLInlineSizer.settleInterval
        XCTAssertTrue(sizer.settle(at: time))
        XCTAssertEqual(sizer.height, reported)
        reported += 150
        XCTAssertTrue(sizer.receive(reported, at: time + 0.05))
        XCTAssertFalse(sizer.isViewportDependent)

        // A page that then settles, and later grows again once more, is still followed in full.
        time += 5
        XCTAssertTrue(sizer.receive(reported + 600, at: time))
        XCTAssertEqual(sizer.height, reported + 600)

        // A shrink that answers a settled resize (a collapsing animation) starts the count over.
        for _ in 0..<12 { reported += 10; sizer.receive(reported, at: time); time += 0.02 }
        time += GeneratedHTMLInlineSizer.settleInterval
        XCTAssertTrue(sizer.settle(at: time))
        XCTAssertTrue(sizer.receive(300, at: time + 0.05))
        XCTAssertFalse(sizer.isViewportDependent)
        XCTAssertEqual(sizer.height, 300)
    }

    func testAHeldPageRecoversWhenTheWidthReallyChanges() {
        var sizer = GeneratedHTMLInlineSizer()
        XCTAssertFalse(sizer.viewportWidthChanged(390))
        var time = runViewportPage(&sizer, from: 0)
        for _ in 0..<GeneratedHTMLInlineSizer.loopCyclesBeforeHolding {
            time += GeneratedHTMLInlineSizer.settleInterval
            sizer.settle(at: time)
            time += 0.02
            time = runViewportPage(&sizer, from: time)
        }
        XCTAssertTrue(sizer.isViewportDependent)
        let held = sizer.height

        // The same width again, or a sub-point difference, changes nothing.
        XCTAssertFalse(sizer.viewportWidthChanged(390))
        XCTAssertFalse(sizer.viewportWidthChanged(390.3))
        XCTAssertTrue(sizer.isViewportDependent)
        XCTAssertEqual(sizer.height, held)

        // A rotation releases it: its latest report is applied at once, and it can be held again if it loops.
        XCTAssertTrue(sizer.viewportWidthChanged(844))
        XCTAssertFalse(sizer.isViewportDependent)
        XCTAssertTrue(sizer.receive((held ?? 0) + 500, at: time + 10))
        XCTAssertEqual(sizer.height, (held ?? 0) + 500)
        XCTAssertFalse(sizer.viewportWidthChanged(.nan))
        XCTAssertFalse(sizer.viewportWidthChanged(0))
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
