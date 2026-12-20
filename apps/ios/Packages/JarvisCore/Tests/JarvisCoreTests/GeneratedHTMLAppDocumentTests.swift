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

    func testLayoutReportsAreOnlyAcceptedWhenTheyAreCompleteAndUsable() {
        let valid: [String: Any] = ["p": 2, "n": 5, "h": 312.2, "v": 480.0, "w": NSNumber(value: 390)]
        XCTAssertEqual(
            GeneratedHTMLLayoutReport(message: valid),
            GeneratedHTMLLayoutReport(page: 2, sequence: 5, height: 313, viewportHeight: 480, viewportWidth: 390)
        )
        // A page far taller than a frame is reported as it is; only the frame is capped.
        XCTAssertEqual(GeneratedHTMLLayoutReport(message: valid.merging(["h": 90_000]) { $1 })?.height, 90_000)
        XCTAssertEqual(GeneratedHTMLLayoutReport(message: valid.merging(["h": 0]) { $1 })?.height, 0)
        for broken: [String: Any] in [
            valid.merging(["h": -4]) { $1 }, valid.merging(["h": Double.nan]) { $1 },
            valid.merging(["h": Double.infinity]) { $1 }, valid.merging(["h": 1e12]) { $1 },
            valid.merging(["v": 0]) { $1 }, valid.merging(["w": 0]) { $1 }, valid.merging(["w": "390"]) { $1 },
            valid.filter { $0.key != "p" }, valid.filter { $0.key != "n" }, valid.filter { $0.key != "v" },
        ] {
            XCTAssertNil(GeneratedHTMLLayoutReport(message: broken), "\(broken)")
        }
        // A bare number, the old format, is not a measurement.
        XCTAssertNil(GeneratedHTMLLayoutReport(message: 480.0))
        XCTAssertNil(GeneratedHTMLLayoutReport(message: nil))
    }

    func testChatStartsFromTheProbeAndThenShowsTheWholePage() {
        // Before the page reports it is laid out in the same viewport it always was.
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: 800), 480)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: 500), 300)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: 40), 48)

        XCTAssertNil(GeneratedHTMLInlineSizer().height)
        // A short page that fits the probe keeps its own size; reports that fit their viewport change nothing.
        var page = SimulatedPage(multiple: 0, fixed: 150)
        page.start()
        XCTAssertEqual(page.frame, 150)
        XCTAssertFalse(page.isHeld)
        var exact = SimulatedPage(multiple: 1, fixed: 0)
        exact.start()
        XCTAssertEqual(exact.frame, 480)
        XCTAssertEqual(exact.highestFrame, 480)
        XCTAssertFalse(exact.isHeld)
    }

    /// A page as the web view and the layout script see it: its raw height is `multiple` times the viewport (the
    /// frame) plus `fixed` plus `text` (which wraps, so it is `text * 390 / width`). It reports whenever the
    /// height, viewport or width changes, numbers its reports, and the reports are in flight until `deliver`ed, so
    /// a test can delay, reorder, repeat and strand them. There is no clock: the sizer has none either.
    private struct SimulatedPage {
        enum Order { case sent, newestFirst }

        var sizer = GeneratedHTMLInlineSizer()
        var multiple: Double
        var fixed: Double
        var text: Double
        var width = 390.0
        var highestFrame = 480.0
        var inFlight: [GeneratedHTMLLayoutReport] = []
        private var load = 0
        private var sequence = 0
        private var lastKey = ""
        private let probe = 480.0

        init(multiple: Double, fixed: Double = 0, text: Double = 0) {
            self.multiple = multiple
            self.fixed = fixed
            self.text = text
        }

        var frame: Double { sizer.height ?? probe }
        var isHeld: Bool { sizer.isViewportDependent }
        var host: GeneratedHTMLInlineSizer.HostSize { .init(height: frame, width: width) }

        /// What the page needs in the frame it is in now.
        var needs: Double { (multiple * frame + fixed + text * 390 / width).rounded(.up) }

        /// The page lays out and reports if anything it measures changed.
        mutating func measure() {
            highestFrame = max(highestFrame, frame)
            let key = "\(needs)|\(frame)|\(width)"
            guard key != lastKey else { return }
            lastKey = key
            sequence += 1
            inFlight.append(.init(
                page: load, sequence: sequence, height: needs, viewportHeight: frame, viewportWidth: width
            ))
        }

        /// The host hands one report to the sizer, sets the frame it answers with and the page lays out in it.
        mutating func deliver(_ report: GeneratedHTMLLayoutReport) {
            sizer.receive(report, host: host)
            measure()
        }

        /// Delivers everything in flight, and what that causes, until the page is quiet.
        mutating func settle(_ order: Order = .sent, duplicated: Bool = false) {
            for _ in 0..<400 {
                guard !inFlight.isEmpty else { return }
                let report = order == .sent ? inFlight.removeFirst() : inFlight.removeLast()
                deliver(report)
                if duplicated { deliver(report) }
            }
            XCTFail("the page never went quiet")
        }

        mutating func start() {
            load = sizer.page
            measure()
            settle()
        }

        /// A new load of the page; reports of the old one may still be in flight.
        mutating func reload() {
            load = sizer.newPage()
            lastKey = ""
            sequence = 0
            measure()
        }

        mutating func rotate(to newWidth: Double) {
            width = newWidth
            if sizer.viewportWidthChanged(newWidth) { remeasure() }
            measure()
        }

        mutating func remeasure() {
            lastKey = ""
            measure()
        }

        /// The page goes away or is expanded while a check is in flight and has to report again when it returns.
        mutating func interruptAndReturn() {
            sizer.interrupt()
            remeasure()
        }

        mutating func grow(by growth: Double) {
            fixed += growth
            measure()
        }
    }

    func testAPageSizedByTheViewportIsHeldAtTheProbeInsteadOfCompounding() {
        // 300vh in one body and three 100vh sections both need three times the frame, which would compound the
        // frame 480, 1440, 4320, 12960, 20000 if every report were followed. Far past the cap the unclamped height
        // still shows the proportion.
        for (multiple, fixed) in [(3.0, 0.0), (10.0, 0.0), (50.0, 0.0), (2.0, 150.0), (1.0, 40.0), (1.0, 300.0)] {
            var page = SimulatedPage(multiple: multiple, fixed: fixed)
            page.start()
            XCTAssertTrue(page.isHeld, "\(multiple)vh + \(fixed)")
            XCTAssertEqual(page.frame, 480, "\(multiple)vh + \(fixed)")
            XCTAssertLessThan(page.highestFrame, 505, "\(multiple)vh + \(fixed)")
        }
        // Content that is only partly sized by the viewport still reaches its height, at the fixed point.
        var half = SimulatedPage(multiple: 0.5, fixed: 800)
        half.start()
        XCTAssertFalse(half.isHeld)
        XCTAssertEqual(half.frame, 1_600)
        XCTAssertEqual(half.sizer.contentHeight, 1_600)
    }

    func testHowLateOrOutOfOrderReportsArriveChangesNothing() {
        // Without a clock the answer cannot depend on how long WebKit took; reversed, repeated and late reports
        // are matched by the viewport and the order they were made in, so none of them can compound the frame.
        for (order, duplicated) in [(SimulatedPage.Order.sent, false), (.newestFirst, false), (.sent, true), (.newestFirst, true)] {
            var held = SimulatedPage(multiple: 3)
            held.measure()
            held.settle(order, duplicated: duplicated)
            XCTAssertTrue(held.isHeld, "\(order) \(duplicated)")
            XCTAssertLessThan(held.highestFrame, 505, "\(order) \(duplicated)")

            var tall = SimulatedPage(multiple: 0, fixed: 3_000)
            tall.measure()
            tall.settle(order, duplicated: duplicated)
            XCTAssertEqual(tall.frame, 3_000, "\(order) \(duplicated)")
            XCTAssertFalse(tall.isHeld, "\(order) \(duplicated)")
        }

        // A burst of reports made before any is delivered, delivered newest first, still ends at the newest height.
        var page = SimulatedPage(multiple: 0, fixed: 400)
        page.start()
        for growth in [100.0, 100.0, 100.0] { page.grow(by: growth) }
        page.settle(.newestFirst)
        XCTAssertEqual(page.frame, 700)
    }

    func testAReloadOrRevisionOfAHeldPageIsMeasuredAtTheProbeNotAtTheLastFrame() {
        var page = SimulatedPage(multiple: 3)
        page.start()
        XCTAssertTrue(page.isHeld)

        // Each revision starts over at the probe: it is not laid out in the old frame, and the old load's late
        // reports, which it would have followed to 1440, 4320 and 12960, are for another page.
        for _ in 1...4 {
            page.remeasure()
            page.reload()
            XCTAssertNil(page.sizer.height)
            XCTAssertEqual(page.frame, 480)
            XCTAssertEqual(page.inFlight.count, 2)
            page.settle(.newestFirst)
            XCTAssertTrue(page.isHeld)
            XCTAssertEqual(page.frame, 480)
        }
        XCTAssertLessThan(page.highestFrame, 505)

        // Reloaded in the middle of a check, with its frame nudged, the new load still starts at the probe.
        var nudged = SimulatedPage(multiple: 3)
        nudged.measure()
        nudged.deliver(nudged.inFlight.removeFirst())
        XCTAssertEqual(nudged.frame, 504)
        nudged.reload()
        XCTAssertEqual(nudged.frame, 480)
        nudged.settle()
        XCTAssertTrue(nudged.isHeld)
        XCTAssertEqual(nudged.frame, 480)

        // A revision that is an ordinary tall page is read in full straight away.
        nudged.multiple = 0
        nudged.fixed = 2_500
        nudged.reload()
        nudged.settle()
        XCTAssertFalse(nudged.isHeld)
        XCTAssertEqual(nudged.frame, 2_500)
    }

    func testReportsForAnotherLoadViewportWidthOrAnOlderMomentAreIgnored() {
        var sizer = GeneratedHTMLInlineSizer()
        let host = GeneratedHTMLInlineSizer.HostSize(height: 480, width: 390)
        func report(_ n: Int, page: Int = 0, height: Double = 2_000, viewport: Double = 480, width: Double = 390) -> GeneratedHTMLLayoutReport {
            .init(page: page, sequence: n, height: height, viewportHeight: viewport, viewportWidth: width)
        }
        XCTAssertFalse(sizer.receive(report(1, page: 3), host: host))
        XCTAssertFalse(sizer.receive(report(1, width: 844), host: host))
        XCTAssertNil(sizer.contentHeight)
        // The first comparable report starts a check (a nudge to 504) ...
        XCTAssertTrue(sizer.receive(report(2), host: host))
        XCTAssertEqual(sizer.height, 504)
        // ... and an older report, a repeat, one for a viewport that is no longer the frame, or one for another
        // width are none of its business.
        XCTAssertFalse(sizer.receive(report(2, height: 9_000), host: host))
        XCTAssertFalse(sizer.receive(report(1, height: 9_000), host: host))
        XCTAssertFalse(sizer.receive(report(3, height: 9_000, viewport: 700), host: host))
        XCTAssertFalse(sizer.receive(report(4, height: 9_000, viewport: 504, width: 844), host: host))
        XCTAssertEqual(sizer.height, 504)
        // Only the answer for the nudged viewport counts, and it is a static page: followed to its height.
        XCTAssertTrue(sizer.receive(report(5, height: 2_000, viewport: 504), host: .init(height: 504, width: 390)))
        XCTAssertEqual(sizer.height, 2_000)
    }

    func testTallOrdinaryPagesAreReadInFullAndNeverHeld() {
        for fixed in [1_200.0, 3_000.0, 5_000.0, 12_000.0] {
            var page = SimulatedPage(multiple: 0, fixed: fixed)
            page.start()
            XCTAssertFalse(page.isHeld, "\(fixed)")
            XCTAssertEqual(page.frame, fixed, "\(fixed)")
        }

        // A static page taller than the report cap is shown at the cap, with its own scrolling inside.
        var capped = SimulatedPage(multiple: 0, fixed: 25_000)
        capped.start()
        XCTAssertFalse(capped.isHeld)
        XCTAssertEqual(capped.frame, GeneratedHTMLAppDocument.maximumReportedHeight)
        XCTAssertEqual(capped.highestFrame, GeneratedHTMLAppDocument.maximumReportedHeight)
        // What is cut stays on record, and the frame says it cannot show it, so Chat fades it out and points at
        // Expand; a page that is merely tall, or still growing, is not limited.
        XCTAssertEqual(capped.sizer.contentHeight, 25_000)
        XCTAssertTrue(capped.sizer.isFrameLimited)
        var tall = SimulatedPage(multiple: 0, fixed: 19_900)
        tall.start()
        XCTAssertFalse(tall.sizer.isFrameLimited)
        tall.grow(by: 6_000)
        tall.settle()
        XCTAssertTrue(tall.sizer.isFrameLimited)
        XCTAssertEqual(tall.sizer.contentHeight, 25_900)
        tall.fixed = 3_000
        tall.measure()
        tall.settle()
        XCTAssertEqual(tall.frame, 3_000)
        XCTAssertFalse(tall.sizer.isFrameLimited)
    }

    func testAPageThatBecomesViewportSizedLaterIsHeldAtTheProbeNotWhereItHappenedToBe() {
        // Content at first, 300vh later (after a delayed style or script): followed to 1440 as content, then
        // found to follow its viewport, and held at the probe, not at the 1440 it passed through.
        var settled = SimulatedPage(multiple: 1)
        settled.start()
        XCTAssertEqual(settled.frame, 480)
        settled.multiple = 3
        settled.measure()
        settled.settle()
        XCTAssertTrue(settled.isHeld)
        XCTAssertEqual(settled.frame, 480)
        XCTAssertEqual(settled.sizer.contentHeight, 1_440)
        XCTAssertTrue(settled.sizer.isFrameLimited)
        XCTAssertLessThan(settled.highestFrame, 1_513)

        // The same after a short stub, which had made the frame 48.
        var stub = SimulatedPage(multiple: 0, fixed: 40)
        stub.start()
        XCTAssertEqual(stub.frame, 48)
        stub.multiple = 3
        stub.fixed = 0
        stub.measure()
        stub.settle(.newestFirst)
        XCTAssertTrue(stub.isHeld)
        XCTAssertEqual(stub.frame, 480)
        XCTAssertEqual(stub.sizer.contentHeight, 1_440)
        XCTAssertLessThan(stub.highestFrame, 505)
    }

    func testAStubThatFillsItsViewportLaterIsIndistinguishableFromContentAndExpandIsItsWayIn() {
        // 40pt of content, then 100vh: at its 48pt frame the page reports exactly its frame, which is also what a
        // 48pt page reports. Nothing can tell them apart, so it stays small, with no fade (nothing is known to be
        // cut); Chat's Expand button, always there for an interactive answer, opens it in full.
        var page = SimulatedPage(multiple: 0, fixed: 40)
        page.start()
        page.multiple = 1
        page.fixed = 0
        page.measure()
        page.settle()
        XCTAssertEqual(page.frame, 48)
        XCTAssertFalse(page.sizer.isFrameLimited)
    }

    func testAnInsetThePageHadAtFirstAndNoLongerHasIsRecovered() {
        var sizer = GeneratedHTMLInlineSizer()
        func report(_ n: Int, height: Double, viewport: Double) -> GeneratedHTMLLayoutReport {
            .init(page: 0, sequence: n, height: height, viewportHeight: viewport, viewportWidth: 390)
        }
        // The first report is 20pt shorter than the frame: calibrated as an inset, and the page is followed.
        XCTAssertTrue(sizer.receive(report(1, height: 2_000, viewport: 460), host: .init(height: 480, width: 390)))
        XCTAssertEqual(sizer.height, 504)
        XCTAssertTrue(sizer.receive(report(2, height: 2_000, viewport: 484), host: .init(height: 504, width: 390)))
        XCTAssertEqual(sizer.height, 2_000)
        // The inset goes (the page now reports the whole frame): its reports are comparable again, and content
        // that grows afterwards is followed instead of being dropped for ever.
        XCTAssertFalse(sizer.receive(report(3, height: 2_000, viewport: 2_000), host: .init(height: 2_000, width: 390)))
        XCTAssertTrue(sizer.receive(report(4, height: 2_600, viewport: 2_000), host: .init(height: 2_000, width: 390)))
        XCTAssertEqual(sizer.height, 2_600)
    }

    func testRepeatedBurstsOfLateImagesAfterQuietGapsAreFollowedToTheirFullHeight() {
        var page = SimulatedPage(multiple: 0, fixed: 400)
        page.start()
        XCTAssertEqual(page.frame, 400)

        // Each burst is many steps and each is followed after a quiet gap; none of them freezes the page.
        for (index, growth) in [150.0, 90.0, 150.0, 220.0].enumerated() {
            for _ in 0..<12 {
                page.grow(by: growth)
                page.settle()
            }
            XCTAssertFalse(page.isHeld, "burst \(index)")
            XCTAssertEqual(page.frame, page.fixed, "burst \(index)")
        }

        // The same bursts on a page that was a viewport-sized page but turned into ordinary content.
        var revised = SimulatedPage(multiple: 0, fixed: 1_000)
        revised.start()
        revised.fixed = 2_000
        revised.measure()
        revised.settle()
        XCTAssertEqual(revised.frame, 2_000)

        // An animation reports every frame and ends at its true height.
        for _ in 0..<20 { revised.grow(by: 40) }
        revised.settle()
        XCTAssertEqual(revised.frame, 2_800)
        XCTAssertFalse(revised.isHeld)
    }

    func testRotationMeasuresTheNewWidthAndWrappedTextIsNotMistakenForAViewportPage() {
        // 1000pt of text at 390 wide is 463pt at 844 wide: this is wrapping, not a slope.
        var page = SimulatedPage(multiple: 0, text: 1_000)
        page.start()
        XCTAssertEqual(page.frame, 1_000)
        for width in [844.0, 390.0, 844.0, 390.0] {
            page.remeasure()
            page.rotate(to: width)
            page.settle(.newestFirst)
            XCTAssertFalse(page.isHeld, "\(width)")
            XCTAssertEqual(page.frame, (1_000 * 390 / width).rounded(.up), "\(width)")
        }

        // A page that is both wrapped text and 300vh is held again after a rotation, never five-fold taller.
        var held = SimulatedPage(multiple: 3, text: 600)
        held.start()
        XCTAssertTrue(held.isHeld)
        for width in [844.0, 390.0, 844.0] {
            held.rotate(to: width)
            held.settle(.newestFirst)
            XCTAssertTrue(held.isHeld, "\(width)")
        }
        XCTAssertLessThan(held.highestFrame, 505)

        // The page may report the new width before the host knows of it: that report cannot be compared, and the
        // host asks again when it does know.
        var early = SimulatedPage(multiple: 0, text: 1_000)
        early.start()
        early.width = 844
        early.measure()
        early.settle()
        XCTAssertEqual(early.frame, 1_000)
        XCTAssertTrue(early.sizer.viewportWidthChanged(844))
        early.remeasure()
        early.settle()
        XCTAssertEqual(early.frame, 463)

        // The same width again, or a sub-point difference, changes nothing.
        XCTAssertFalse(early.sizer.viewportWidthChanged(844.4))
        XCTAssertFalse(early.sizer.viewportWidthChanged(.nan))
        XCTAssertFalse(early.sizer.viewportWidthChanged(0))
    }

    func testAnInterruptedCheckIsDroppedAndRepeatedWhenThePageReturns() {
        // Scrolled away or expanded after the nudge: the frame goes back, the nudge's answer arrives late, and
        // the page reports again when it comes back. None of it releases the growth that was being held back.
        var page = SimulatedPage(multiple: 3)
        page.measure()
        page.deliver(page.inFlight.removeFirst())
        XCTAssertEqual(page.frame, 504)
        page.sizer.interrupt()
        XCTAssertEqual(page.frame, 480)
        page.settle()
        XCTAssertEqual(page.frame, 480)
        page.remeasure()
        page.settle()
        XCTAssertTrue(page.isHeld)
        XCTAssertLessThan(page.highestFrame, 505)

        // The same while it is being put back after the answer was proportional.
        var returning = SimulatedPage(multiple: 3)
        returning.measure()
        returning.deliver(returning.inFlight.removeFirst())
        returning.deliver(returning.inFlight.removeFirst())
        XCTAssertEqual(returning.frame, 480)
        returning.interruptAndReturn()
        returning.settle()
        XCTAssertTrue(returning.isHeld)
        XCTAssertEqual(returning.frame, 480)

        // A page that was followed to 2000 and then turned into viewport-sized content: the check's frame is
        // dropped, and the page is then held where it is first laid out, not at the 2000 it was followed to.
        var revised = SimulatedPage(multiple: 0, fixed: 1_000)
        revised.start()
        revised.multiple = 2
        revised.fixed = 0
        revised.measure()
        revised.deliver(revised.inFlight.removeFirst())
        XCTAssertEqual(revised.frame, 2_000)
        revised.deliver(revised.inFlight.removeFirst())
        XCTAssertEqual(revised.frame, 2_100)
        revised.interruptAndReturn()
        XCTAssertEqual(revised.frame, 2_000)
        revised.settle(.newestFirst)
        XCTAssertTrue(revised.isHeld)
        XCTAssertEqual(revised.frame, 480)
        XCTAssertLessThan(revised.highestFrame, 2_101)

        // Content that grew at the same viewport while the check was in flight is content, not a slope.
        var growing = SimulatedPage(multiple: 0, fixed: 1_000)
        growing.start()
        growing.grow(by: 400)
        growing.settle()
        XCTAssertEqual(growing.frame, 1_400)
    }

    func testShrinkingCollapsingAndExpandingFollowThePageBothWays() {
        var page = SimulatedPage(multiple: 0, fixed: 1_800)
        page.start()
        XCTAssertEqual(page.frame, 1_800)

        // A section collapses, then everything goes, then an accordion opens far past where it was.
        page.fixed = 500
        page.measure()
        page.settle()
        XCTAssertEqual(page.frame, 500)
        page.fixed = 0
        page.measure()
        page.settle()
        XCTAssertEqual(page.frame, 48)
        page.fixed = 3_200
        page.measure()
        page.settle()
        XCTAssertEqual(page.frame, 3_200)
        XCTAssertFalse(page.isHeld)
    }

    func testAHeldPageStaysAtItsFrameAndKeepsReportingItsContentHeight() {
        var page = SimulatedPage(multiple: 3)
        page.start()
        XCTAssertEqual(page.sizer.contentHeight, 1_440)
        page.fixed = 100
        page.measure()
        page.settle()
        XCTAssertEqual(page.frame, 480)
        XCTAssertEqual(page.sizer.contentHeight, 1_540)
        XCTAssertTrue(page.isHeld)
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
