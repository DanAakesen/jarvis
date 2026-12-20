import XCTest
@testable import JarvisCore

final class GeneratedHTMLAppDocumentTests: XCTestCase {
    func testPolicyLeavesTheAppNoWayToReachTheNetwork() {
        let directives = Dictionary(uniqueKeysWithValues: GeneratedHTMLAppDocument.contentSecurityPolicy
            .components(separatedBy: "; ").map { part -> (String, String) in
                let words = part.split(separator: " ", maxSplits: 1).map(String.init)
                return (words[0], words.count > 1 ? words[1] : "")
            })

        XCTAssertEqual(directives["default-src"], "'none'")
        XCTAssertEqual(directives["connect-src"], "'none'")
        XCTAssertEqual(directives["frame-src"], "'none'")
        XCTAssertEqual(directives["form-action"], "'none'")
        XCTAssertFalse(directives["img-src"]?.contains("http") ?? true)
        XCTAssertFalse(directives["font-src"]?.contains("http") ?? true)
        XCTAssertFalse(GeneratedHTMLAppDocument.contentSecurityPolicy.contains("https:"))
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

    func testChatShowsExactlyWhatThePageNeedsUpToPartOfTheScreen() {
        // Before the page reports, it gets the most it may take so a viewport-height layout is measured fairly.
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineHeight(containerHeight: 800, contentHeight: nil), 480)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineHeight(containerHeight: 500, contentHeight: nil), 300)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineHeight(containerHeight: 800, contentHeight: 150), 150)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineHeight(containerHeight: 800, contentHeight: 2_000), 480)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineHeight(containerHeight: 800, contentHeight: 0), 48)
        XCTAssertEqual(GeneratedHTMLAppDocument.inlineHeight(containerHeight: 40, contentHeight: 300), 48)
    }
}
