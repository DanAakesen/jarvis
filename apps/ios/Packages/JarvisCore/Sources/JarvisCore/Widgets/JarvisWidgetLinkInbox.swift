import Foundation

/// Hands a page link from a Control Centre control to the app (build 188). A control opens the app through an
/// `OpenIntent`, which runs in the app's process and gives no URL to `onOpenURL`, so the intent delivers its
/// `jarvis-widget://` link here and the gate takes it exactly as it takes an opened URL: held until Face ID unlocks,
/// then routed by `JarvisWidgetLink`. A link that arrives before the gate is listening (a cold start) is kept, and only
/// the latest one: two quick taps open the last page asked for, once.
@MainActor
public final class JarvisWidgetLinkInbox {
    public static let shared = JarvisWidgetLinkInbox()

    private var pending: URL?

    public var handler: ((URL) -> Void)? {
        didSet {
            guard let handler, let pending else { return }
            self.pending = nil
            handler(pending)
        }
    }

    public init() {}

    public func deliver(_ url: URL) {
        guard url.scheme == JarvisWidgetLink.scheme else { return }
        if let handler {
            handler(url)
        } else {
            pending = url
        }
    }
}
