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

/// The height of an app shown inside Chat. It is what the page reports it needs (any length, so the whole answer
/// reads with ordinary Chat scrolling), starting from the probe viewport until the page has reported.
///
/// The web view's frame is also the page's viewport, so a page sized in viewport units (`100vh`, `300vh`, three
/// `100vh` sections) answers every resize with a proportionally taller report, and following it would compound the
/// frame (480, 1440, 4320, ...) up to the report cap. The viewport cannot be separated from the measurement inside
/// one web view, so the sizer tests for the feedback instead of waiting for it to repeat:
///
/// - When a report answers the resize just made with growth that is a large share of that resize, the growth is
///   not applied. The frame is nudged by a small verifying step (5%, at least 24pt) and the sizer watches whether the
///   report moves by the same proportion, then puts the frame back and checks that the first report comes back.
///   A page that does both is tied to its viewport and is held at the height it had (a fade and Expand show the
///   rest). Late content does not move with a nudge, and an animation does not return to an earlier report, so
///   both are followed to their full height. The cost is one resize to the page's own size plus two nudges of a few
///   points, whatever the multiplier.
/// - Backstops stay for pages the test cannot tell apart: reports chained right after a resize are followed for a
///   few steps and the rest wait until the page is quiet, and a page that grows again in answer to two settled
///   resizes in a row is held.
/// - A held page is released by a different page, and by a real change of width, which verifies it again the same way.
///
/// Limits: a held page keeps the height it reached and its remainder is reached through Expand; a page whose height
/// is not linear in its viewport can pass the test and is then followed by the backstops; a width change of a held
/// page nudges it twice by a few points. The first step of a page is only tested when the frame it was laid out
/// in is known; otherwise one more step is followed before the test can run.
public struct GeneratedHTMLInlineSizer: Equatable, Sendable {
    /// A report this soon after the last applied change counts as the page reacting to it.
    public static let settleInterval = 0.3
    public static let maximumChainedSteps = 4
    /// Settled resizes that must each be answered with more growth before a page is held at its height.
    public static let loopCyclesBeforeHolding = 2
    /// An answer is proportional when it adds at least this share of the resize it answers.
    public static let proportionalShare = 0.75
    /// How far the answer to the verifying step may differ from the first proportion, as a share of it.
    public static let proportionAgreement = 0.25
    /// The smallest resize or answer that counts as evidence, and the smallest verifying step.
    public static let evidenceFloor = 24.0
    public static let verifyingShare = 0.05
    private static let widthTolerance = 0.5
    private static let cap = GeneratedHTMLAppDocument.maximumReportedHeight

    private struct Verification: Equatable, Sendable {
        /// The report being verified, and the frame the page made it in.
        var report: Double
        var frame: Double
        var step: Double
        var proportion: Double?
        /// The frame has been put back to `frame` to see whether the page reports `report` again.
        var isReturning = false
    }

    public private(set) var height: Double?
    /// The page follows its viewport and is held at `height`, shorter than what it reports.
    public private(set) var isViewportDependent = false
    private var latestReport: Double?
    private var appliedAt: Double?
    private var lastStep = 0.0
    private var chainedSteps = 0
    private var pending: Double?
    private var appliedFromPending = false
    private var loopCycles = 0
    private var verification: Verification?
    private var heldProportion: Double?
    private var width: Double?

    public init() {}

    /// Waiting for the page to be quiet before it is resized to its latest report.
    public var hasPending: Bool { pending != nil }

    /// Takes a page's report (already checked by `reportedHeight`) at `time` in seconds on any steady clock.
    /// `startingFrame` is the height the page was laid out in before its first report. Returns whether the frame
    /// height changed.
    @discardableResult
    public mutating func receive(_ reported: Double, at time: Double, startingFrame: Double? = nil) -> Bool {
        let target = max(GeneratedHTMLAppDocument.inlineMinimumHeight, reported)
        latestReport = target
        guard !isViewportDependent else { return false }
        if let verification { return conclude(verification, with: target, at: time) }
        guard target != height else {
            pending = nil
            return false
        }
        guard let appliedAt, time - appliedAt < Self.settleInterval else {
            appliedFromPending = false
            chainedSteps = 0
            loopCycles = 0
            // A first report that already reaches the cap cannot show a proportion, so it is tested like the rest.
            if target >= Self.cap, let frame = height ?? startingFrame, frame < Self.cap {
                return verify(report: target, proportion: nil, from: frame, at: time)
            }
            return apply(target, at: time, startingFrame: startingFrame)
        }
        if let height, let proportion = proportion(ofGrowth: target - height) {
            return verify(report: target, proportion: proportion, from: height, at: time)
        }
        if appliedFromPending {
            appliedFromPending = false
            chainedSteps = 0
            // Only more growth in answer to a resize made after the page had gone quiet is evidence that its height
            // follows its viewport; a shrink, or a settled burst of late content, starts over.
            if target > (height ?? 0) {
                loopCycles += 1
                if loopCycles >= Self.loopCyclesBeforeHolding {
                    hold(proportion: nil)
                    return false
                }
            } else {
                loopCycles = 0
            }
            return apply(target, at: time)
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
        if verification != nil {
            // The page did not answer the verifying step, so what it reported is its own content.
            verification = nil
            appliedFromPending = false
            return apply(target, at: time)
        }
        let changed = apply(target, at: time)
        appliedFromPending = changed
        return changed
    }

    /// A different page (or a reload) is not the page that was found to depend on its viewport; the last height is
    /// kept until the new page reports, so the row does not jump.
    public mutating func newPage() {
        clearLoopState()
        latestReport = nil
        heldProportion = nil
    }

    /// The width of the frame the page is shown in. A real change (a rotation, a split view) is a new layout. A page
    /// that was held, or was waiting for a report to be applied, is verified again with a small resize instead of
    /// being given its stale report, which would compound a page tied to its viewport. The first width and sub-point
    /// differences change nothing. Returns whether the frame height changed.
    @discardableResult
    public mutating func viewportWidthChanged(_ newWidth: Double, at time: Double) -> Bool {
        guard newWidth.isFinite, newWidth > 0 else { return false }
        guard let width else {
            self.width = newWidth
            return false
        }
        guard abs(newWidth - width) >= Self.widthTolerance else { return false }
        self.width = newWidth
        let base = pending ?? (isViewportDependent ? latestReport : nil)
        let proportion = verification?.proportion ?? heldProportion
        clearLoopState()
        heldProportion = nil
        guard let base, base != height else { return false }
        return verify(report: base, proportion: proportion, from: height, at: time)
    }

    private func proportion(ofGrowth growth: Double) -> Double? {
        guard lastStep >= Self.evidenceFloor, growth >= Self.evidenceFloor else { return nil }
        let proportion = growth / lastStep
        return proportion >= Self.proportionalShare ? proportion : nil
    }

    /// Withholds `report` and resizes by a small step to see whether the report follows the frame.
    private mutating func verify(report: Double, proportion: Double?, from frame: Double?, at time: Double) -> Bool {
        guard let frame else { return false }
        let step = max(Self.evidenceFloor, frame * Self.verifyingShare)
        verification = Verification(report: report, frame: frame, step: step, proportion: proportion)
        pending = report
        chainedSteps = 0
        appliedFromPending = false
        height = frame + step
        appliedAt = time
        lastStep = step
        return true
    }

    private mutating func conclude(_ verification: Verification, with target: Double, at time: Double) -> Bool {
        self.verification = nil
        if verification.isReturning {
            // What a page tied to its viewport reports is a function of the frame, so back at the first frame it
            // reports the same height again. Content that moves on its own (an animation, images arriving) does not.
            if target == verification.report {
                hold(proportion: verification.proportion)
                return false
            }
            return release(target, at: time)
        }
        // Both reports at the cap say only that the page is at least that tall, which a viewport-sized page also is.
        if target >= Self.cap && verification.report >= Self.cap {
            return returnToFrame(verification, latest: target, proportion: verification.proportion, at: time)
        }
        let moved = (target - verification.report) / verification.step
        let repeats = verification.proportion.map { proportion in
            // An answer at the cap is a lower bound, so it can only be more than the first proportion.
            target >= Self.cap
                ? moved >= proportion * (1 - Self.proportionAgreement)
                : abs(moved - proportion) <= Self.proportionAgreement * proportion
        } ?? true
        if moved >= Self.proportionalShare && repeats {
            return returnToFrame(verification, latest: target, proportion: verification.proportion ?? moved, at: time)
        }
        return release(target, at: time)
    }

    /// The nudge was answered in proportion; the frame goes back to see whether the first report comes back with it.
    private mutating func returnToFrame(
        _ verification: Verification,
        latest: Double,
        proportion: Double?,
        at time: Double
    ) -> Bool {
        var returning = verification
        returning.isReturning = true
        returning.proportion = proportion
        self.verification = returning
        pending = latest
        height = verification.frame
        appliedAt = time
        lastStep = 0
        return true
    }

    /// The page is following its own content, so its latest report is applied.
    private mutating func release(_ target: Double, at time: Double) -> Bool {
        appliedFromPending = false
        chainedSteps = 0
        return apply(target, at: time)
    }

    private mutating func hold(proportion: Double?) {
        isViewportDependent = true
        heldProportion = proportion
        pending = nil
    }

    private mutating func clearLoopState() {
        isViewportDependent = false
        chainedSteps = 0
        loopCycles = 0
        pending = nil
        appliedFromPending = false
        appliedAt = nil
        verification = nil
        lastStep = 0
    }

    private mutating func apply(_ target: Double, at time: Double, startingFrame: Double? = nil) -> Bool {
        pending = nil
        guard target != height else { return false }
        lastStep = target - (height ?? startingFrame ?? target)
        height = target
        appliedAt = time
        return true
    }
}
