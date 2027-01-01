import JarvisCore
import SwiftUI

/// The call keeps the page title with a passive state beside Search. Chat shows its state under the Synapse orb.
struct JarvisChatHeader: View {
    let title: String
    var language: JarvisAppLanguage = .en
    let state: String
    let active: Bool
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        JarvisPageHeader(title: title, language: language, info: AnyView(status)) { EmptyView() }
    }

    private var status: some View {
        HStack(spacing: theme.spacing.compact) {
            if active {
                Circle().fill(design.palette.accent)
                    .frame(width: theme.spacing.small, height: theme.spacing.small)
                    .accessibilityHidden(true)
            }
            Text(state).font(JarvisFont.font(.caption)).foregroundStyle(design.palette.inkMuted)
                .lineLimit(2)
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

/// Day labels and message times for the thread, in the user's time zone. The formatters are built once: every row
/// that scrolls into view asks for its day and time (#2858).
@MainActor
enum JarvisChatTime {
    private static let plain = ISO8601DateFormatter()
    private static let fractional: ISO8601DateFormatter = {
        let parser = ISO8601DateFormatter()
        parser.formatOptions.insert(.withFractionalSeconds)
        return parser
    }()
    private static let clock: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = JarvisAppLanguage.en.locale
        formatter.dateFormat = "HH:mm"
        return formatter
    }()
    private static let day: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = JarvisAppLanguage.en.locale
        formatter.setLocalizedDateFormatFromTemplate("EEEdMMM")
        return formatter
    }()

    static func date(_ value: String) -> Date? {
        plain.date(from: value) ?? fractional.date(from: value)
    }

    static func time(_ date: Date, calendar: Calendar = .current) -> String {
        clock.timeZone = calendar.timeZone
        return clock.string(from: date)
    }

    /// "Today", "Yesterday", or the weekday and date.
    static func dayLabel(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
            return "Yesterday"
        }
        day.timeZone = calendar.timeZone
        return day.string(from: date)
    }

    /// Whether `date` starts a new day compared with `previous` (the first message always does).
    static func startsDay(_ date: Date?, after previous: Date?, calendar: Calendar = .current) -> Bool {
        guard let date else { return false }
        guard let previous else { return true }
        return !calendar.isDate(date, inSameDayAs: previous)
    }
}
