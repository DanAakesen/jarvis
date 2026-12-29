import Foundation

/// The rules for showing an email's own layout: what may load, where a link may go and how the page fits the phone.
/// The service sends an allowlisted page without active content; these rules do not rely on that.
public enum JarvisMailDocument {
    /// The page as it is rendered, for a message Dan has open and nothing else. Its hosted HTTPS pictures load at once
    /// (Dan's choice, though it can tell the sender the mail was opened); no other network load, script, form or frame
    /// does. The page keeps the sender's colours on white. It is laid out at the view's width and never scaled by the
    /// web view; `fit` scales only content that is wider than the phone.
    public static func page(_ html: String) -> String {
        """
        <!DOCTYPE html>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <meta http-equiv="x-dns-prefetch-control" content="off">
        <meta name="referrer" content="no-referrer">
        <meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1">
        <meta name="color-scheme" content="light">
        <style>
        :root { color-scheme: light; }
        html, body { height: auto !important; min-height: 0 !important; overflow: visible !important; }
        body { margin: 0; background: #fff; color: #000; font-family: -apple-system, sans-serif;
               overflow-wrap: break-word; -webkit-text-size-adjust: 100%; }
        /* Weightless defaults: whatever the sender says wins. A picture with its own height is left alone. */
        :where(body:not(:has(table))) { padding: 12px; line-height: 1.4; }
        :where(img:not([height]), table) { max-width: 100%; }
        :where(pre) { white-space: pre-wrap; }
        </style>

        """ + loadingPictures(withoutViewport(html))
    }

    /// Only the page's own viewport applies; the sender's would otherwise come later and win.
    static func withoutViewport(_ html: String) -> String {
        html.replacingOccurrences(of: #"<meta\b[^>]*\bname\s*=\s*["']?viewport\b[^>]*>"#, with: "",
                                  options: [.regularExpression, .caseInsensitive])
    }

    /// Run by the app, never by the mail, after the page is parsed and again whenever it may have changed. It first
    /// undoes its own earlier scaling, so an early or passing wide layout never stays shrunk. A picture wider than the
    /// screen is narrowed to it; only content still wider than the screen is scaled down to fit. Answers `null` while
    /// the page is being parsed, else the viewport width, the unscaled content width and the height as shown.
    public static let fit = """
    (() => { const root = document.documentElement, body = document.body;
    if (!body || document.readyState === 'loading') return null;
    const own = document.getElementById('jarvis-fit') || body.appendChild(Object.assign(document.createElement('style'),
    { id: 'jarvis-fit' }));
    own.textContent = '';
    for (const image of document.images) if (image.getBoundingClientRect().width > root.clientWidth + 1) {
    image.style.setProperty('max-width', '100vw', 'important'); image.style.setProperty('height', 'auto', 'important'); }
    const viewport = root.clientWidth, natural = Math.max(root.scrollWidth, body.scrollWidth);
    if (natural > viewport + 1) { const scale = Math.max(0.25, viewport / natural);
    const rule = extra => 'html > body { width: ' + natural + 'px !important; min-width: ' + natural + 'px !important; ' +
    'margin-right: ' + (viewport - natural) + 'px !important; transform: scale(' + scale + ') !important; ' +
    'transform-origin: 0 0 !important; ' + extra + '}';
    own.textContent = rule('');
    own.textContent = rule('margin-bottom: ' + -(body.offsetHeight * (1 - scale)) + 'px !important; '); }
    return { viewport, natural, height: Math.ceil(root.getBoundingClientRect().height) }; })()
    """

    /// Run by the app after loading, never by the mail: a hosted picture that failed becomes its description, so it
    /// leaves no empty box. Answers how many it replaced.
    public static let replaceFailedPictures = """
    (() => { const failed = [...document.querySelectorAll('img[src^="https:" i]')].filter(i => i.complete && !i.naturalWidth);
    failed.forEach(i => i.replaceWith(i.alt)); return failed.length; })()
    """

    /// The same limit below the page's own policy: only HTTPS images leave the phone, and without cookies.
    public static let contentRules = "[" + [
        #"{"trigger":{"url-filter":"^[a-z]+://"},"action":{"type":"block"}}"#,
        #"{"trigger":{"url-filter":"^https://","resource-type":["image"]},"action":{"type":"ignore-previous-rules"}}"#,
        #"{"trigger":{"url-filter":"^https://"},"action":{"type":"block-cookies"}}"#,
    ].joined(separator: ",") + "]"

    /// Gives each hosted picture its source. Only `data-jarvis-src` on an `img` without one, and only HTTPS.
    static func loadingPictures(_ html: String) -> String {
        guard let images = try? NSRegularExpression(pattern: #"<img\b(?:[^>"']|"[^"]*"|'[^']*')*>"#,
                                                    options: .caseInsensitive),
              let attributes = try? NSRegularExpression(
                  pattern: #"\s([^\s"'=<>/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+))?"#
              ) else { return html }
        let result = NSMutableString(string: html)
        for image in images.matches(in: html, range: NSRange(html.startIndex..., in: html)).reversed() {
            var hosted: NSRange?
            var hasSource = false
            for attribute in attributes.matches(in: html, range: image.range) {
                let name = result.substring(with: attribute.range(at: 1)).lowercased()
                if name == "src" { hasSource = true }
                guard name == "data-jarvis-src", attribute.range(at: 2).location != NSNotFound else { continue }
                let value = result.substring(with: attribute.range(at: 2))
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
                if value.lowercased().hasPrefix("https://") { hosted = attribute.range(at: 1) }
            }
            if let hosted, !hasSource { result.replaceCharacters(in: hosted, with: "src") }
        }
        return result as String
    }

    /// Where a tapped link may go: the browser, the phone or Jarvis's compose. An email opens nothing else, and
    /// never a Jarvis link.
    public static func externalLink(_ url: URL) -> URL? {
        switch url.scheme?.lowercased() {
        case "http", "https": url.host?.isEmpty == false ? url : nil
        case "mailto", "tel": url
        default: nil
        }
    }

    public enum Navigation: Equatable, Sendable {
        case load, open(URL), refuse
    }

    /// Only the message's own page loads in its view. Only a tap opens a link, and outside it: a refresh or redirect
    /// opens and downloads nothing.
    public static func navigation(to url: URL?, isTap: Bool, isMainFrame: Bool) -> Navigation {
        if isTap { return url.flatMap(externalLink).map(Navigation.open) ?? .refuse }
        return isMainFrame && url?.scheme == "about" ? .load : .refuse
    }
}

/// What `JarvisMailDocument.fit` answers about the page it just laid out.
public struct JarvisMailDocumentMeasure: Equatable, Sendable {
    public let viewport: Double
    public let natural: Double
    public let height: Double

    public init(viewport: Double, natural: Double, height: Double) {
        (self.viewport, self.natural, self.height) = (viewport, natural, height)
    }

    public init?(_ answer: Any?) {
        guard let fields = answer as? [String: Any],
              let viewport = (fields["viewport"] as? NSNumber)?.doubleValue,
              let natural = (fields["natural"] as? NSNumber)?.doubleValue,
              let height = (fields["height"] as? NSNumber)?.doubleValue else { return nil }
        self.init(viewport: viewport, natural: natural, height: height)
    }
}

/// How tall a message's view is: its page's height, so nothing scrolls inside it. The page is ready to show once a
/// measurement was taken at the view's own width; an earlier default width is never shown.
public struct JarvisMailDocumentSizing: Equatable, Sendable {
    static let maximumHeight = 60_000.0
    public private(set) var height: Double = 1
    public private(set) var isReady = false
    private var width: Double = 0
    private var growth: Double = 0
    private var repeats = 0

    public init() {}

    /// Loading has finished: pictures that arrived one after another are not a page growing by itself.
    public mutating func loadingFinished() {
        repeats = 0
    }

    /// Takes one measurement, in points. True when the height to show changed.
    public mutating func take(_ measure: JarvisMailDocumentMeasure, viewWidth: Double) -> Bool {
        guard viewWidth > 0, abs(measure.viewport - viewWidth) <= 1.5, measure.height > 0 else { return false }
        if abs(viewWidth - width) > 0.5 {
            width = viewWidth
            (height, repeats) = (1, 0)
        }
        isReady = true
        let next = min(measure.height, Self.maximumHeight)
        let delta = next - height
        guard abs(delta) > 0.5 else { return false }
        // A page sized by its own frame (viewport units) grows by the same small step for ever; it is left there.
        repeats = height > 1 && delta > 0 && delta < 64 && abs(delta - growth) < 0.5 ? repeats + 1 : 0
        growth = delta
        guard repeats < 12 else { return false }
        height = next
        return true
    }
}
