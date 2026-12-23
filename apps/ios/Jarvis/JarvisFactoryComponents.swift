import JarvisCore
import SwiftUI

/// Sizes the Factory screens share. Spacing, radius and colour come from the design tokens.
enum JarvisFactoryLayout {
    static let hairline: CGFloat = 1
    static let outline: CGFloat = 1.5
    static let stageDot: CGFloat = 10
    static let stageHit: CGFloat = 44
    static let rowVertical: CGFloat = 10
    static let noteWidth: CGFloat = 132
    static let factLabel: CGFloat = 12
    static let timeColumn: CGFloat = 44
    static let closeTouch: CGFloat = 44
    static let formLabel: CGFloat = 64
    static let fieldMinHeight: CGFloat = 40
    static let sendSize: CGFloat = 32
    static let bottomClearance: CGFloat = 24
}

/// Symbol names the Factory screens draw directly.
enum JarvisFactoryGlyph {
    static let close = "xmark"
    static let send = "arrow.up"
    static let more = "ellipsis"
    static let folder = "folder"
    static let check = "checkmark"
    static let chevronDown = "chevron.down"
    static let chevronRight = "chevron.right"
    static let github = "arrow.up.right"
    static let plus = "plus"
    static let search = "magnifyingglass"
    static let filter = "line.3.horizontal.decrease"
}

enum JarvisFactoryTime {
    static func date(_ value: String) -> Date? {
        let plain = ISO8601DateFormatter()
        if let date = plain.date(from: value) { return date }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions.insert(.withFractionalSeconds)
        return fractional.date(from: value)
    }

    static func clock(_ value: String, language: JarvisAppLanguage) -> String {
        guard let date = date(value) else { return value }
        return date.formatted(.dateTime.hour().minute().locale(language.locale))
    }

    static func clock(_ date: Date, language: JarvisAppLanguage) -> String {
        date.formatted(.dateTime.hour().minute().locale(language.locale))
    }

    /// The time of day, with the date when it was not today.
    static func checked(_ date: Date, language: JarvisAppLanguage) -> String {
        if Calendar.current.isDateInToday(date) { return clock(date, language: language) }
        return date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(language.locale))
    }

    static func stamp(_ value: String, language: JarvisAppLanguage) -> String {
        guard let date = date(value) else { return value }
        return date.formatted(.dateTime.month(.abbreviated).day().hour().minute().locale(language.locale))
    }

    /// "12 min", "2 h 5 min" or "3 d": how long a task has been running.
    static func elapsed(since value: String?, now: Date = Date()) -> String? {
        guard let value, let start = date(value) else { return nil }
        let minutes = max(0, Int(now.timeIntervalSince(start) / 60))
        if minutes < 1 { return "<1 min" }
        if minutes < 60 { return "\(minutes) min" }
        if minutes < 60 * 24 { return "\(minutes / 60) h \(minutes % 60) min" }
        return "\(minutes / (60 * 24)) d"
    }
}

extension JarvisFactoryCopy {
    func note(_ note: FactoryRowNote) -> String {
        switch note {
        case .checksFailed: "Checks failed"
        case .checksPassed: "Checks passed"
        case .checksPending: "Checks running"
        case .sessionCrashed: "Session crashed"
        case .sessionExpired: "Session expired"
        case .noPullRequest: "No PR yet"
        case .pullRequestOpen: "PR open"
        case .needsYou: "Needs you"
        case .awaitingTest: FactoryAwaitingTest.note
        case .activity(let text): text
        }
    }

    func safeGitHubURL(_ value: String?) -> URL? {
        guard let value, let url = URL(string: value), url.scheme == "https", url.host == "github.com" else {
            return nil
        }
        return url
    }
}

/// A small non-interactive tag: the agent, a label. The shared tag pill.
struct FactoryTag: View {
    let text: String
    var isAccent = false

    var body: some View {
        JarvisInlineTag(title: text, isAccent: isAccent)
    }
}

/// What a row says about a task: the issue and title, the agent, the pull request, and what is happening now.
struct FactoryRowLabel: View {
    let row: FactoryFloorRow
    let copy: JarvisFactoryCopy
    var showsNote = true
    var showsLabels = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var card: FactoryBoardCard { row.card }

    private var noteColor: Color {
        let palette = design.palette
        let factory = JarvisPalette.shared.factoryColors
        switch row.note {
        case .checksFailed, .sessionCrashed, .sessionExpired: return palette.critical
        case .checksPassed: return palette.positive
        case .awaitingTest: return factory.color(.test)
        case .needsYou: return factory.color(.decision)
        case .activity: return factory.color(row.needsDecision ? .decision : .working)
        default: return palette.inkMuted
        }
    }

    var body: some View {
        let palette = design.palette
        HStack(alignment: .top, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.compact) {
                    Text("#\(card.issue.number)")
                        .font(JarvisFont.font(size: 12, weight: .medium, mono: true))
                        .foregroundStyle(palette.inkFaint)
                    Text(card.issue.title)
                        .font(JarvisFont.font(size: 14, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                tagLine
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // On a card awaiting a test the blue tag says so; the note is left for what is new, such as failed checks.
            if showsNote, row.note != .awaitingTest {
                Text(copy.note(row.note))
                    .font(JarvisFont.font(size: 12, weight: .medium))
                    .foregroundStyle(noteColor)
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)
                    .frame(maxWidth: JarvisFactoryLayout.noteWidth, alignment: .trailing)
            }
        }
        .contentShape(Rectangle())
    }

    private var tagLine: some View {
        let palette = design.palette
        return HStack(spacing: theme.spacing.compact) {
            if row.isAwaitingTest {
                JarvisStatusTag(tone: .factory(.test), title: FactoryOverviewCopy.tone(.test))
            }
            if let agent = FactoryFloor.agentOf(card) { FactoryTag(text: copy.agent(agent)) }
            if let pr = card.pr {
                Text("PR #\(pr.number)")
                    .font(JarvisFont.font(size: 12, mono: true))
                    .foregroundStyle(palette.inkMuted)
            }
            ForEach(card.issue.blockedBy, id: \.self) { blocker in
                Text(String(format: copy.text(.blockedBy), blocker))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.caution)
            }
            if showsLabels {
                // The tag above replaces the test label, and the legacy decision label would read as a decision.
                let labels = row.isAwaitingTest
                    ? card.issue.labels.filter { !["needs-decision", FactoryAwaitingTest.label].contains($0.lowercased()) }
                    : card.issue.labels
                ForEach(labels.prefix(3), id: \.self) { label in FactoryTag(text: label) }
            }
        }
        .lineLimit(1)
    }
}

/// The in-place card: the row on top with a close button, the open task below, in a full accent outline.
struct FactoryExpandedCard<Content: View>: View {
    let header: AnyView
    let closeTitle: String
    let identifier: String
    var closeDisabled = false
    let onClose: () -> Void
    @ViewBuilder let content: () -> Content
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: theme.spacing.small) {
                header.frame(maxWidth: .infinity, alignment: .leading)
                Button(action: onClose) {
                    Image(systemName: JarvisFactoryGlyph.close)
                        .font(JarvisFont.font(size: 12, weight: .semibold))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: JarvisFactoryLayout.closeTouch, height: JarvisFactoryLayout.closeTouch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(closeDisabled)
                .accessibilityLabel(closeTitle)
                .accessibilityIdentifier("\(identifier).close")
            }
            .padding(.leading, theme.spacing.medium)
            .padding(.top, theme.spacing.small)
            content()
        }
        .background(JarvisSurfaceStyle(color: palette.surface), in: shape)
        .overlay { shape.strokeBorder(palette.accent, lineWidth: JarvisFactoryLayout.outline) }
        .clipShape(shape)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }
}

/// The title row of a Factory sheet: the title, an optional note and Close.
struct FactorySheetHeader: View {
    let title: String
    var note: String?
    let closeTitle: String
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .top, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(title)
                    .jarvisType(.title)
                    .foregroundStyle(design.palette.ink)
                    .lineLimit(2)
                    .accessibilityAddTraits(.isHeader)
                if let note {
                    Text(note).font(JarvisFont.font(size: 12)).foregroundStyle(design.palette.inkFaint)
                }
            }
            Spacer(minLength: 0)
            JarvisSheetCloseButton(title: closeTitle, action: onClose)
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
    }
}

/// The four figures on the Floor in one panel, split by hairlines.
struct FactoryKpiCell: Identifiable {
    /// Red is a decision, blue is a test; the words always say which.
    enum Tone { case plain, quiet, alert, test }

    struct Line: Identifiable {
        let text: String
        let tone: Tone
        var id: String { text }

        init(_ text: String, tone: Tone = .quiet) {
            self.text = text
            self.tone = tone
        }
    }

    let id: String
    let label: String
    let value: String
    let lines: [Line]
    var valueTone: Tone = .plain
}

struct FactoryKpiStrip: View {
    let cells: [FactoryKpiCell]
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private func color(_ tone: FactoryKpiCell.Tone) -> Color {
        let palette = design.palette
        let factory = JarvisPalette.shared.factoryColors
        return switch tone {
        case .plain: palette.ink
        case .quiet: palette.inkFaint
        case .alert: factory.color(.decision)
        case .test: factory.color(.test)
        }
    }

    var body: some View {
        let palette = design.palette
        JarvisPanel(isFlush: true) {
            HStack(alignment: .top, spacing: 0) {
                ForEach(Array(cells.enumerated()), id: \.element.id) { index, cell in
                    VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                        Text(cell.label)
                            .jarvisType(.micro)
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(2)
                            .minimumScaleFactor(0.8)
                        Text(cell.value)
                            .jarvisType(.numMD)
                            .foregroundStyle(color(cell.valueTone))
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                        ForEach(cell.lines) { line in
                            Text(line.text)
                                .jarvisType(.micro)
                                .foregroundStyle(color(line.tone))
                                .lineLimit(2)
                                .minimumScaleFactor(0.8)
                        }
                    }
                    .padding(.horizontal, theme.spacing.small)
                    .padding(.vertical, theme.spacing.medium)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .trailing) {
                        if index < cells.count - 1 {
                            Rectangle().fill(palette.line).frame(width: JarvisFactoryLayout.hairline)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .accessibilityIdentifier("factory.kpis")
    }
}

/// Queued, Coding, PR open, Checks, Review, Queue, Merged: only the steps this repository uses.
struct FactoryStageLine: View {
    let stages: [FactoryFlowStage]
    let selectedID: String?
    let onSelect: (String) -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(Array(stages.enumerated()), id: \.element.id) { index, stage in
                Button { onSelect(stage.id) } label: {
                    VStack(spacing: theme.spacing.xSmall) {
                        HStack(spacing: 0) {
                            rail(isOn: stage.state != "pending" && index > 0).opacity(index == 0 ? 0 : 1)
                            dot(stage)
                            rail(isOn: index + 1 < stages.count && stages[index + 1].state != "pending")
                                .opacity(index + 1 < stages.count ? 1 : 0)
                        }
                        Text(label(stage))
                            .font(JarvisFont.font(size: 11, weight: stage.state == "current" ? .semibold : .regular))
                            .foregroundStyle(stage.state == "pending" ? design.palette.inkFaint : design.palette.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity, minHeight: JarvisFactoryLayout.stageHit, alignment: .top)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(stage.label), \(stage.state)")
                .accessibilityAddTraits(selectedID == stage.id ? .isSelected : [])
                .accessibilityIdentifier("factory.stage.\(stage.id)")
            }
        }
        .padding(.horizontal, theme.spacing.small)
    }

    private func label(_ stage: FactoryFlowStage) -> String {
        switch stage.id {
        case "working": "Coding"
        case "pull_request": "PR open"
        case "merge_queue": "Queue"
        default: stage.label
        }
    }

    private func rail(isOn: Bool) -> some View {
        Rectangle()
            .fill(isOn ? JarvisPalette.shared.factoryColors.color(.done) : design.palette.track)
            .frame(height: JarvisFactoryLayout.hairline * 2)
            .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func dot(_ stage: FactoryFlowStage) -> some View {
        let palette = design.palette
        let factory = JarvisPalette.shared.factoryColors
        switch stage.state {
        case "complete":
            Circle().fill(factory.color(.done))
                .frame(width: JarvisFactoryLayout.stageDot, height: JarvisFactoryLayout.stageDot)
        case "current":
            Circle().fill(factory.color(.working).opacity(0.14))
                .overlay { Circle().strokeBorder(factory.color(.working), lineWidth: JarvisFactoryLayout.outline) }
                .frame(width: JarvisFactoryLayout.stageDot, height: JarvisFactoryLayout.stageDot)
        case "blocked":
            Circle().fill(palette.critical).frame(width: JarvisFactoryLayout.stageDot, height: JarvisFactoryLayout.stageDot)
        default:
            Circle().fill(palette.track).frame(width: JarvisFactoryLayout.stageDot, height: JarvisFactoryLayout.stageDot)
        }
    }
}

/// Small labelled facts side by side (Agent, Running, Tokens, Cost).
struct FactoryFacts: View {
    let items: [(label: String, value: String)]
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        HStack(alignment: .top, spacing: theme.spacing.small) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(item.label).jarvisType(.micro).foregroundStyle(palette.inkMuted)
                    Text(item.value)
                        .font(JarvisFont.font(size: 13, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// A section heading inside an opened card.
struct FactorySectionTitle: View {
    let title: String
    var count: Int?
    var trailing: String?
    var trailingAction: (() -> Void)?
    var trailingIdentifier = ""
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        HStack(spacing: theme.spacing.small) {
            JarvisSectionTitle(title: title)
            if let count { JarvisCount(count) }
            Spacer(minLength: 0)
            if let trailing, let trailingAction {
                Button(action: trailingAction) {
                    Text(trailing)
                        .font(JarvisFont.font(size: 12, weight: .semibold))
                        .foregroundStyle(palette.accentInk)
                        .frame(minHeight: JarvisFactoryLayout.stageHit)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier(trailingIdentifier)
            } else if let trailing {
                Text(trailing).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
        }
    }
}
