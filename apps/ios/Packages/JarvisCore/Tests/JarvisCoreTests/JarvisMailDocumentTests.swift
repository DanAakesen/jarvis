import XCTest
@testable import JarvisCore

/// A synthetic receipt with the structure of a real one (#2939): nine tables, four of them 700 wide inside full-width
/// ones, a responsive style block, a hidden preheader, three hosted pictures (30%, fluid 700 and 120 wide) and a
/// download link styled inline and by class. No real content or addresses.
let jarvisMailReceiptFixture = """
<html><head><meta name="viewport" content="width=device-width"><style type="text/css">
  body { margin: 0; padding: 0; width: 100% !important; min-width: 100%; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table { border-collapse: collapse; border-spacing: 0; mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  td { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  img { border: 0; line-height: 100%; outline: none; text-decoration: none; -ms-interpolation-mode: bicubic; }
  a[x-apple-data-detectors] { color: inherit !important; text-decoration: none !important; }
  #outlook a { padding: 0; }
  .ExternalClass, .ExternalClass p, .ExternalClass td, .ExternalClass div { line-height: 100%; }
  .wrapper { width: 100%; table-layout: fixed; background-color: #f6f9fc; }
  .container { width: 700px; max-width: 700px; margin: 0 auto; background-color: #ffffff; }
  .header { padding-top: 32px; padding-bottom: 24px; }
  .header-logo { display: block; }
  .banner { display: block; }
  .pad { padding-left: 40px; padding-right: 40px; }
  .section { padding-top: 24px; padding-bottom: 24px; }
  .title { font-size: 20px; line-height: 28px; font-weight: 600; color: #1a1f36; }
  .amount { font-size: 36px; line-height: 44px; font-weight: 600; color: #1a1f36; }
  .label { font-size: 12px; line-height: 16px; color: #697386; text-transform: uppercase; letter-spacing: 0.4px; }
  .value { font-size: 14px; line-height: 20px; color: #1a1f36; white-space: nowrap; }
  .items { width: 100%; table-layout: auto; }
  .item-name { font-size: 14px; line-height: 20px; color: #3c4257; padding-top: 8px; padding-bottom: 8px; }
  .item-price { font-size: 14px; line-height: 20px; color: #3c4257; text-align: right; white-space: nowrap; }
  .divider { border-top: 1px solid #e3e8ee; }
  .button { display: inline-block; font-size: 15px; line-height: 20px; font-weight: 600; text-decoration: none; }
  .footer-text { font-size: 12px; line-height: 18px; color: #8792a2; }
  .hide-desktop { display: none; max-height: 0; overflow: hidden; }
  @media only screen and (max-width: 720px) {
    .container { width: 100% !important; max-width: 100% !important; }
    .fluid { width: 100% !important; max-width: 100% !important; height: auto !important; }
    .pad { padding-left: 20px !important; padding-right: 20px !important; }
    .stack { table-layout: fixed !important; width: 100% !important; }
    .stack td.col { display: block !important; width: 100% !important; box-sizing: border-box; text-align: left !important; padding-bottom: 12px !important; }
    .amount { font-size: 28px !important; line-height: 34px !important; }
    .header { padding-top: 24px !important; padding-bottom: 16px !important; }
    .section { padding-top: 16px !important; padding-bottom: 16px !important; }
  }
  @media only screen and (max-width: 400px) {
    .pad { padding-left: 12px !important; padding-right: 12px !important; }
    .title { font-size: 18px !important; line-height: 24px !important; }
    .button { display: block !important; text-align: center !important; }
    .items td { font-size: 13px !important; }
    .hide-mobile { display: none !important; }
  }
</style></head>
<body style="margin:0;padding:0;background-color:#f6f9fc;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">Your receipt from Example Shop #0000-0000</div>
<table width="100%" cellpadding="0" cellspacing="0" border="0" class="wrapper"><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container"><tr><td class="pad header">
<img data-jarvis-src="https://images.example.test/logo.png" width="30%" alt="Example Shop" class="header-logo">
</td></tr></table></td></tr></table>
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container"><tr><td>
<img data-jarvis-src="https://images.example.test/banner.png" width="700" style="width: 100%; max-width: 700px; height: auto;" alt="" class="banner fluid">
</td></tr></table></td></tr></table>
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container stack">
<tr><td class="pad section col"><div class="label">Amount paid</div><div class="amount">DKK 1,234.00</div></td>
<td class="pad section col"><div class="label">Date paid</div><div class="value">28 December 2026</div></td>
<td class="pad section col"><div class="label">Payment method</div><div class="value">Card ending 0000</div></td></tr>
<tr><td colspan="3" class="pad section col" align="center">
<a href="https://pay.example.test/receipt/pdf" class="button" style="display:inline-block;padding:12px 24px;background-color:#635bff;color:#ffffff;border-radius:6px;text-decoration:none;">Download receipt</a>
</td></tr></table></td></tr></table>
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container"><tr><td class="pad section divider" align="center">
<table cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<img data-jarvis-src="https://images.example.test/badge.png" width="120" alt="Powered by Example">
<div class="footer-text">Questions? Contact us at help@example.test.</div>
</td></tr></table></td></tr></table></td></tr></table>
</body></html>
"""

final class JarvisMailDocumentTests: XCTestCase {
    func testAnOpenReceiptLoadsItsThreeHostedPicturesAndKeepsItsLayout() {
        let page = JarvisMailDocument.page(jarvisMailReceiptFixture)
        XCTAssertTrue(page.contains("default-src 'none'; img-src data: https:; style-src 'unsafe-inline'"))
        XCTAssertEqual(page.components(separatedBy: #"<img src="https://images.example.test/"#).count, 4)
        XCTAssertFalse(page.contains("data-jarvis-src"))
        XCTAssertTrue(page.hasSuffix(jarvisMailReceiptFixture.replacingOccurrences(of: "data-jarvis-src", with: "src")),
                      "nothing else in the sender's layout changes")
    }

    func testOnlyHostedHTTPSImagesWithoutASourceGetOne() {
        let edges = #"<IMG alt="Card > ending" data-jarvis-src='https://x.example.test/c.png'><img data-jarvis-src="http://insecure.example.test/p.gif">"#
        let loaded = JarvisMailDocument.page(edges)
        XCTAssertTrue(loaded.contains(#"<IMG alt="Card > ending" src='https://x.example.test/c.png'>"#))
        XCTAssertTrue(loaded.contains(#"<img data-jarvis-src="http://insecure.example.test/p.gif">"#))
        for untouched in [#"<img src="data:image/png;base64,AA==" data-jarvis-src="https://x.example.test/a">"#,
                          "<p>data-jarvis-src=\"https://x.example.test\"</p>"] {
            XCTAssertTrue(JarvisMailDocument.page(untouched).hasSuffix(untouched), untouched)
        }
    }

    func testTheNetworkRulesAllowOnlyHTTPSPicturesAndNoCookies() throws {
        let rules = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(JarvisMailDocument.contentRules.utf8))
            as? [[String: [String: Any]]])
        XCTAssertEqual(rules.map { $0["action"]?["type"] as? String },
                       ["block", "ignore-previous-rules", "block-cookies"])
        XCTAssertEqual(rules[1]["trigger"]?["resource-type"] as? [String], ["image"])
        XCTAssertEqual(rules[1]["trigger"]?["url-filter"] as? String, "^https://")
    }

    func testOnlyATapLeavesTheMailAndOnlyForWebMailOrPhone() throws {
        func url(_ value: String) throws -> URL { try XCTUnwrap(URL(string: value)) }
        for link in ["https://pay.example.test/receipt", "mailto:help@example.test", "tel:+4500000000"] {
            XCTAssertEqual(JarvisMailDocument.navigation(to: try url(link), isTap: true, isMainFrame: true),
                           .open(try url(link)), link)
        }
        for link in ["jarvis-widget://messages-proof", "javascript:alert(1)", "data:text/html,x", "file:///etc",
                     "about:blank#top", "shortcuts://run-shortcut", "https:relative"] {
            XCTAssertEqual(JarvisMailDocument.navigation(to: try url(link), isTap: true, isMainFrame: true),
                           .refuse, link)
        }
        XCTAssertEqual(JarvisMailDocument.navigation(to: try url("https://pay.example.test/receipt.pdf"),
                                                     isTap: false, isMainFrame: true), .refuse,
                       "a refresh or redirect downloads nothing")
        XCTAssertEqual(JarvisMailDocument.navigation(to: try url("about:blank"), isTap: false, isMainFrame: true),
                       .load)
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

        // After a failed picture is replaced, the same measurement counts again.
        var shrunk = JarvisMailDocumentFit()
        XCTAssertTrue(shrunk.measure(contentWidth: 390, contentHeight: 900, width: 390))
        shrunk.forgetHeight()
        XCTAssertTrue(shrunk.measure(contentWidth: 390, contentHeight: 900, width: 390))

        // Pictures arriving one by one in equal small steps must not leave the last one cut off.
        var arriving = JarvisMailDocumentFit()
        for step in 0...13 {
            _ = arriving.measure(contentWidth: 390, contentHeight: 500 + 32 * Double(step), width: 390)
        }
        XCTAssertEqual(arriving.height, 884)
        arriving.loadingFinished()
        XCTAssertTrue(arriving.measure(contentWidth: 390, contentHeight: 916, width: 390))
        XCTAssertEqual(arriving.height, 916)
    }
}
