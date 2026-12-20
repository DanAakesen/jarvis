import Foundation

/// The one page every model-written HTML app is loaded into, in Chat, Voice and Workspaces. The app may draw,
/// compute and answer input, but the policy leaves it no way to reach the network, so it cannot report what Dan
/// typed or did. Images are limited to data and blob URLs, the same as the Windows app.
public enum GeneratedHTMLAppDocument {
    public static let contentSecurityPolicy = [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src data: blob:",
        "font-src data:",
        "connect-src 'none'",
        "media-src 'none'",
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

    /// Runs in the page's own world before anything the app wrote. The policy above does not cover WebRTC, whose
    /// connection set-up (ICE and STUN) reaches the network on its own and could carry what Dan typed out of the page,
    /// nor the camera and microphone. The app has no use for either, so these names are removed and cannot be
    /// defined again. Injected into every frame, so a frame the page makes gets no unguarded copy.
    public static let isolationScript = """
    (() => {
        const lock = (target, name) => {
            try { Object.defineProperty(target, name, { value: undefined, writable: false, configurable: false }); } catch (error) {}
        };
        for (const name of [
            'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate',
            'RTCRtpSender', 'RTCRtpReceiver', 'RTCRtpTransceiver', 'RTCDtlsTransport', 'RTCIceTransport', 'RTCSctpTransport',
            'MediaRecorder', 'MediaStreamTrack', 'MediaStream',
        ]) lock(window, name);
        if (typeof Navigator === 'function') {
            for (const name of ['mediaDevices', 'getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia']) lock(Navigator.prototype, name);
        }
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
    public static let inlineMaximumHeight = 480.0
    public static let inlineContainerFraction = 0.6

    /// The height of an app shown inside Chat: exactly what its page needs, never more than part of the screen so
    /// the conversation stays in view. Before the page has reported, the most it may take, so an app laid out for the
    /// viewport height is not measured against a smaller one.
    public static func inlineHeight(containerHeight: Double, contentHeight: Double?) -> Double {
        let available = containerHeight.isFinite ? containerHeight * inlineContainerFraction : inlineMaximumHeight
        let cap = max(inlineMinimumHeight, min(available, inlineMaximumHeight))
        guard let contentHeight else { return cap }
        return min(cap, max(inlineMinimumHeight, contentHeight))
    }
}
