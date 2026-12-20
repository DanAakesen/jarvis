import Foundation

/// The one page every model-written HTML app is loaded into, in Chat, Voice and Workspaces. The app may draw,
/// compute and answer input. The policy gives it no requests, frames, workers or remote fonts, but it still allows
/// images from `https:` as before (and `data:` and `blob:`), so an image address is a request the page can make.
public enum GeneratedHTMLAppDocument {
    public static let contentSecurityPolicy = [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src data: blob: https:",
        "font-src data:",
        "connect-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "worker-src 'none'",
        "manifest-src 'none'",
    ].joined(separator: "; ")

    /// The `<style>` element that carries the app's theme, so a theme change can replace it without a reload.
    public static let themeStyleID = "jarvis-voice-theme"

    /// Name of the script message handler the layout script reports to. It exists only in the layout script's own
    /// content world, never in the page's.
    public static let layoutMessageName = "jarvisLayout"

    /// Runs in an isolated world, so the app cannot read, replace or imitate it. It posts the height the page needs.
    public static let layoutScript = """
    (() => {
        const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(layoutMessageName);
        if (!handler) return;
        let queued = false;
        let last = -1;
        const report = () => {
            queued = false;
            const root = document.documentElement;
            const body = document.body;
            const height = Math.ceil(Math.max(root.getBoundingClientRect().height, body ? body.scrollHeight : 0));
            if (height !== last) { last = height; handler.postMessage(height); }
        };
        const schedule = () => { if (!queued) { queued = true; setTimeout(report, 0); } };
        new ResizeObserver(schedule).observe(document.documentElement);
        if (document.body) new ResizeObserver(schedule).observe(document.body);
        addEventListener('load', schedule);
        addEventListener('resize', schedule);
        schedule();
    })();
    """

    /// The app's own document with the policy and theme placed first, so nothing in it can run before them.
    public static func sandboxedDocument(_ html: String, themeCSS: String?) -> String {
        let policy = """
        <meta http-equiv="Content-Security-Policy" content="\(contentSecurityPolicy)">
        <meta http-equiv="x-dns-prefetch-control" content="off">
        <meta name="referrer" content="no-referrer">
        """
        let appearance = themeCSS.map {
            """
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style id="\(themeStyleID)">\($0)</style>
            """
        } ?? ""
        guard let doctype = html.range(
            of: #"^\s*<!doctype[^>]*>"#,
            options: [.regularExpression, .caseInsensitive]
        ) else {
            return policy + appearance + html
        }
        return String(html[..<doctype.upperBound]) + policy + appearance + String(html[doctype.upperBound...])
    }

    public static let maximumReportedHeight = 20_000.0

    /// A height reported by the page, or nil when it is not a usable number.
    public static func reportedHeight(_ raw: Double?) -> Double? {
        guard let raw, raw.isFinite, raw >= 0 else { return nil }
        return min(raw.rounded(.up), maximumReportedHeight)
    }

    public static let inlineMinimumHeight = 48.0
    public static let inlineProbeMaximumHeight = 480.0
    public static let inlineProbeContainerFraction = 0.6

    /// The viewport an app is first laid out in, inside Chat, before it has reported what it needs. It depends only
    /// on the screen, never on the page, so an app laid out for the viewport height is measured against the same
    /// size it always was. After the first report `GeneratedHTMLInlineSizer` follows the page's own height.
    public static func inlineProbeHeight(containerHeight: Double) -> Double {
        let available = containerHeight.isFinite
            ? containerHeight * inlineProbeContainerFraction
            : inlineProbeMaximumHeight
        return max(inlineMinimumHeight, min(available, inlineProbeMaximumHeight))
    }
}

/// The height of an app shown inside Chat. It is exactly what the page reports it needs (any length, so the whole
/// answer reads with ordinary Chat scrolling), starting from the probe viewport until the page has reported.
///
/// The web view's frame is also the page's viewport, so a page sized by `100vh` answers every resize with a taller
/// report. Reports that keep arriving right after a resize are therefore followed only for a few steps; the rest wait
/// until the page is quiet (a transition that is still animating ends with its true height). A page that grows again
/// in answer to that settled resize depends on its viewport, so it keeps its current height from then on and the
/// part below it stays reachable through Expand instead of growing for ever.
public struct GeneratedHTMLInlineSizer: Equatable, Sendable {
    /// A report this soon after the last applied change counts as the page reacting to it.
    public static let settleInterval = 0.3
    public static let maximumChainedSteps = 4

    public private(set) var height: Double?
    public private(set) var isViewportDependent = false
    private var appliedAt: Double?
    private var chainedSteps = 0
    private var pending: Double?
    private var appliedFromPending = false

    public init() {}

    /// Waiting for the page to be quiet before it is resized to its latest report.
    public var hasPending: Bool { pending != nil }

    /// The frame height: the page's reported height, or the probe until the first report. A viewport that is not
    /// usable falls back to the probe's own bound.
    public func frameHeight(containerHeight: Double) -> Double {
        height ?? GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: containerHeight)
    }

    /// Takes a page's report (already checked by `reportedHeight`) at `time` in seconds on any steady clock. Returns
    /// whether the frame height changed.
    @discardableResult
    public mutating func receive(_ reported: Double, at time: Double) -> Bool {
        guard !isViewportDependent else { return false }
        let target = max(GeneratedHTMLAppDocument.inlineMinimumHeight, reported)
        guard target != height else {
            pending = nil
            return false
        }
        guard let appliedAt, time - appliedAt < Self.settleInterval else {
            appliedFromPending = false
            chainedSteps = 0
            return apply(target, at: time)
        }
        if appliedFromPending {
            // The page answered a resize made after it had gone quiet, so its height follows its viewport.
            isViewportDependent = true
            pending = nil
            return false
        }
        chainedSteps += 1
        if chainedSteps <= Self.maximumChainedSteps { return apply(target, at: time) }
        pending = target
        return false
    }

    /// Called once the page has sent nothing for `settleInterval`: resizes to the latest report held back.
    @discardableResult
    public mutating func settle(at time: Double) -> Bool {
        guard let target = pending, !isViewportDependent else { return false }
        chainedSteps = 0
        let changed = apply(target, at: time)
        appliedFromPending = changed
        return changed
    }

    /// A different page (or a reload) is not the page that was found to depend on its viewport; the last height is
    /// kept until the new page reports, so the row does not jump.
    public mutating func newPage() {
        isViewportDependent = false
        chainedSteps = 0
        pending = nil
        appliedFromPending = false
    }

    private mutating func apply(_ target: Double, at time: Double) -> Bool {
        pending = nil
        guard target != height else { return false }
        height = target
        appliedAt = time
        return true
    }
}
