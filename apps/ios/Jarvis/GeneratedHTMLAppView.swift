import JarvisCore
import SwiftUI
import UIKit
import WebKit

private enum GeneratedHTMLMetrics {
    static let voicePanelEdgeInset: CGFloat = 14
    static let chatVisualFadeDepth: CGFloat = 14
    static let failureMinimumHeight: CGFloat = 160
    static let hiddenSessionLimit = 4
    static let processRecoveryLimit = 3
    static let layoutWorldName = "jarvis.layout"

    static let solidBackground = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 22.0 / 255, green: 28.0 / 255, blue: 36.0 / 255, alpha: 1)
            : UIColor(red: 239.0 / 255, green: 232.0 / 255, blue: 220.0 / 255, alpha: 1)
    }
}

/// Shows a model-written HTML app. The app appears by itself in Chat, Voice and Workspaces, sized to what it
/// needs, and keeps its state (a slider, a typed value, a chosen tab) while its row scrolls away, while Chat opens
/// it full screen and while a Voice revision replaces it. `HTMLAppSession` owns the live page for that reason.
struct HTMLAppRenderer: View {
    let artifactId: String
    let runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    var title: String? = nil
    var artifactVersion: Int? = nil
    var voiceHeight: CGFloat? = nil
    var isInlineChat = false
    var fullScreen = false
    var revision: String? = nil
    /// The Voice view this page is the live window of; set only where the page stands in for its Chat replay.
    var liveViewId: String? = nil

    private var scope: HTMLAppSessionRegistry<HTMLAppSession>.Scope {
        guard let liveViewId else { return .replay }
        return .live(viewId: liveViewId)
    }

    var body: some View {
        HTMLAppSessionView(
            session: HTMLAppSessionStore.shared.session(artifactId: artifactId, version: artifactVersion, scope: scope),
            artifactId: artifactId,
            runtime: runtime,
            language: language,
            title: title,
            artifactVersion: artifactVersion,
            voiceHeight: voiceHeight,
            isInlineChat: isInlineChat,
            fullScreen: fullScreen,
            revision: revision,
            liveViewId: liveViewId
        )
    }
}

private struct HTMLAppSessionView: View {
    @ObservedObject var session: HTMLAppSession
    let artifactId: String
    let runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    let title: String?
    let artifactVersion: Int?
    let voiceHeight: CGFloat?
    let isInlineChat: Bool
    let fullScreen: Bool
    let revision: String?
    let liveViewId: String?

    @Environment(\.colorScheme) private var colorScheme

    @State private var failedArtifactID: String?
    @State private var attempt = 0
    @State private var renderedHeight: CGFloat = 0
    @State private var reported: LiveReport?
    /// Names this mounted copy of the live page, so one copy leaving never ends the report of another.
    @State private var hostToken = UUID()

    private struct LiveReport: Equatable {
        let viewId: String
        let artifactId: String
        let version: Int
    }

    private var themeCSS: String {
        HTMLAppTheme.css(JarvisPalette.shared.selection, scheme: colorScheme)
    }

    private var interfaceStyle: UIUserInterfaceStyle { colorScheme == .dark ? .dark : .light }

    private var refreshFailed: Bool { failedArtifactID == artifactId }

    private var showsFailure: Bool {
        session.loadFailed || (refreshFailed && !session.hasArtifact)
    }

    /// A refresh failed while an earlier copy is still on screen: that copy stays, marked as possibly out of date.
    private var showsStale: Bool {
        refreshFailed && session.hasArtifact && !session.loadFailed
    }

    /// A pinned version never changes, so only a live page follows the revision it was shown for. A replaced page
    /// (dropped for memory or by a reset) is loaded afresh.
    private var taskIdentity: String {
        "\(ObjectIdentifier(session).hashValue)-\(artifactId)-\(artifactVersion.map { "v\($0)" } ?? "r\(revision ?? "")")-\(attempt)"
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if session.hasArtifact && !session.loadFailed {
                app
                if showsStale {
                    JarvisStatusBanner(
                        systemImage: "exclamationmark.triangle",
                        title: text(.htmlAppStale),
                        isBad: true,
                        actionTitle: text(.retry)
                    ) { attempt += 1 }
                }
            }
            if showsFailure {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    Text(text(.htmlAppLoadFailed))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    JarvisLabelledButton(title: text(.retry)) {
                        if session.loadFailed { session.reload() } else { attempt += 1 }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else if !session.hasArtifact {
                JarvisLoadingPlaceholder(shape: .block, label: text(.htmlAppLoading))
                    .frame(maxWidth: .infinity, minHeight: GeneratedHTMLMetrics.failureMinimumHeight)
            }
        }
        .onAppear {
            session.updateAppearance(themeCSS, style: interfaceStyle)
            reportLive()
        }
        .onDisappear { reportGone() }
        .onChange(of: session.hasArtifact && !session.loadFailed && session.isReady && session.isOnScreen) { _, showing in
            if showing { reportLive() } else { reportGone() }
        }
        .onChange(of: themeCSS) { _, css in session.updateAppearance(css, style: interfaceStyle) }
        .task(id: taskIdentity) {
            failedArtifactID = nil
            // A version never changes, so a page already showing it is kept as it is, with its state; a live page
            // is kept for the revision it was shown for.
            if session.hasArtifact, artifactVersion != nil || (revision != nil && session.presentedRevision == revision) {
                reportLive()
                return
            }
            do {
                let loadedArtifact = try await runtime.loadHTMLArtifact(id: artifactId, version: artifactVersion)
                guard !Task.isCancelled else { return }
                guard loadedArtifact.id.caseInsensitiveCompare(artifactId) == .orderedSame,
                      GeneratedHTMLAppRevision.servesRequestedVersion(artifactVersion, answered: loadedArtifact.version) else {
                    failedArtifactID = artifactId
                    reportGone()
                    return
                }
                session.present(loadedArtifact, revision: revision, themeCSS: themeCSS, style: interfaceStyle)
                if let artifactVersion,
                   GeneratedHTMLAppRevision.confirm(requested: artifactVersion, answered: loadedArtifact.version) == .exact {
                    session.markVerified(version: artifactVersion)
                }
                reportLive()
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                failedArtifactID = artifactId
                reportGone()
            }
        }
    }

    /// Tells the runtime this page is the rendered, on-screen, version-verified live window of its Voice view, so Chat may
    /// leave out the replay of that exact page. An unverified or failed page never does.
    private func reportLive() {
        guard let liveViewId, let artifactVersion,
              session.hasArtifact, !session.loadFailed, session.isReady, session.isOnScreen,
              session.verifiedVersion == artifactVersion else {
            reportGone()
            return
        }
        let report = LiveReport(viewId: liveViewId, artifactId: artifactId.lowercased(), version: artifactVersion)
        guard reported != report else { return }
        // The same window can move to another artifact or version while this view stays mounted.
        reportGone()
        reported = report
        runtime.reportHTMLDeliveryShown(
            viewId: report.viewId, artifactId: report.artifactId, version: report.version, host: hostToken
        )
    }

    private func reportGone() {
        guard let previous = reported else { return }
        reported = nil
        runtime.reportHTMLDeliveryGone(
            viewId: previous.viewId, artifactId: previous.artifactId, version: previous.version, host: hostToken
        )
    }

    @ViewBuilder private var app: some View {
        let host = HTMLAppHost(
            session: session,
            mode: HTMLAppHostMode(isVoicePanel: voiceHeight != nil, compactPreview: isInlineChat)
        )
        .id(session.key)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilitySummary)
        .overlay {
            if !session.isReady {
                JarvisLoadingPlaceholder(shape: .block, label: text(.htmlAppLoading))
                    .frame(maxWidth: .infinity, minHeight: GeneratedHTMLMetrics.failureMinimumHeight)
            }
        }
        if isInlineChat {
            // The page's own height, so a long answer reads with ordinary Chat scrolling; until it has reported, the
            // probe viewport. Expand stays as an optional full-screen view.
            host.containerRelativeFrame(.vertical) { height, _ in
                session.inlineHeight ?? CGFloat(GeneratedHTMLAppDocument.inlineProbeHeight(containerHeight: Double(height)))
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { renderedHeight = $0 }
            .mask {
                // Only a page that cannot be shown whole (held because it is sized by its own viewport, or taller
                // than the tallest frame) fades out; a page that follows its content, also while it grows, stays
                // whole and fully touchable. Expand, in the block header, opens any page in full.
                VStack(spacing: 0) {
                    Color.black
                    if clipsContent {
                        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                            .frame(height: GeneratedHTMLMetrics.chatVisualFadeDepth)
                    }
                }
            }
        } else if fullScreen {
            host.frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            host.frame(minHeight: voiceHeight == nil ? 560 : JarvisSwiftUITheme.baseline.size.touchTarget,
                       maxHeight: voiceHeight ?? 560)
        }
    }

    private var clipsContent: Bool {
        guard session.isInlineLimited, let contentHeight = session.contentHeight, renderedHeight > 0 else { return false }
        return contentHeight > renderedHeight + 1
    }

    /// VoiceOver names the page before it enters it; the page's own content is read as the app wrote it.
    private var accessibilitySummary: String {
        let name = title.flatMap { $0.isEmpty ? nil : $0 } ?? text(.htmlApp)
        return JarvisWorkspaceLocalization.formatted(.htmlAppAccessibility, language: language, arguments: [name])
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}

struct HTMLAppHostMode: Equatable {
    var isVoicePanel: Bool
    var compactPreview: Bool
}

private struct HTMLAppHost: UIViewRepresentable {
    let session: HTMLAppSession
    let mode: HTMLAppHostMode

    func makeUIView(context: Context) -> HTMLAppHostView {
        HTMLAppHostView(session: session, mode: mode)
    }

    func updateUIView(_ view: HTMLAppHostView, context: Context) {
        view.mode = mode
    }
}

/// The frame the live page is mounted in while on screen. Chat's row and its full-screen window are two hosts of
/// the same page; whichever is in the window holds it.
final class HTMLAppHostView: UIView {
    private let session: HTMLAppSession
    var mode: HTMLAppHostMode {
        didSet { if oldValue != mode { session.hostModeChanged(self) } }
    }

    init(session: HTMLAppSession, mode: HTMLAppHostMode) {
        self.session = session
        self.mode = mode
        super.init(frame: .zero)
        backgroundColor = .clear
    }

    required init?(coder: NSCoder) { nil }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { session.attach(self) } else { session.detach(self) }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        session.hostLaidOut(self)
    }
}

private struct WeakHost {
    weak var view: HTMLAppHostView?
}

/// Receives the page's reported height without the web view retaining the session.
@MainActor
private final class LayoutMessageHandler: NSObject, WKScriptMessageHandler {
    weak var session: HTMLAppSession?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        session?.receive(GeneratedHTMLLayoutReport(message: message.body))
    }
}

@MainActor
final class HTMLAppSession: NSObject, ObservableObject, WKNavigationDelegate {
    let key: String
    let webView: WKWebView
    var onHidden: ((HTMLAppSession) -> Void)?

    @Published private(set) var contentHeight: CGFloat?
    /// The height of the page's row in Chat; nil until the page has reported, then see `GeneratedHTMLInlineSizer`.
    @Published private(set) var inlineHeight: CGFloat?
    /// The row cannot show the whole page (it is held, or taller than the tallest frame), so it fades out where it is cut.
    @Published private(set) var isInlineLimited = false
    @Published private(set) var hasArtifact = false
    @Published private(set) var loadFailed = false
    @Published private(set) var isReady = false
    /// A host of this page is in a window right now. A page that loaded but is not attached shows nothing.
    @Published private(set) var isOnScreen = false

    private(set) var presentedRevision: String?
    /// The saved version the server confirmed for the page on screen; nil while it is unconfirmed or was not pinned.
    private(set) var verifiedVersion: Int?
    /// A stopped page belongs to an account or session that has ended; nothing may be shown in it again.
    private var isStopped = false
    private var artifact: HtmlArtifact?
    private var themeCSS: String?
    private var terminations = 0
    private var inlineSizer = GeneratedHTMLInlineSizer()
    /// The row height at which a check was interrupted. Reports made in that frame are for the check, not for the
    /// frame the page was given back, until the row has been laid out again.
    private var interruptedFrameHeight: CGFloat?
    private var layoutWorld: WKContentWorld { .world(name: GeneratedHTMLMetrics.layoutWorldName) }
    private var hosts: [WeakHost] = []
    private var appliedMode: HTMLAppHostMode?
    private let layoutHandler: LayoutMessageHandler

    var isVisible: Bool {
        hosts.removeAll { $0.view == nil }
        return !hosts.isEmpty
    }

    init(key: String) {
        self.key = key
        let layoutHandler = LayoutMessageHandler()
        self.layoutHandler = layoutHandler

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        // The layout script runs in its own world: the page can neither read it nor send heights of its own.
        configuration.userContentController.add(
            layoutHandler, contentWorld: .world(name: GeneratedHTMLMetrics.layoutWorldName),
            name: GeneratedHTMLAppDocument.layoutMessageName
        )

        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        installLayoutScript(page: inlineSizer.page)
        layoutHandler.session = self
        webView.navigationDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.allowsLinkPreview = false
        webView.alpha = 0
    }

    func present(_ newArtifact: HtmlArtifact, revision: String?, themeCSS: String, style: UIUserInterfaceStyle) {
        guard !isStopped else { return }
        // A late answer for an older version never replaces a newer one already on the page.
        guard GeneratedHTMLAppRevision.accepts(current: artifact?.version, incoming: newArtifact.version) else { return }
        presentedRevision = revision
        self.themeCSS = themeCSS
        webView.overrideUserInterfaceStyle = style
        // The same page is never loaded again, whatever else about the saved item (such as being pinned) changed.
        if let artifact, newArtifact.showsSamePage(as: artifact) {
            self.artifact = newArtifact
            return
        }
        artifact = newArtifact
        hasArtifact = true
        loadFailed = false
        terminations = 0
        resetInlineSizing()
        load()
    }

    func markVerified(version: Int) {
        guard !isStopped, artifact?.version == version else { return }
        verifiedVersion = version
    }

    func updateAppearance(_ css: String, style: UIUserInterfaceStyle) {
        if webView.overrideUserInterfaceStyle != style { webView.overrideUserInterfaceStyle = style }
        guard css != themeCSS else { return }
        themeCSS = css
        applyTheme()
    }

    func reload() {
        terminations = 0
        loadFailed = false
        isReady = false
        webView.alpha = 0
        resetInlineSizing()
        load()
    }

    /// A measurement from the page's layout script. Chat's row follows it; the full-screen window has its own size
    /// and must not move the row. Whether it is for the current load, viewport and width is the sizer's to decide.
    func receive(_ report: GeneratedHTMLLayoutReport?) {
        guard let report, !isStopped,
              (webView.superview as? HTMLAppHostView)?.mode.compactPreview == true else { return }
        let bounds = webView.bounds
        if let interrupted = interruptedFrameHeight, abs(bounds.height - interrupted) < 1 { return }
        let host = bounds.height > 0 && bounds.width > 0
            ? GeneratedHTMLInlineSizer.HostSize(height: Double(bounds.height), width: Double(bounds.width)) : nil
        inlineSizer.receive(report, host: host)
        publishInlineState()
    }

    /// A real change of the Chat row's width (a rotation, a split view) is measured again for the new layout, also
    /// for a page that was held, instead of handing it a report made for the old one.
    func hostLaidOut(_ host: HTMLAppHostView) {
        guard host.mode.compactPreview, webView.superview === host else { return }
        if let interrupted = interruptedFrameHeight, abs(host.bounds.height - interrupted) >= 1 {
            interruptedFrameHeight = nil
        }
        if inlineSizer.viewportWidthChanged(Double(host.bounds.width)) { remeasure() }
        publishInlineState()
    }

    private func publishInlineState() {
        let value = inlineSizer.height.map { CGFloat($0) }
        if inlineHeight != value { inlineHeight = value }
        let content = inlineSizer.contentHeight.map { CGFloat($0) }
        if contentHeight != content { contentHeight = content }
        let limited = inlineSizer.isFrameLimited
        if isInlineLimited != limited { isInlineLimited = limited }
    }

    /// A different load of the page starts over at the probe frame and its own script, so nothing about the last one
    /// (its frame, its held state, its late reports) reaches the new one.
    private func resetInlineSizing() {
        interruptedFrameHeight = nil
        let page = inlineSizer.newPage()
        installLayoutScript(page: page)
        publishInlineState()
    }

    private func installLayoutScript(page: Int) {
        guard !isStopped else { return }
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(
            source: GeneratedHTMLAppDocument.layoutScript(page: page),
            injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: layoutWorld
        ))
    }

    /// Asks the page for its geometry again, for a page that was detached or expanded while it was being measured.
    private func remeasure() {
        webView.evaluateJavaScript(GeneratedHTMLAppDocument.remeasureCall, in: nil, in: layoutWorld, completionHandler: nil)
    }

    /// The page is no longer in Chat's row (scrolled away, expanded): a check in flight is dropped and made again
    /// when it returns.
    private func interruptSizing() {
        guard inlineSizer.interrupt() else { return }
        interruptedFrameHeight = webView.bounds.height
        publishInlineState()
    }

    func stop() {
        webView.stopLoading()
        webView.removeFromSuperview()
    }

    /// The account or session this page belonged to has ended: its content is dropped and it never shows again.
    func end() {
        isStopped = true
        hasArtifact = false
        artifact = nil
        verifiedVersion = nil
        stop()
        webView.configuration.userContentController.removeAllUserScripts()
    }

    func attach(_ host: HTMLAppHostView) {
        hosts.removeAll { $0.view == nil || $0.view === host }
        hosts.append(WeakHost(view: host))
        adopt(host)
        isOnScreen = true
    }

    func detach(_ host: HTMLAppHostView) {
        hosts.removeAll { $0.view == nil || $0.view === host }
        if webView.superview === host {
            if host.mode.compactPreview { interruptSizing() }
            if let next = hosts.last?.view { adopt(next) } else { webView.removeFromSuperview() }
        }
        isOnScreen = !hosts.isEmpty
        if hosts.isEmpty { onHidden?(self) }
    }

    func hostModeChanged(_ host: HTMLAppHostView) {
        guard webView.superview === host else { return }
        configureScrolling(for: host.mode)
        if host.mode.compactPreview { remeasure() } else { interruptSizing() }
    }

    private func adopt(_ host: HTMLAppHostView) {
        if webView.superview !== host { host.addSubview(webView) }
        webView.frame = host.bounds
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        configureScrolling(for: host.mode)
        // A page that was measured while no Chat row held it reports its geometry again for this one.
        if host.mode.compactPreview { remeasure() } else { interruptSizing() }
    }

    private func configureScrolling(for mode: HTMLAppHostMode) {
        let scrollView = webView.scrollView
        scrollView.pinchGestureRecognizer?.isEnabled = !mode.compactPreview
        if scrollView.isScrollEnabled == mode.compactPreview { scrollView.isScrollEnabled = !mode.compactPreview }
        guard appliedMode != mode else { return }
        appliedMode = mode
        if mode.isVoicePanel {
            let inset = GeneratedHTMLMetrics.voicePanelEdgeInset
            scrollView.contentInsetAdjustmentBehavior = .never
            scrollView.contentInset = UIEdgeInsets(top: inset, left: 0, bottom: inset, right: 0)
            scrollView.verticalScrollIndicatorInsets = scrollView.contentInset
            scrollView.setContentOffset(CGPoint(x: 0, y: -inset), animated: false)
        } else {
            scrollView.contentInsetAdjustmentBehavior = .automatic
            scrollView.contentInset = .zero
            scrollView.verticalScrollIndicatorInsets = .zero
            if mode.compactPreview {
                scrollView.setContentOffset(CGPoint(x: 0, y: -scrollView.adjustedContentInset.top), animated: false)
            }
        }
    }

    private func load() {
        guard let artifact else { return }
        webView.loadHTMLString(
            GeneratedHTMLAppDocument.sandboxedDocument(artifact.html, themeCSS: themeCSS), baseURL: nil
        )
    }

    private func applyTheme() {
        guard let themeCSS else { return }
        webView.callAsyncJavaScript(
            "const style = document.getElementById('\(GeneratedHTMLAppDocument.themeStyleID)'); if (style) style.textContent = css;",
            arguments: ["css": themeCSS], in: nil, in: .page, completionHandler: nil
        )
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        applyTheme()
        isReady = true
        webView.alpha = 1
    }

    /// iOS ends the page's process when memory is short. The page loads again, a few times, then shows as failed with
    /// Retry rather than staying blank.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        terminations += 1
        isReady = false
        webView.alpha = 0
        resetInlineSizing()
        if terminations > GeneratedHTMLMetrics.processRecoveryLimit {
            loadFailed = true
        } else {
            load()
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard navigationAction.targetFrame?.isMainFrame == true,
              navigationAction.request.url?.scheme == "about" else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

/// Keeps the pages Dan has just seen alive, so scrolling Chat back, opening a window or returning to Voice does not
/// reload them or reset what he changed in them. Pages nobody is showing are dropped beyond a small number, and all
/// of them when iOS warns about memory, and when the account or session ends: nothing from one account is ever shown
/// to the next.
@MainActor
final class HTMLAppSessionStore {
    static let shared = HTMLAppSessionStore()

    private var registry = HTMLAppSessionRegistry<HTMLAppSession>()

    private init() {
        NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.evictHidden(keeping: 0) }
        }
    }

    func session(artifactId: String, version: Int?, scope: HTMLAppSessionRegistry<HTMLAppSession>.Scope) -> HTMLAppSession {
        let key = HTMLAppSessionRegistry<HTMLAppSession>.key(artifactId: artifactId, version: version, scope: scope)
        return registry.value(for: key) {
            let session = HTMLAppSession(key: key)
            session.onHidden = { [weak self] _ in self?.evictHidden(keeping: GeneratedHTMLMetrics.hiddenSessionLimit) }
            return session
        }
    }

    /// Ends every page, shown or not. Called when the session or account changes.
    func reset() {
        registry.removeAll().forEach { $0.end() }
    }

    private func evictHidden(keeping limit: Int) {
        registry.evictHidden(keeping: limit, isVisible: { $0.isVisible }).forEach { $0.stop() }
    }
}

private enum HTMLAppTheme {
    static func css(_ palette: JarvisPaletteSelection, scheme: ColorScheme) -> String {
        func color(_ value: UIColor) -> String {
            func rgb(in style: UIUserInterfaceStyle) -> String {
                var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                _ = value.resolvedColor(with: UITraitCollection(userInterfaceStyle: style))
                    .getRed(&r, green: &g, blue: &b, alpha: &a)
                return "rgb(\(Int((r * 255).rounded())) \(Int((g * 255).rounded())) \(Int((b * 255).rounded())))"
            }
            return "light-dark(\(rgb(in: .light)), \(rgb(in: .dark)))"
        }
        return """
        :root {
            color-scheme: \(scheme == .dark ? "dark" : "light") !important;
            --jarvis-text: \(color(.label));
            --jarvis-muted: \(color(.secondaryLabel));
            --jarvis-background: \(color(GeneratedHTMLMetrics.solidBackground));
            --jarvis-accent: \(color(UIColor(palette.primaryColor)));
            --jarvis-accent-warm: var(--jarvis-accent);
            --jarvis-accent-secondary: \(color(UIColor(palette.secondaryColor)));
            --jarvis-error: \(color(.systemRed));
        }
        html, body, [data-jarvis-document-root] { background: transparent !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }
        :where(body) { margin: 0; color: var(--jarvis-text); font-family: system-ui, sans-serif; }
        [data-jarvis-standalone-title] { display: none !important; }
        body { overflow-wrap: anywhere; }
        :where(img, svg, canvas, video) { max-inline-size: 100%; }
        :where(pre) { white-space: pre-wrap; }
        :where(a) { color: var(--jarvis-accent); }
        """
    }
}
