#if canImport(SwiftUI)
import SwiftUI

/// A shared wrapper for native, indeterminate progress indicators.
/// It keeps SwiftUI's current platform rendering and only exposes the options used by existing call sites.
public struct JarvisProgressIndicator: View {
    private let title: Text?
    private let controlSize: ControlSize?

    public init(title: Text? = nil, controlSize: ControlSize? = nil) {
        self.title = title
        self.controlSize = controlSize
    }

    @ViewBuilder
    public var body: some View {
        if let controlSize {
            indicator.controlSize(controlSize)
        } else {
            indicator
        }
    }

    @ViewBuilder
    private var indicator: some View {
        if let title {
            ProgressView { title }
        } else {
            ProgressView()
        }
    }
}
#endif
