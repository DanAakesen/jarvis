import JarvisCore
import SwiftUI
import WebKit

private enum JarvisMailHTMLMetrics {
    /// The page is laid out, unseen, in this height until it has drawn.
    static let unseen: CGFloat = 1
}

/// One message's body: the plain text at once, then the sender's own layout when Jarvis has it and it has drawn.
/// Only an expanded message has one, so only its pictures are ever fetched.
struct JarvisMailBodyView<Plain: View>: View {
    let store: JarvisMailStore
    let message: JarvisMailMessage
    @ViewBuilder let plain: () -> Plain

    @Environment(\.openURL) private var openURL
    @Environment(\.jarvisTheme) private var theme
    @State private var height = JarvisMailHTMLMetrics.unseen
    @State private var isDrawn = false
    @State private var hasFailed = false

    private struct Read: Hashable {
        let messageId: String
        let isConnected: Bool
        let isOffline: Bool
        let isMissing: Bool
    }

    var body: some View {
        let id = message.messageId
        let presentation = store.presentations[id]
        let html = hasFailed ? nil : presentation?.html
        let isShown = isDrawn && html != nil
        VStack(alignment: .leading, spacing: 0) {
            if !isShown { plain() }
            if let html {
                JarvisMailWebView(
                    html: html,
                    onLink: { openURL($0) },
                    onHeight: { next in
                        height = next
                        if next > JarvisMailHTMLMetrics.unseen { isDrawn = true }
                    },
                    onFailure: { hasFailed = true }
                )
                .frame(height: isShown ? height : JarvisMailHTMLMetrics.unseen)
                .padding(.top, isShown ? theme.spacing.medium : 0)
                .opacity(isShown ? 1 : 0)
                .accessibilityHidden(!isShown)
                .accessibilityIdentifier("mail.layout")
            }
        }
        .task(id: Read(messageId: id, isConnected: store.isConnected, isOffline: store.isOffline,
                       isMissing: presentation == nil)) {
            store.requestPresentation(of: message)
        }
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
        private var fit = JarvisMailDocumentFit()
        private var sizeObservation: NSKeyValueObservation?
        private var isLoaded = false
        private var terminations = 0

        func attach(_ webView: WKWebView) {
            webView.navigationDelegate = self
            sizeObservation = webView.scrollView.observe(\.contentSize) { [weak self, weak webView] _, _ in
                Task { @MainActor in
                    guard let self, let webView else { return }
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
            isLoaded = false
            fit = JarvisMailDocumentFit()
            webView.pageZoom = 1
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

        private func measure(_ webView: WKWebView) {
            let size = webView.scrollView.contentSize
            guard shown != nil, fit.measure(contentWidth: Double(size.width), contentHeight: Double(size.height),
                                            width: Double(webView.bounds.width)) else { return }
            if webView.pageZoom != CGFloat(fit.zoom) { webView.pageZoom = CGFloat(fit.zoom) }
            if isLoaded { onHeight(CGFloat(fit.height)) }
        }

        /// The text and layout show as soon as they are drawn; slow or failed pictures never hold them back.
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            isLoaded = true
            measure(webView)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            fit.loadingFinished()
            measure(webView)
            if fit.height > 1 { onHeight(CGFloat(fit.height)) }
            // Every picture has settled. The app's own script, in its own world; the mail's scripts stay off.
            let page = shown
            webView.evaluateJavaScript(
                JarvisMailDocument.replaceFailedPictures, in: nil, in: .defaultClient
            ) { [weak self] result in
                let replaced = (try? result.get()) as? Int ?? 0
                Task { @MainActor in
                    // A view collapsed, closed or reloaded meanwhile is left alone.
                    guard let self, replaced > 0, self.shown == page else { return }
                    self.fit.forgetHeight()
                    self.onHeight(1)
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
