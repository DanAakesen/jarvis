import Foundation

/// The rules for showing an email's own layout: what may load, where a link may go and how the page fits the phone.
/// The service sends an allowlisted page without active content; these rules do not rely on that.
public enum JarvisMailDocument {
    /// The page as it is rendered. Nothing loads from the network unless Dan asked for this message's pictures, and
    /// then only its images over HTTPS. The page keeps the sender's colours on white.
    public static func page(_ html: String, loadsRemotePictures: Bool) -> String {
        let pictures = loadsRemotePictures ? " https:" : ""
        return """
        <!DOCTYPE html>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:\(pictures); style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <meta http-equiv="x-dns-prefetch-control" content="off">
        <meta name="referrer" content="no-referrer">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="color-scheme" content="light">
        <style>
        :root { color-scheme: light; }
        html, body { height: auto !important; min-height: 0 !important; }
        body { margin: 0; background: #fff; color: #000; font-family: -apple-system, sans-serif;
               overflow-wrap: break-word; -webkit-text-size-adjust: 100%; }
        /* Weightless defaults: whatever the sender says wins. A picture with its own height is left alone. */
        :where(body:not(:has(table))) { padding: 12px; line-height: 1.4; }
        :where(img:not([height]), table) { max-width: 100%; }
        :where(pre) { white-space: pre-wrap; }
        </style>

        """ + (loadsRemotePictures ? loadingPictures(html) : html)
    }

    /// Network loads are refused a second time, below the page's own policy.
    public static func contentRules(loadsRemotePictures: Bool) -> String {
        var rules = [#"{"trigger":{"url-filter":"^[a-z]+://"},"action":{"type":"block"}}"#]
        if loadsRemotePictures {
            rules.append(#"{"trigger":{"url-filter":"^https://","resource-type":["image"]},"action":{"type":"ignore-previous-rules"}}"#)
        }
        return "[" + rules.joined(separator: ",") + "]"
    }

    public static func hasRemotePictures(_ html: String) -> Bool {
        loadingPictures(html) != html
    }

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
}

/// Sizes a message's page: as tall as its content, and zoomed out when the sender's layout is wider than the phone,
/// so nothing is cut off and nothing scrolls inside it.
public struct JarvisMailDocumentFit: Equatable, Sendable {
    static let minimumZoom = 0.35
    static let maximumHeight = 60_000.0
    public private(set) var zoom: Double = 1
    public private(set) var height: Double = 1
    private var width: Double = 0
    private var growth: Double = 0
    private var repeats = 0

    public init() {}

    /// Takes one measurement of the rendered content, in points. True when the zoom or height changed.
    public mutating func measure(contentWidth: Double, contentHeight: Double, width: Double) -> Bool {
        guard width > 0, contentWidth > 0, contentHeight > 0 else { return false }
        if abs(width - self.width) > 0.5 {
            let wasZoomed = zoom < 1
            self = JarvisMailDocumentFit()
            self.width = width
            if wasZoomed { return true }
        }
        if contentWidth > width + 1 {
            let next = max(Self.minimumZoom, zoom * width / contentWidth)
            if next < zoom - 0.005 {
                zoom = next
                height = 1
                repeats = 0
                return true
            }
        }
        let next = min(contentHeight, Self.maximumHeight)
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
