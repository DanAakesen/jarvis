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

    /// The function the layout script defines in its own world; the host calls it to have the current geometry
    /// reported again (a page that was detached or expanded while it was being measured).
    public static let remeasureCall = "window.jarvisRemeasure && window.jarvisRemeasure()"

    /// Runs in an isolated world, so the app cannot read, replace or imitate it. It posts the height the page needs
    /// together with the viewport it was measured in, whenever any of the three changes (a resize with unchanged
    /// content included), the number of the load it belongs to and a count of its own reports, so a report can always
    /// be matched to its page and an older one never replaces a newer one.
    public static func layoutScript(page: Int) -> String {
        """
        (() => {
            const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(layoutMessageName);
            if (!handler) return;
            let queued = false;
            let last = '';
            let sequence = 0;
            const report = () => {
                queued = false;
                const root = document.documentElement;
                const body = document.body;
                const height = Math.ceil(Math.max(root.getBoundingClientRect().height, body ? body.scrollHeight : 0));
                const viewportHeight = Math.round(window.innerHeight);
                const viewportWidth = Math.round(window.innerWidth);
                const key = height + '|' + viewportHeight + '|' + viewportWidth;
                if (key === last) return;
                last = key;
                sequence += 1;
                handler.postMessage({ p: \(page), n: sequence, h: height, v: viewportHeight, w: viewportWidth });
            };
            const schedule = () => { if (!queued) { queued = true; setTimeout(report, 0); } };
            new ResizeObserver(schedule).observe(document.documentElement);
            if (document.body) new ResizeObserver(schedule).observe(document.body);
            addEventListener('load', schedule);
            addEventListener('resize', schedule);
            window.jarvisRemeasure = () => { last = ''; schedule(); };
            schedule();
        })();
        """
    }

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


    /// The tallest frame Chat gives a page. A page taller than this is shown at this height with ordinary scrolling
    /// inside, as before; it is a bound on one frame, not on what a page may contain.
    public static let maximumReportedHeight = 20_000.0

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

/// What the layout script measured: the height the page needs and the viewport it needed it in, for one load of
/// one page (`page`), numbered in the order the page made them (`sequence`). Heights are never clamped here; the
/// viewport is what makes two reports comparable.
public struct GeneratedHTMLLayoutReport: Equatable, Sendable {
    public static let maximumContentHeight = 10_000_000.0

    public var page: Int
    public var sequence: Int
    public var height: Double
    public var viewportHeight: Double
    public var viewportWidth: Double

    public init(page: Int, sequence: Int, height: Double, viewportHeight: Double, viewportWidth: Double) {
        self.page = page
        self.sequence = sequence
        self.height = height
        self.viewportHeight = viewportHeight
        self.viewportWidth = viewportWidth
    }

    /// The message body the layout script posts, or nil when it is not a usable measurement.
    public init?(message body: Any?) {
        guard let body = body as? [String: Any],
              let page = Self.number(body["p"]),
              let sequence = Self.number(body["n"]),
              let height = Self.number(body["h"]),
              let viewportHeight = Self.number(body["v"]),
              let viewportWidth = Self.number(body["w"]),
              page >= 0, sequence >= 0, height >= 0, height <= Self.maximumContentHeight,
              viewportHeight > 0, viewportWidth > 0 else { return nil }
        self.init(
            page: Int(page), sequence: Int(sequence), height: height.rounded(.up),
            viewportHeight: viewportHeight, viewportWidth: viewportWidth
        )
    }

    private static func number(_ value: Any?) -> Double? {
        let number: Double?
        if let double = value as? Double {
            number = double
        } else if let integer = value as? Int {
            number = Double(integer)
        } else {
            number = (value as? NSNumber)?.doubleValue
        }
        guard let number, number.isFinite else { return nil }
        return number
    }
}

/// The height of an app shown inside Chat: what the page reports it needs (any length, so the whole answer reads
/// with ordinary Chat scrolling), starting from the probe viewport until the page has reported.
///
/// The web view's frame is also the page's viewport, so a page sized in viewport units (`100vh`, `300vh`, three
/// `100vh` sections) answers every resize with a proportionally taller report, and following it would compound the
/// frame (480, 1440, 4320, ...). The sizer therefore measures instead of guessing, from geometry alone and with no
/// clock: every report says which viewport it was measured in, a report for any other viewport, width or load is
/// not comparable and is dropped, and the page reports again whenever its viewport changes, so a resize always gets
/// an answer, even when the content did not change.
///
/// - A report that fits its viewport changes nothing. A change of height at an unchanged viewport can only be
///   content (images arriving, a section opening, an animation) and is followed.
/// - Any other first report is checked with one small resize (5%, at least 24pt): the report for that viewport shows
///   how the height moves with it. A page that moves by at least three quarters of the resize is then given its first
///   viewport back, and only a page that reports its first height again is tied to its viewport: it is held at the
///   probe frame it was first laid out in (a fade and Expand show the rest). Anything else is content and the latest height is followed, to the
///   fixed point of the measured slope if the page is partly sized by its viewport.
/// - A page held (or a frame at the tallest there is) keeps its remainder out of sight, so `isFrameLimited` lets the
///   host fade it and point at Expand; `contentHeight` keeps the evidence of how much is cut.
/// - A rotation or split view starts the measurement over for the new width, so text that wraps differently is
///   measured, not mistaken for a slope. A new load of the page starts over at the probe frame.
///
/// Limits: a held page keeps the probe frame and its remainder is reached through Expand, and it stays held until the
/// next load or width change; a page whose layout only becomes viewport-sized after it settled (a 40pt stub that
/// later fills `100vh`) cannot be told from content of that height, because both fill their frame exactly, so it
/// stays at its frame and Expand, always offered, opens it in full; a page whose height is not linear in its viewport can pass the check and is then followed
/// to the fixed point of the slope measured at that frame, for at most `maximumRefinements` checks in a row; a
/// check in flight when the page is detached or expanded is dropped and made again when it returns; a viewport that
/// differs from the host's frame by a few points (insets) is calibrated once per load, and by more than that is
/// never comparable. Each report also carries the count of the page's own reports, so an older one never replaces
/// a newer one.
public struct GeneratedHTMLInlineSizer: Equatable, Sendable {
    /// The frame the host reports and the viewport the page reports may differ by this much and still match.
    public static let tolerance = 1.5
    /// The most the page's viewport may differ from the frame (insets) and still be calibrated to it.
    public static let maximumInset = 64.0
    /// A page is tied to its viewport when its height moves by this share of a resize.
    public static let proportionalShare = 0.75
    public static let minimumNudge = 24.0
    public static let nudgeShare = 0.05
    /// Checks in a row that end in a new frame before a page that never settles is held where it is.
    public static let maximumRefinements = 6
    private static let cap = GeneratedHTMLAppDocument.maximumReportedHeight

    /// The host's own size, in the units the frame is set in.
    public struct HostSize: Equatable, Sendable {
        public var height: Double
        public var width: Double

        public init(height: Double, width: Double) {
            self.height = height
            self.width = width
        }
    }

    private struct Sample: Equatable, Sendable {
        var viewport: Double
        var height: Double
    }

    private enum Probe: Equatable, Sendable {
        /// The frame was resized by a nudge and the answer for that viewport is awaited.
        case nudged(base: Sample, restore: Double?, nudgedFrame: Double)
        /// The page answered in proportion; the frame is back where it was to see whether it reports the same again.
        case returning(base: Sample, restore: Double?)
    }

    /// The frame height, nil while the probe frame is in use.
    public private(set) var height: Double?
    /// The page follows its viewport and is held at `height`, shorter than `contentHeight`.
    public private(set) var isViewportDependent = false
    /// Whether the frame cannot show the whole page: held at its probe height, or at the tallest frame there is. A
    /// page that is following its content is never limited, however much it still has to grow.
    public var isFrameLimited: Bool {
        isViewportDependent || (height.map { $0 >= Self.cap - Self.tolerance } ?? false)
    }
    /// What the page needs at the current frame, from the latest comparable report.
    public private(set) var contentHeight: Double?
    /// The load being measured; a report for any other is ignored.
    public private(set) var page = 0

    private var heightOffset: Double?
    private var widthOffset: Double?
    private var hostWidth: Double?
    private var anchor: Sample?
    private var probe: Probe?
    private var refinements = 0
    private var lastSequence = -1

    public init() {}

    /// A different load of the page (a revision, a reload, a restarted web view): nothing measured about the last one
    /// applies, and it is first measured at the probe frame, never at the frame the last page ended in. Returns the
    /// number its reports will carry.
    @discardableResult
    public mutating func newPage() -> Int {
        page += 1
        lastSequence = -1
        height = nil
        isViewportDependent = false
        contentHeight = nil
        heightOffset = nil
        widthOffset = nil
        hostWidth = nil
        anchor = nil
        probe = nil
        refinements = 0
        return page
    }

    /// Takes a measurement of the current page. `host` is the host's size at the time and is only used to match the
    /// page's viewport to the frame, once per load. Returns whether the frame height changed.
    @discardableResult
    public mutating func receive(_ report: GeneratedHTMLLayoutReport, host: HostSize? = nil) -> Bool {
        guard report.page == page, report.sequence > lastSequence else { return false }
        lastSequence = report.sequence
        // The frame the host is showing: the sizer's own, else the probe frame the host reports.
        let shown = height ?? host.flatMap { $0.height > 0 ? $0.height : nil }
        guard let viewport = comparableViewport(of: report, host: host, shown: shown) else { return false }
        let current = shown ?? viewport
        if isViewportDependent {
            if near(viewport, current) { contentHeight = report.height }
            return false
        }
        switch probe {
        case let .nudged(base, restore, nudgedFrame)?:
            return receiveNudgeAnswer(report.height, viewport: viewport, base: base, restore: restore, nudged: nudgedFrame)
        case let .returning(base, restore)?:
            return receiveReturn(report.height, viewport: viewport, base: base, restore: restore)
        case nil:
            return receiveIdle(report.height, viewport: viewport, current: current)
        }
    }

    /// The width of the frame the page is shown in. A real change (a rotation, a split view) is a new layout that
    /// is measured again from scratch, also for a page that was held. The first width and sub-point differences
    /// change nothing. Returns whether the measurement restarted, in which case the host asks the page to report
    /// again (`remeasureCall`), because it may already have reported the new width before the host knew of it and
    /// that report was not comparable; the frame height is in `height`.
    @discardableResult
    public mutating func viewportWidthChanged(_ newWidth: Double) -> Bool {
        guard newWidth.isFinite, newWidth > 0 else { return false }
        guard let hostWidth else {
            self.hostWidth = newWidth
            return false
        }
        guard abs(newWidth - hostWidth) > Self.tolerance else { return false }
        self.hostWidth = newWidth
        isViewportDependent = false
        contentHeight = nil
        anchor = nil
        refinements = 0
        _ = abandonProbe()
        return true
    }

    /// The page was detached or expanded: a check in flight is dropped and the frame goes back to where the check
    /// started. The page reports its geometry again when it returns (see `remeasureCall`). Returns whether the frame
    /// height changed.
    @discardableResult
    public mutating func interrupt() -> Bool {
        abandonProbe()
    }

    private func near(_ a: Double, _ b: Double) -> Bool {
        abs(a - b) <= Self.tolerance
    }

    /// The page's viewport in the host's units, or nil when the report is for a width the page is no longer in.
    private mutating func comparableViewport(
        of report: GeneratedHTMLLayoutReport, host: HostSize?, shown: Double?
    ) -> Double? {
        if heightOffset == nil {
            // A viewport that differs from the frame by a few points (insets) is calibrated once per load; one that
            // is far off is another size altogether, not an offset.
            let heightGap = (height ?? host?.height).map { $0 - report.viewportHeight } ?? 0
            let widthGap = (hostWidth ?? host?.width).map { $0 - report.viewportWidth } ?? 0
            guard abs(heightGap) <= Self.maximumInset, abs(widthGap) <= Self.maximumInset else { return nil }
            heightOffset = abs(heightGap) <= Self.tolerance ? 0 : heightGap
            widthOffset = abs(widthGap) <= Self.tolerance ? 0 : widthGap
        }
        // An inset the page had when it was calibrated and no longer has: the plain viewport matches the frame again.
        if let offset = heightOffset, offset != 0, let shown,
           !near(report.viewportHeight + offset, shown), near(report.viewportHeight, shown) {
            heightOffset = 0
        }
        if let offset = widthOffset, offset != 0, let hostWidth,
           !near(report.viewportWidth + offset, hostWidth), near(report.viewportWidth, hostWidth) {
            widthOffset = 0
        }
        let width = report.viewportWidth + (widthOffset ?? 0)
        if let hostWidth {
            guard near(width, hostWidth) else { return nil }
        } else {
            hostWidth = width
        }
        return report.viewportHeight + (heightOffset ?? 0)
    }

    private mutating func receiveIdle(_ reported: Double, viewport: Double, current: Double) -> Bool {
        // Reports for a frame the page is no longer in are not about this frame.
        guard near(viewport, current) else { return false }
        contentHeight = reported
        let previous = anchor
        anchor = Sample(viewport: viewport, height: reported)
        let atMinimum = near(viewport, GeneratedHTMLAppDocument.inlineMinimumHeight) && reported <= viewport
        if near(reported, viewport) || atMinimum || (reported >= Self.cap && near(viewport, Self.cap)) {
            refinements = 0
            return false
        }
        // The same viewport as the last report and another height is content, whatever the page is sized by.
        if let previous, near(previous.viewport, viewport), !near(previous.height, reported) {
            return follow(reported, from: current)
        }
        guard refinements < Self.maximumRefinements else {
            isViewportDependent = true
            return false
        }
        let step = max(Self.minimumNudge, (current * Self.nudgeShare).rounded(.up))
        let nudged = current + step <= Self.cap ? current + step : current - step
        probe = .nudged(base: Sample(viewport: viewport, height: reported), restore: height, nudgedFrame: nudged)
        height = nudged
        return true
    }

    private mutating func receiveNudgeAnswer(
        _ reported: Double, viewport: Double, base: Sample, restore: Double?, nudged: Double
    ) -> Bool {
        if near(viewport, nudged) {
            contentHeight = reported
            let slope = (reported - base.height) / (viewport - base.viewport)
            if slope >= Self.proportionalShare {
                probe = .returning(base: base, restore: restore)
                return setHeight(restore)
            }
            probe = nil
            refinements += 1
            // Partly sized by its viewport at most: the frame at which its height equals the frame.
            let share = max(0, slope)
            return follow(viewport + (reported - viewport) / (1 - share), from: viewport)
        }
        // A late report for the first viewport: the same height changes nothing, another one is content.
        guard near(viewport, base.viewport), !near(reported, base.height) else { return false }
        probe = nil
        anchor = Sample(viewport: viewport, height: reported)
        contentHeight = reported
        return follow(reported, from: viewport)
    }

    private mutating func receiveReturn(_ reported: Double, viewport: Double, base: Sample, restore: Double?) -> Bool {
        guard near(viewport, base.viewport) else { return false }
        probe = nil
        contentHeight = reported
        if near(reported, base.height) {
            // Held where the page was first laid out, not at a frame it was followed to while it still looked like
            // content (a page that only grew to its viewport later would otherwise be held at 1440, not 480).
            isViewportDependent = true
            return setHeight(nil)
        }
        // It did not report the same height at the same viewport, so the first answer was content moving.
        anchor = Sample(viewport: viewport, height: reported)
        return follow(reported, from: viewport)
    }

    private mutating func follow(_ target: Double, from frame: Double) -> Bool {
        let next = min(max(target.rounded(.up), GeneratedHTMLAppDocument.inlineMinimumHeight), Self.cap)
        guard abs(next - frame) >= 0.5 else { return false }
        height = next
        return true
    }

    private mutating func setHeight(_ value: Double?) -> Bool {
        let changed = height != value
        height = value
        return changed
    }

    private mutating func abandonProbe() -> Bool {
        guard let probe else { return false }
        self.probe = nil
        switch probe {
        case let .nudged(_, restore, _), let .returning(_, restore):
            return setHeight(restore)
        }
    }
}
