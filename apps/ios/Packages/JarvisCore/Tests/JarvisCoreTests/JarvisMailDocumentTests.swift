import XCTest
@testable import JarvisCore

/// The service's exact answer (backend 792119c34) for a synthetic receipt with the structure of a real one (#2939):
/// nine tables, four of them 700 wide inside full-width ones, a responsive style block, a hidden preheader, three
/// hosted pictures (30%, fluid 700 and 120 wide) and a download link styled inline and by class. No real content.
let jarvisMailReceiptFixture = """
<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><style>:where(html){color-scheme:light}:where(body){margin:0;overflow-wrap:break-word}:where(img,table,div,td,th,center){max-width:100%}:where(img[height]:not([width])){object-fit:contain}:where(img[data-jarvis-scale]){height:auto}@media (max-width:700px){:where(table,div,td,th){box-sizing:border-box}}@media (max-width:800px){:where(table:not([width]):has(table[width="700"],hr[width="700"])){width:min(700px,100%)}:where(table[width="700"],hr[width="700"]){width:min(700px,100%)}}</style><style>body{margin:0;padding:0;width:100%!important;min-width:100%;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
table{border-collapse:collapse;border-spacing:0}
td{font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif}
img{border:0;line-height:100%;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic}
a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important}
#outlook a{padding:0}
.ExternalClass,.ExternalClass p,.ExternalClass td,.ExternalClass div{line-height:100%}
.wrapper{width:100%;table-layout:fixed;background-color:#f6f9fc}
.container{width:700px;max-width:min(700px,100%);margin:0 auto;background-color:#ffffff}
@media (max-width:800px){:where(table:not([width]):has(.container)){width:min(700px,100%)}.container:where(:not(img,td,th,col,colgroup,tr,thead,tbody,tfoot)){width:min(700px,100%)}}
.header{padding-top:32px;padding-bottom:24px}
.header-logo{display:block}
.banner{display:block}
.pad{padding-left:40px;padding-right:40px}
.section{padding-top:24px;padding-bottom:24px}
.title{font-size:20px;line-height:28px;font-weight:600;color:#1a1f36}
.amount{font-size:36px;line-height:44px;font-weight:600;color:#1a1f36}
.label{font-size:12px;line-height:16px;color:#697386;text-transform:uppercase;letter-spacing:0.4px}
.value{font-size:14px;line-height:20px;color:#1a1f36;white-space:nowrap}
.items{width:100%;table-layout:auto}
.item-name{font-size:14px;line-height:20px;color:#3c4257;padding-top:8px;padding-bottom:8px}
.item-price{font-size:14px;line-height:20px;color:#3c4257;text-align:right;white-space:nowrap}
.divider{border-top:1px solid #e3e8ee}
.button{display:inline-block;font-size:15px;line-height:20px;font-weight:600;text-decoration:none}
.footer-text{font-size:12px;line-height:18px;color:#8792a2}
.hide-desktop{display:none;max-height:0;overflow:hidden}
@media only screen and (max-width: 720px){.container{width:100%!important;max-width:100%!important}
.fluid{width:100%!important;max-width:100%!important;height:auto!important}
.pad{padding-left:20px!important;padding-right:20px!important}
.stack{table-layout:fixed!important;width:100%!important}
.stack td.col{display:block!important;width:100%!important;box-sizing:border-box;text-align:left!important;padding-bottom:12px!important}
.amount{font-size:28px!important;line-height:34px!important}
.header{padding-top:24px!important;padding-bottom:16px!important}
.section{padding-top:16px!important;padding-bottom:16px!important}}
@media only screen and (max-width: 400px){.pad{padding-left:12px!important;padding-right:12px!important}
.title{font-size:18px!important;line-height:24px!important}
.button{display:block!important;text-align:center!important}
.items td{font-size:13px!important}
.hide-mobile{display:none!important}}</style></head><body style="margin:0;padding:0;background-color:#f6f9fc">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">Your receipt from Example Shop #0000-0000</div>
<table width="100%" cellpadding="0" cellspacing="0" border="0" class="wrapper"><tbody><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container"><tbody><tr><td class="pad header">
<img width="30%" alt="Example Shop" class="header-logo" data-jarvis-src="https://images.example.test/logo.png" referrerpolicy="no-referrer">
</td></tr></tbody></table></td></tr></tbody></table>
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tbody><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container"><tbody><tr><td>
<img width="700" style="width:100%;max-width:min(700px,100%);height:auto" alt="" class="banner fluid" data-jarvis-src="https://images.example.test/banner.png" referrerpolicy="no-referrer">
</td></tr></tbody></table></td></tr></tbody></table>
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tbody><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container stack">
<tbody><tr><td class="pad section col"><div class="label">Amount paid</div><div class="amount">DKK 1,234.00</div></td>
<td class="pad section col"><div class="label">Date paid</div><div class="value">28 December 2026</div></td>
<td class="pad section col"><div class="label">Payment method</div><div class="value">Card ending 0000</div></td></tr>
<tr><td colspan="3" class="pad section col" align="center">
<a class="button" style="display:inline-block;padding:12px 24px;background-color:#635bff;color:#ffffff;border-radius:6px;text-decoration:none" href="https://pay.example.test/receipt/pdf" target="_blank" rel="noopener noreferrer">Download receipt</a>
</td></tr></tbody></table></td></tr></tbody></table>
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tbody><tr><td align="center">
<table width="700" cellpadding="0" cellspacing="0" border="0" class="container"><tbody><tr><td class="pad section divider" align="center">
<table cellpadding="0" cellspacing="0" border="0"><tbody><tr><td align="center">
<img width="120" alt="Powered by Example" data-jarvis-src="https://images.example.test/badge.png" referrerpolicy="no-referrer">
<div class="footer-text">Questions? Contact us at help@example.test.</div>
</td></tr></tbody></table></td></tr></tbody></table></td></tr></tbody></table>
</body></html>
"""

final class JarvisMailDocumentTests: XCTestCase {
    func testAnOpenReceiptLoadsItsThreeHostedPicturesAndKeepsItsLayout() {
        let page = JarvisMailDocument.page(jarvisMailReceiptFixture)
        XCTAssertTrue(page.contains("default-src 'none'; img-src data: https:; style-src 'unsafe-inline'"))
        XCTAssertEqual(page.components(separatedBy: #" src="https://images.example.test/"#).count, 4)
        XCTAssertFalse(page.contains("data-jarvis-src"))
        let sent = jarvisMailReceiptFixture.replacingOccurrences(
            of: #"<meta name="viewport" content="width=device-width, initial-scale=1">"#, with: ""
        )
        XCTAssertTrue(page.hasSuffix(sent.replacingOccurrences(of: "data-jarvis-src", with: "src")),
                      "nothing else in the sender's layout changes but its viewport")
    }

    func testOnlyHostedHTTPSImagesWithoutASourceGetOne() {
        // The service's markup for a picture it lets shrink, with a bare attribute before the source.
        let scaled = #"<img width="400" height="30" alt="Banner" style="aspect-ratio:400/30" data-jarvis-scale data-jarvis-src="https://images.example.org/banner.png?v=2" referrerpolicy="no-referrer">"#
        XCTAssertTrue(JarvisMailDocument.page(scaled)
            .hasSuffix(scaled.replacingOccurrences(of: "data-jarvis-src", with: "src")))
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

    func testThePageGivesTheMailNoColoursOfItsOwn() {
        let mail = ##"<body bgcolor="#102a43">Receipt</body>"##
        let own = JarvisMailDocument.page(mail).replacingOccurrences(of: mail, with: "")
        XCTAssertFalse(own.contains("background"), "it would outrank the sender's bgcolor")
        XCTAssertFalse(own.contains("color:"), "it would outrank the sender's text colour")
    }

    /// A mail may force every element visible; no style text, its own or Jarvis's, may become part of the page.
    func testStylesNeverShowAsText() {
        XCTAssertTrue(JarvisMailDocument.page("<style>*{display:block}</style>")
            .contains(":root head, :root style { display: none !important; }"))
        XCTAssertTrue(JarvisMailDocument.fit.contains("document.head.appendChild(document.createElement('style'))"))
        XCTAssertFalse(JarvisMailDocument.fit.contains("body.appendChild"), "the fit style stays out of the body")
    }

    func testThePageControlsItsOwnViewport() {
        let page = JarvisMailDocument.page(jarvisMailReceiptFixture)
        XCTAssertEqual(page.components(separatedBy: #"name="viewport""#).count, 2, "the sender's is removed")
        XCTAssertTrue(page.contains("initial-scale=1, minimum-scale=1, maximum-scale=1"))
    }

    func testAPassingDefaultWidthIsNeverShownAndNothingCompounds() {
        var sizing = JarvisMailDocumentSizing()
        // WKWebView's width before the viewport applies.
        XCTAssertFalse(sizing.take(JarvisMailDocumentMeasure(viewport: 980, natural: 980, height: 300), viewWidth: 440))
        XCTAssertFalse(sizing.isReady)
        let shown = JarvisMailDocumentMeasure(viewport: 440, natural: 440, height: 900)
        XCTAssertTrue(sizing.take(shown, viewWidth: 440))
        for _ in 0..<5 { XCTAssertFalse(sizing.take(shown, viewWidth: 440)) }
        XCTAssertFalse(sizing.take(JarvisMailDocumentMeasure(viewport: 980, natural: 980, height: 300), viewWidth: 440))
        XCTAssertEqual([sizing.height, sizing.isReady ? 1 : 0], [900, 1])
        // Late pictures grow the page and a removed one shrinks it, both measured directly.
        XCTAssertTrue(sizing.take(JarvisMailDocumentMeasure(viewport: 440, natural: 440, height: 1400), viewWidth: 440))
        XCTAssertTrue(sizing.take(shown, viewWidth: 440))
        // Rotated: measured again at the new width.
        XCTAssertTrue(sizing.take(JarvisMailDocumentMeasure(viewport: 920, natural: 920, height: 600), viewWidth: 920))
        XCTAssertEqual(sizing.height, 600)
    }

    func testASelfGrowingPageStopsAndPicturesArrivingOneByOneDoNot() {
        var sizing = JarvisMailDocumentSizing()
        func take(_ height: Double) -> Bool {
            sizing.take(JarvisMailDocumentMeasure(viewport: 390, natural: 390, height: height), viewWidth: 390)
        }
        XCTAssertTrue(take(500))
        // Sized by the view's own height: each time the view grows, the page asks for 16 points more.
        for _ in 0..<40 { guard take(sizing.height + 16) else { break } }
        XCTAssertLessThan(sizing.height, 500 + 16 * 14)

        var arriving = JarvisMailDocumentSizing()
        for step in 0...13 {
            _ = arriving.take(JarvisMailDocumentMeasure(viewport: 390, natural: 390, height: 500 + 32 * Double(step)),
                              viewWidth: 390)
        }
        XCTAssertEqual(arriving.height, 884)
        arriving.loadingFinished()
        XCTAssertTrue(arriving.take(JarvisMailDocumentMeasure(viewport: 390, natural: 390, height: 916), viewWidth: 390))
    }

    func testAMeasureComesOnlyFromTheFitScriptsAnswer() {
        let answer: [String: Any] = ["viewport": NSNumber(value: 440), "natural": NSNumber(value: 700),
                                     "height": NSNumber(value: 812),
                                     "paper": [NSNumber(value: 16), NSNumber(value: 42), NSNumber(value: 67)]]
        XCTAssertEqual(JarvisMailDocumentMeasure(answer),
                       JarvisMailDocumentMeasure(viewport: 440, natural: 700, height: 812, paper: [16, 42, 67]))
        XCTAssertNil(JarvisMailDocumentMeasure(NSNull()), "still parsing")
    }
}
