import JarvisCore
import SwiftUI
import WebKit

private enum JarvisMailHTMLMetrics {
    /// The page is laid out, unseen, in this height until it has drawn.
    static let unseen: CGFloat = 1
    static let inset: CGFloat = 20
}

/// One message's body: the plain text at once, then the sender's own layout when Jarvis has it and it has drawn.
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
        let loadsPictures = store.picturesAllowed.contains(id)
        let html = hasFailed ? nil : presentation?.html
        let isShown = isDrawn && html != nil
        VStack(alignment: .leading, spacing: 0) {
            if !isShown { plain() }
            if isShown && presentation?.hasRemotePictures == true && !loadsPictures {
                JarvisStatusBanner(systemImage: "photo", title: "Pictures not loaded.", actionTitle: "Load pictures") {
                    store.loadPictures(of: id)
                }
                .padding(.horizontal, JarvisMailHTMLMetrics.inset)
                .padding(.top, theme.spacing.small)
                .accessibilityIdentifier("mail.loadPictures")
            }
            if let html {
                JarvisMailWebView(
                    html: html, loadsPictures: loadsPictures,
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
/// network unless Dan asked for the pictures, and no navigation. A tapped safe link goes to the app's own handler.
private struct JarvisMailWebView: UIViewRepresentable {
    let html: String
    let loadsPictures: Bool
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
        coordinator.show(html, loadsPictures: loadsPictures, in: webView)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.stop(webView)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var onLink: (URL) -> Void = { _ in }
        var onHeight: (CGFloat) -> Void = { _ in }
        var onFailure: () -> Void = {}
        private var shown: (html: String, loadsPictures: Bool)?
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

        /// Loads the page once, and again only when Dan asks for its pictures. Nothing is loaded without the
        /// network rules in place.
        func show(_ html: String, loadsPictures: Bool, in webView: WKWebView) {
            if let shown, shown.html == html, shown.loadsPictures == loadsPictures { return }
            shown = (html, loadsPictures)
            isLoaded = false
            fit = JarvisMailDocumentFit()
            webView.pageZoom = 1
            let identifier = loadsPictures ? "jarvis-mail-pictures" : "jarvis-mail-blocked"
            WKContentRuleListStore.default().compileContentRuleList(
                forIdentifier: identifier,
                encodedContentRuleList: JarvisMailDocument.contentRules(loadsRemotePictures: loadsPictures)
            ) { [weak self, weak webView] list, _ in
                Task { @MainActor in
                    guard let self, let webView, let current = self.shown, current.html == html,
                          current.loadsPictures == loadsPictures else { return }
                    guard let list else { return self.onFailure() }
                    let content = webView.configuration.userContentController
                    content.removeAllContentRuleLists()
                    content.add(list)
                    webView.loadHTMLString(
                        JarvisMailDocument.page(html, loadsRemotePictures: loadsPictures), baseURL: nil
                    )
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

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isLoaded = true
            measure(webView)
            if fit.height > 1 { onHeight(CGFloat(fit.height)) }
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
            show(current.html, loadsPictures: current.loadsPictures, in: webView)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            let url = navigationAction.request.url
            if navigationAction.navigationType == .linkActivated {
                if let url, let link = JarvisMailDocument.externalLink(url) { onLink(link) }
                decisionHandler(.cancel)
                return
            }
            // Only the message's own page ever loads here.
            let isOwnPage = navigationAction.targetFrame?.isMainFrame == true && url?.scheme == "about"
            decisionHandler(isOwnPage ? .allow : .cancel)
        }
    }
}
