import XCTest
@testable import JarvisCore

/// A synthetic receipt shaped like a real one: nested tables, inline styles, responsive CSS, a hidden preheader, a
/// download link styled as a button, three hosted pictures and one embedded (CID) picture. No real addresses.
private let receipt = """
<html><head><style>
@media only screen and (max-width: 600px) { .wrap { width: 100% !important; } .stack td { display: block !important; } }
</style></head><body style="margin:0;background:#f6f9fc">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">Your receipt from Example Shop</div>
<table width="100%"><tr><td><table class="wrap" width="600" style="background:#ffffff">
<tr><td><table><tr><td><img data-jarvis-src="https://images.example.test/logo.png" alt="Example Shop" width="120"></td></tr></table></td></tr>
<tr><td><table><tr><td style="background:#635bff;color:#ffffff">Receipt</td></tr></table></td></tr>
<tr><td><table class="stack"><tr><td>Amount paid</td><td>Date paid</td></tr></table></td></tr>
<tr><td><table><tr><td><IMG alt="Card > ending 0000" data-jarvis-src='https://images.example.test/card.png'> 0000</td></tr></table></td></tr>
<tr><td><table><tr><td><a href="https://pay.example.test/receipt/pdf" style="display:inline-block;padding:12px 20px;background:#635bff;color:#ffffff">Download receipt</a></td></tr></table></td></tr>
<tr><td><table><tr><td><img src="data:image/png;base64,iVBORw0KGgo=" alt="Stamp"></td></tr></table></td></tr>
<tr><td><table><tr><td><img data-jarvis-src="https://images.example.test/footer.png" alt=""><img data-jarvis-src="http://insecure.example.test/pixel.gif"></td></tr></table></td></tr>
</table></td></tr></table></body></html>
"""

final class JarvisMailDocumentTests: XCTestCase {
    func testABlockedReceiptKeepsItsLayoutAndCanFetchNothing() {
        let page = JarvisMailDocument.page(receipt, loadsRemotePictures: false)
        XCTAssertTrue(page.hasSuffix(receipt), "the sender's layout is untouched")
        XCTAssertTrue(page.contains("default-src 'none'; img-src data:; style-src 'unsafe-inline'"))
        XCTAssertFalse(page.contains(#" src="https"#))
    }

    func testLoadingPicturesGivesASourceOnlyToHostedHTTPSImages() {
        XCTAssertTrue(JarvisMailDocument.hasRemotePictures(receipt))
        let page = JarvisMailDocument.page(receipt, loadsRemotePictures: true)
        XCTAssertTrue(page.contains("img-src data: https:;"))
        XCTAssertTrue(page.contains(#"<img src="https://images.example.test/logo.png""#))
        XCTAssertTrue(page.contains(#"<IMG alt="Card > ending 0000" src='https://images.example.test/card.png'>"#))
        XCTAssertTrue(page.contains(#"<img src="https://images.example.test/footer.png""#))
        XCTAssertTrue(page.contains(#"data-jarvis-src="http://insecure.example.test/pixel.gif""#))
        XCTAssertEqual(page.components(separatedBy: "data-jarvis-src").count, 2, "only the insecure one is left")

        let embedded = #"<p>Data</p><img src="data:image/png;base64,AA==" data-jarvis-src="https://x.example.test/a">"#
        XCTAssertFalse(JarvisMailDocument.hasRemotePictures(embedded), "a picture with a source keeps it")
        XCTAssertFalse(JarvisMailDocument.hasRemotePictures("<p>data-jarvis-src=\"https://x.example.test\"</p>"))
    }

    func testTheNetworkRulesBlockEveryLoadExceptAskedForPictures() throws {
        func rules(_ loads: Bool) throws -> [[String: [String: Any]]] {
            let data = Data(JarvisMailDocument.contentRules(loadsRemotePictures: loads).utf8)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: [String: Any]]])
        }
        XCTAssertEqual(try rules(false).map { $0["action"]?["type"] as? String }, ["block"])
        let allowed = try rules(true)
        XCTAssertEqual(allowed.map { $0["action"]?["type"] as? String }, ["block", "ignore-previous-rules"])
        XCTAssertEqual(allowed[1]["trigger"]?["resource-type"] as? [String], ["image"])
        XCTAssertEqual(allowed[1]["trigger"]?["url-filter"] as? String, "^https://")
    }

    func testAnEmailCanOpenOnlyWebMailAndPhoneLinks() throws {
        for link in ["https://pay.example.test/receipt", "mailto:help@example.test", "tel:+4500000000"] {
            XCTAssertNotNil(JarvisMailDocument.externalLink(try XCTUnwrap(URL(string: link))), link)
        }
        for link in ["jarvis-widget://messages-proof", "javascript:alert(1)", "data:text/html,x", "file:///etc",
                     "about:blank#top", "shortcuts://run-shortcut", "https:relative"] {
            XCTAssertNil(JarvisMailDocument.externalLink(try XCTUnwrap(URL(string: link))), link)
        }
    }

    func testAWideLayoutIsZoomedToFitAndASelfGrowingPageStops() {
        var fit = JarvisMailDocumentFit()
        XCTAssertTrue(fit.measure(contentWidth: 600, contentHeight: 500, width: 390))
        XCTAssertEqual(fit.zoom, 0.65, accuracy: 0.001)
        XCTAssertTrue(fit.measure(contentWidth: 390, contentHeight: 900, width: 390))
        XCTAssertEqual([fit.zoom, fit.height], [0.65, 900])
        XCTAssertFalse(fit.measure(contentWidth: 390, contentHeight: 900, width: 390))

        var height = fit.height
        for _ in 0..<40 {
            guard fit.measure(contentWidth: 390, contentHeight: height + 16, width: 390) else { break }
            height = fit.height
        }
        XCTAssertLessThan(fit.height, 900 + 16 * 14)
    }
}
