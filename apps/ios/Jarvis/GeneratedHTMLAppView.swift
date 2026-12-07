import JarvisCore
import SwiftUI
import UIKit
import WebKit

private enum GeneratedHTMLMetrics {
    static let chatVisualPreviewMaxHeight: CGFloat = 280
    static let voicePanelEdgeInset: CGFloat = 14
    static let chatVisualFadeDepth: CGFloat = 14
    static let failureMinimumHeight: CGFloat = 160

    static let solidBackground = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 22.0 / 255, green: 28.0 / 255, blue: 36.0 / 255, alpha: 1)
            : UIColor(red: 239.0 / 255, green: 232.0 / 255, blue: 220.0 / 255, alpha: 1)
    }
}

struct HTMLAppRenderer: View {
    let artifactId: String
    let runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    var artifactVersion: Int? = nil
    var voiceHeight: CGFloat? = nil
    var isInlineChat = false
    var fullScreen = false
    var revision: String? = nil

    @Environment(\.colorScheme) private var colorScheme

    @State private var artifact: HtmlArtifact?
    @State private var failedArtifactID: String?
    @State private var attempt = 0

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let artifact, artifact.id.caseInsensitiveCompare(artifactId) == .orderedSame {
                let app = SandboxedHTMLApp(
                    artifact: artifact,
                    colorScheme: colorScheme,
                    isVoicePanel: voiceHeight != nil,
                    compactPreview: isInlineChat,
                    palette: JarvisPalette.shared.selection
                )
                if isInlineChat {
                    app.containerRelativeFrame(.vertical) { height, _ in
                        min(height * 0.42, GeneratedHTMLMetrics.chatVisualPreviewMaxHeight)
                    }
                    .mask {
                        VStack(spacing: 0) {
                            LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                                .frame(height: GeneratedHTMLMetrics.chatVisualFadeDepth)
                            Color.black
                            LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                                .frame(height: GeneratedHTMLMetrics.chatVisualFadeDepth)
                        }
                    }
                } else if fullScreen {
                    app.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let voiceHeight {
                    // This height is resolved by the voice panel layout; density scaling would change its contract.
                    app.frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, maxHeight: voiceHeight)
                } else {
                    app.jarvisThemeFrame(minHeight: 560, maxHeight: 560)
                }
            }
            if failedArtifactID == artifactId {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    Text(text(.htmlAppLoadFailed))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    JarvisLabelledButton(title: text(.retry)) { attempt += 1 }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else if artifact?.id.caseInsensitiveCompare(artifactId) != .orderedSame {
                JarvisLoadingView(title: text(.htmlAppLoading))
                    .frame(maxWidth: .infinity, minHeight: GeneratedHTMLMetrics.failureMinimumHeight)
            }
        }
        .task(id: "\(artifactId)-\(revision ?? "")-\(artifactVersion ?? 0)-\(attempt)") {
            if artifact?.id.caseInsensitiveCompare(artifactId) != .orderedSame { artifact = nil }
            failedArtifactID = nil
            do {
                let loadedArtifact = try await runtime.loadHTMLArtifact(id: artifactId, version: artifactVersion)
                guard !Task.isCancelled else { return }
                artifact = loadedArtifact
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                failedArtifactID = artifactId
            }
        }
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}

private struct SandboxedHTMLApp: UIViewRepresentable {
    let artifact: HtmlArtifact
    let colorScheme: ColorScheme
    let isVoicePanel: Bool
    let compactPreview: Bool
    let palette: JarvisPaletteSelection

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        if isVoicePanel {
            webView.scrollView.contentInsetAdjustmentBehavior = .never
            let inset = GeneratedHTMLMetrics.voicePanelEdgeInset
            webView.scrollView.contentInset = UIEdgeInsets(top: inset, left: 0, bottom: inset, right: 0)
            webView.scrollView.verticalScrollIndicatorInsets = webView.scrollView.contentInset
            webView.scrollView.setContentOffset(CGPoint(x: 0, y: -inset), animated: false)
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let allowsInternalScrolling = !compactPreview
        webView.scrollView.pinchGestureRecognizer?.isEnabled = !compactPreview
        if webView.scrollView.isScrollEnabled != allowsInternalScrolling {
            webView.scrollView.isScrollEnabled = allowsInternalScrolling
            if compactPreview {
                webView.scrollView.setContentOffset(CGPoint(x: 0, y: -webView.scrollView.adjustedContentInset.top), animated: false)
            }
        }
        let appearance: UIUserInterfaceStyle = colorScheme == .dark ? .dark : .light
        if webView.overrideUserInterfaceStyle != appearance {
            webView.overrideUserInterfaceStyle = appearance
        }
        let coordinator = context.coordinator
        let theme = Self.windowAppearance(palette, scheme: colorScheme)
        let themeChanged = coordinator.theme != theme
        coordinator.theme = theme
        if coordinator.loadedArtifact != artifact {
            coordinator.loadedArtifact = artifact
            webView.loadHTMLString(Self.sandboxedDocument(artifact.html, theme: theme), baseURL: nil)
        } else if themeChanged {
            coordinator.updateTheme(in: webView)
        }
    }

    private static func sandboxedDocument(_ html: String, theme: String?) -> String {
        let policy = """
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'">
        <meta name="referrer" content="no-referrer">
        """
        let appearance = theme.map {
            """
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style id="jarvis-voice-theme">\($0)</style>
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

    private static func windowAppearance(_ palette: JarvisPaletteSelection, scheme: ColorScheme) -> String {
        func color(_ value: UIColor) -> String {
            func rgb(in style: UIUserInterfaceStyle) -> String {
                var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                _ = value.resolvedColor(with: UITraitCollection(userInterfaceStyle: style))
                    .getRed(&r, green: &g, blue: &b, alpha: &a)
                return "rgb(\(Int((r * 255).rounded())) \(Int((g * 255).rounded())) \(Int((b * 255).rounded()))"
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

    final class Coordinator: NSObject, WKNavigationDelegate {
        var loadedArtifact: HtmlArtifact?
        var theme: String?

        func updateTheme(in webView: WKWebView) {
            guard let theme else { return }
            webView.callAsyncJavaScript(
                "const style = document.getElementById('jarvis-voice-theme'); if (style) style.textContent = css;",
                arguments: ["css": theme], in: nil, in: .page, completionHandler: nil
            )
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            updateTheme(in: webView)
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
}
