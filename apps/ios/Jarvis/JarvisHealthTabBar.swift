import SwiftUI

/// The Health tabs in the floating bar. Same look as `JarvisFloatingBarTabs`, but the strip scrolls the selected tab
/// into view, so Body or Nutrition is never hidden behind the edge when the six tabs do not fit.
struct JarvisHealthTabBar: View {
    let title: String
    let items: [JarvisTabItem<JarvisHealthTab>]
    @Binding var selection: JarvisHealthTab
    @Environment(\.jarvisDesign) private var design

    private enum Metrics {
        static let spacing: CGFloat = 2
        static let inset: CGFloat = 11
        static let height: CGFloat = 36
    }

    var body: some View {
        let palette = design.palette
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: Metrics.spacing) {
                    ForEach(Array(items.enumerated()), id: \.element.tag) { index, item in
                        let isSelected = item.tag == selection
                        Button { selection = item.tag } label: {
                            Text(item.title)
                                .font(JarvisFont.font(size: 13, weight: isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? palette.ink : palette.inkMuted)
                                .lineLimit(1)
                                .padding(.horizontal, Metrics.inset)
                                .frame(height: Metrics.height)
                                .background {
                                    if isSelected {
                                        Capsule().fill(palette.fillSelected)
                                            .overlay { Capsule().strokeBorder(palette.line, lineWidth: 1) }
                                    }
                                }
                                .frame(minHeight: JarvisShellMetrics.touch)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .id(item.tag)
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                        .accessibilityIdentifier(item.identifier ?? "health.tab.\(index)")
                    }
                }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .clipShape(Capsule())
            .jarvisMotion(.fast, value: selection)
            .onAppear { proxy.scrollTo(selection, anchor: .center) }
            .onChange(of: selection) { _, value in proxy.scrollTo(value, anchor: .center) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }
}
