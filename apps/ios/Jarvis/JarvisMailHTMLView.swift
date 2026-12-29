import JarvisCore
import SwiftUI
import WebKit

private enum JarvisMailHTMLMetrics {
    /// The page is laid out, unseen, in this height until it is ready.
    static let unseen: CGFloat = 1
    static let inset: CGFloat = 20
    static let skeletonShort: CGFloat = 140
    /// How often the page is asked for its size before the message's text is shown instead.
    static let retries = 100
    static let retryEvery: Duration = .milliseconds(100)
}

/// One message's body. It loads until the sender's own layout is ready at the right width, and only then shows it; the
/// message's text is shown only when there is no layout or it cannot be drawn. Only an expanded message has one, so
/// only its pictures are ever fetched.
struct JarvisMailBodyView<Plain: View>: View {
    let store: JarvisMailStore
    let message: JarvisMailMessage
    @ViewBuilder let plain: () -> Plain

    @Environment(\.openURL) private var openURL
    @Environment(\.jarvisTheme) private var theme
    @State private var height = JarvisMailHTMLMetrics.unseen
    /// The layout that is drawn, or that failed to draw; a new one loads again.
    @State private var drawn: String?
    @State private var failed: String?

    private struct Read: Hashable {
        let messageId: String
        let isConnected: Bool
        let isOffline: Bool
        let isMissing: Bool
    }

    var body: some View {
        let id = message.messageId
        let content = store.bodyContent(of: message)
        let html: String? = if case .layout(let page) = content, page != failed { page } else { nil }
        let isShown = html != nil && drawn == html
        VStack(alignment: .leading, spacing: 0) {
            if !isShown {
                if content == .loading || html != nil { loading } else { plain() }
            }
            if let html {
                JarvisMailWebView(
                    html: html,
                    onLink: { openURL($0) },
                    onHeight: { next in
                        height = next
                        drawn = html
                    },
                    onFailure: { failed = html }
                )
                .frame(height: isShown ? height : JarvisMailHTMLMetrics.unseen)
                .padding(.top, isShown ? theme.spacing.medium : 0)
                .opacity(isShown ? 1 : 0)
                .accessibilityHidden(!isShown)
                .accessibilityIdentifier("mail.layout")
            }
        }
        .onChange(of: content == .loading) { _, isLoading in
            // Read again: the same words must still be drawn again before they show.
            if isLoading { (drawn, failed) = (nil, nil) }
        }
        .task(id: Read(messageId: id, isConnected: store.isConnected, isOffline: store.isOffline,
                       isMissing: store.presentations[id] == nil)) {
            store.requestPresentation(of: message)
        }
    }

    private var loading: some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisSkeletonLine(width: JarvisMailHTMLMetrics.skeletonShort)
            JarvisSkeletonLine()
            JarvisSkeletonLine()
        }
        .padding(.horizontal, JarvisMailHTMLMetrics.inset)
        .padding(.top, theme.spacing.medium)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading message")
        .accessibilityIdentifier("mail.loading")
    }
}

/// An email's page, shut off from the app: no scripts, no bridge, no stored data or account cookies, nothing from the
/// network but its pictures, and no navigation. A tapped safe link goes to the app's own handler.
private struct JarvisMailWebView: UIViewRepresentable {
    let html: String
    let onLink: (URL) -> Void
    let onHeight: (CGFloat) -> Void
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.dataDetectorTypes = []
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.allowsLinkPreview = false
        webView.overrideUserInterfaceStyle = .light
        webView.backgroundColor = .white
        webView.scrollView.backgroundColor = .white
        // The message page scrolls; this view is as tall as its content.
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        context.coordinator.attach(webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let coordinator = context.coordinator
        coordinator.onLink = onLink
        coordinator.onHeight = onHeight
        coordinator.onFailure = onFailure
        coordinator.show(html, in: webView)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.stop(webView)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var onLink: (URL) -> Void = { _ in }
        var onHeight: (CGFloat) -> Void = { _ in }
        var onFailure: () -> Void = {}
        private var shown: String?
        private var sizing = JarvisMailDocumentSizing()
        private var sizeObservation: NSKeyValueObservation?
        private var contentSize = CGSize.zero
        private var isLoaded = false
        private var isMeasuring = false
        private var measuresAgain = false
        private var retries = 0
        private var terminations = 0

        func attach(_ webView: WKWebView) {
            webView.navigationDelegate = self
            // A change only asks the page to measure itself again; the size read here is never used to scale it.
            sizeObservation = webView.scrollView.observe(\.contentSize) { [weak self, weak webView] _, _ in
                Task { @MainActor in
                    guard let self, let webView, self.contentSize != webView.scrollView.contentSize else { return }
                    self.contentSize = webView.scrollView.contentSize
                    self.measure(webView)
                }
            }
        }

        func stop(_ webView: WKWebView) {
            sizeObservation?.invalidate()
            sizeObservation = nil
            shown = nil
            webView.navigationDelegate = nil
            webView.stopLoading()
        }

        /// Loads the page once. Nothing is loaded without the network rules in place.
        func show(_ html: String, in webView: WKWebView) {
            guard shown != html else { return }
            shown = html
            sizing = JarvisMailDocumentSizing()
            contentSize = .zero
            (isLoaded, isMeasuring, measuresAgain, retries) = (false, false, false, 0)
            WKContentRuleListStore.default().compileContentRuleList(
                forIdentifier: "jarvis-mail", encodedContentRuleList: JarvisMailDocument.contentRules
            ) { [weak self, weak webView] list, _ in
                Task { @MainActor in
                    guard let self, let webView, self.shown == html else { return }
                    guard let list else { return self.onFailure() }
                    let content = webView.configuration.userContentController
                    content.removeAllContentRuleLists()
                    content.add(list)
                    webView.loadHTMLString(JarvisMailDocument.page(html), baseURL: nil)
                }
            }
        }

        /// The app's own script, in its own world (the mail's scripts stay off), lays the page out at the view's width.
        private func measure(_ webView: WKWebView) {
            guard isLoaded, let page = shown else { return }
            guard !isMeasuring else {
                measuresAgain = true
                return
            }
            isMeasuring = true
            webView.evaluateJavaScript(JarvisMailDocument.fit, in: nil, in: .defaultClient) { [weak self, weak webView] result in
                let measure = JarvisMailDocumentMeasure(try? result.get())
                Task { @MainActor in
                    // A view collapsed, closed or reloaded meanwhile is left alone.
                    guard let self, let webView, self.shown == page else { return }
                    self.isMeasuring = false
                    if let measure {
                        // An area not painted yet shows the mail's own colour, never a white flash on a dark mail.
                        let paper = measure.paper.map { CGFloat($0 / 255) }
                        webView.backgroundColor = UIColor(red: paper[0], green: paper[1], blue: paper[2], alpha: 1)
                        webView.scrollView.backgroundColor = webView.backgroundColor
                    }
                    if let measure, self.sizing.take(measure, viewWidth: Double(webView.bounds.width)) {
                        self.onHeight(CGFloat(self.sizing.height))
                    }
                    if !self.sizing.isReady {
                        self.retry(webView, page: page)
                    } else if self.measuresAgain {
                        self.measuresAgain = false
                        self.measure(webView)
                    }
                }
            }
        }

        /// Not yet laid out at the view's width: asked again shortly, and given up on rather than loading for ever.
        private func retry(_ webView: WKWebView, page: String) {
            retries += 1
            guard retries <= JarvisMailHTMLMetrics.retries else { return onFailure() }
            Task { [weak self, weak webView] in
                try? await Task.sleep(for: JarvisMailHTMLMetrics.retryEvery)
                guard let self, let webView, self.shown == page, !self.sizing.isReady else { return }
                self.measure(webView)
            }
        }

        /// The layout shows once parsed and measured; slow or failed pictures never hold it back.
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            isLoaded = true
            measure(webView)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            sizing.loadingFinished()
            // Every picture has settled: a failed one becomes its description, and the page is measured again.
            let page = shown
            webView.evaluateJavaScript(
                JarvisMailDocument.replaceFailedPictures, in: nil, in: .defaultClient
            ) { [weak self, weak webView] _ in
                Task { @MainActor in
                    guard let self, let webView, self.shown == page else { return }
                    self.measure(webView)
                }
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if !isLoaded { onFailure() }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                     withError error: Error) {
            if !isLoaded { onFailure() }
        }

        /// iOS ends the page's process when memory is short. It loads once more, then the plain text returns.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            terminations += 1
            guard terminations == 1, let current = shown else { return onFailure() }
            shown = nil
            show(current, in: webView)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            switch JarvisMailDocument.navigation(
                to: navigationAction.request.url, isTap: navigationAction.navigationType == .linkActivated,
                isMainFrame: navigationAction.targetFrame?.isMainFrame == true
            ) {
            case .load:
                decisionHandler(.allow)
            case .open(let link):
                onLink(link)
                decisionHandler(.cancel)
            case .refuse:
                decisionHandler(.cancel)
            }
        }
    }
}
