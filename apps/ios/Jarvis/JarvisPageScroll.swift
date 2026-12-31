import SwiftUI

/// Session-owned vertical positions. Recording a scroll never publishes a change to the whole page.
@MainActor
final class JarvisPageScroll {
    fileprivate var offsets: [String: CGFloat] = [:]

    fileprivate func remember(_ offset: CGFloat, key: String) {
        if offsets[key] == nil, offsets.count >= 32, let first = offsets.keys.first {
            offsets.removeValue(forKey: first)
        }
        offsets[key] = max(0, offset)
    }
}

private struct JarvisRememberScroll: ViewModifier {
    let memory: JarvisPageScroll
    let key: String
    let ready: Bool
    let directed: Bool
    @State private var position = ScrollPosition()
    @State private var restored: String?

    func body(content: Content) -> some View {
        content
            .scrollPosition($position)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, offset in
                guard ready, restored == key else { return }
                memory.remember(offset, key: key)
            }
            .task(id: ready ? key : nil) {
                guard ready, !Task.isCancelled else { restored = nil; return }
                if !directed {
                    if let kept = memory.offsets[key] { position.scrollTo(y: kept) }
                    else if restored != nil { position.scrollTo(y: 0) }
                }
                restored = key
            }
    }
}

extension View {
    func jarvisRememberScroll(
        _ memory: JarvisPageScroll, key: String, ready: Bool = true, directed: Bool = false
    ) -> some View {
        modifier(JarvisRememberScroll(memory: memory, key: key, ready: ready, directed: directed))
    }
}
