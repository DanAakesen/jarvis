import JarvisCore
import SwiftUI

/// Soft black scrim that keeps floating controls readable over scrolling text; solid when transparency is reduced.
struct WatchEdgeFade: View {
    var edge: VerticalEdge
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    var body: some View {
        LinearGradient(colors: [.black.opacity(reduceTransparency ? 1 : 0), .black.opacity(reduceTransparency ? 1 : 0.88)],
                       startPoint: edge == .bottom ? .top : .bottom, endPoint: edge == .bottom ? .bottom : .top)
            .allowsHitTesting(false).accessibilityHidden(true)
    }
}
