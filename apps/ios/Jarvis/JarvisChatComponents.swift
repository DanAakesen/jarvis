import JarvisCore
import SwiftUI

/// The Chat header (`ScreenPhoneApp`): the title, the "Needs you" bell with its count and the one magnifier. It
/// draws in the top slot and inline only; the bottom slot stays empty so nothing else floats above the composer.
struct JarvisChatHeader: View {
    let title: String
    let needsYouCount: Int
    let onNeedsYou: () -> Void
    @Environment(\.jarvisHeaderSlot) private var slot
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        if slot != .bottom {
            HStack(alignment: .center, spacing: theme.spacing.small) {
                Text(title)
                    .jarvisType(.title)
                    .foregroundStyle(design.palette.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("page.title")
                JarvisIconButton(
                    title: needsYouCount > 0 ? "Needs you, \(needsYouCount)" : "Needs you",
                    systemImage: "bell",
                    identifier: "chat.notifications",
                    badge: needsYouCount,
                    action: onNeedsYou
                )
                JarvisHeaderSearchButton()
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.small)
            .background(design.palette.page, ignoresSafeAreaEdges: .top)
        }
    }
}

/// A centred day label between two hairlines (`.jv-divider`), placed where the day changes in the thread.
struct JarvisChatDayDivider: View {
    let label: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(spacing: theme.spacing.medium) {
            rule
            Text(label)
                .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
                .foregroundStyle(design.palette.inkFaint)
                .fixedSize()
            rule
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var rule: some View {
        Rectangle()
            .fill(design.palette.line)
            .frame(height: JarvisChatThreadMetrics.hairline)
    }
}

/// The small time line under a reply (`.jv-msgmeta`).
struct JarvisChatMeta: View {
    let text: String
    var identifier: String?
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Text(text)
            .font(JarvisFont.font(size: JarvisChatThreadMetrics.metaSize))
            .foregroundStyle(design.palette.inkFaint)
            .accessibilityIdentifier(identifier ?? "")
    }
}

/// Dan's message (`.jv-bubble`): a selected-fill bubble, at most 78 percent of the thread, against the trailing edge.
struct JarvisChatUserBubble<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        JarvisChatFractionLayout(fraction: JarvisChatThreadMetrics.userBubbleFraction) {
            content
                .padding(.horizontal, JarvisChatThreadMetrics.bubbleHorizontalInset)
                .padding(.vertical, JarvisChatThreadMetrics.bubbleVerticalInset)
                .background(
                    design.palette.fillSelected,
                    in: RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
                )
        }
    }
}

/// Lays its content out at most `fraction` of the offered width, against the trailing edge.
private struct JarvisChatFractionLayout: Layout {
    let fraction: CGFloat

    private func childProposal(_ width: CGFloat?) -> ProposedViewSize {
        ProposedViewSize(width: width.map { $0.isFinite ? $0 * fraction : $0 }, height: nil)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let size = child.sizeThatFits(childProposal(proposal.width))
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? size.width
        return CGSize(width: width, height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let child = subviews.first else { return }
        child.place(at: CGPoint(x: bounds.maxX, y: bounds.minY), anchor: .topTrailing,
                    proposal: childProposal(bounds.width))
    }
}

enum JarvisChatThreadMetrics {
    static let metaSize: CGFloat = 12
    static let bodySize: CGFloat = 14
    static let hairline: CGFloat = 1
    static let userBubbleFraction: CGFloat = 0.78
    static let bubbleHorizontalInset: CGFloat = 12
    static let bubbleVerticalInset: CGFloat = 8
}

/// Day labels and message times for the thread, in the user's time zone.
enum JarvisChatTime {
    static func date(_ value: String) -> Date? {
        let parser = ISO8601DateFormatter()
        if let date = parser.date(from: value) { return date }
        parser.formatOptions.insert(.withFractionalSeconds)
        return parser.date(from: value)
    }

    static func time(_ date: Date, calendar: Calendar = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = JarvisAppLanguage.en.locale
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    /// "Today", "Yesterday", or the weekday and date.
    static func dayLabel(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
            return "Yesterday"
        }
        let formatter = DateFormatter()
        formatter.locale = JarvisAppLanguage.en.locale
        formatter.timeZone = calendar.timeZone
        formatter.setLocalizedDateFormatFromTemplate("EEEdMMM")
        return formatter.string(from: date)
    }

    /// Whether `date` starts a new day compared with `previous` (the first message always does).
    static func startsDay(_ date: Date?, after previous: Date?, calendar: Calendar = .current) -> Bool {
        guard let date else { return false }
        guard let previous else { return true }
        return !calendar.isDate(date, inSameDayAs: previous)
    }
}
