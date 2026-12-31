import JarvisCore
import SwiftUI

/// Sizes the Factory screens share. Spacing, radius and colour come from the design tokens.
enum JarvisFactoryLayout {
    static let hairline: CGFloat = 1
    static let outline: CGFloat = 1.5
    static let stageDot: CGFloat = 10
    static let stageHalo: CGFloat = 18
    /// Device name and the icon tiles' glyphs on the project card.
    static let cardFigure: CGFloat = 42
    static let cardTotalWidth: CGFloat = 84
    /// A row swiped past this, or flung, records the verdict.
    static let swipeCommit: CGFloat = 92
    static let stageHit: CGFloat = 44
    static let rowVertical: CGFloat = 10
    static let noteWidth: CGFloat = 132
    static let factLabel: CGFloat = 12
    static let timeColumn: CGFloat = 44
    static let closeTouch: CGFloat = 44
    static let formLabel: CGFloat = 64
    static let fieldMinHeight: CGFloat = 40
    /// The Releases timeline's rail: the time, then the line with a mark for each release.
    static let timeRail: CGFloat = 54
    static let railLine: CGFloat = 43
    static let nodeTop: CGFloat = 12
    static let node: CGFloat = 9
    static let ringNode: CGFloat = 11
    static let nodeCorner: CGFloat = 2
    static let nodeGap: CGFloat = 3
    static let ring: CGFloat = 2
    static let dash: CGFloat = 3
    static let dashGap: CGFloat = 4
    /// A figure nothing came into or left.
    static let unchangedOpacity: Double = 0.7
}

/// Symbol names the Factory screens draw directly.
enum JarvisFactoryGlyph {
    static let close = "xmark"
    static let send = "arrow.up"
    static let back = "chevron.left"
    static let more = "ellipsis"
    static let folder = "folder"
    static let chevronDown = "chevron.down"
    static let chevronRight = "chevron.right"
    static let github = "arrow.up.right"
    static let plus = "plus"
    static let search = "magnifyingglass"
    static let check = "checkmark"
    static let fail = "xmark"
    static let offline = "wifi.slash"

    static func device(_ device: FactoryDevice) -> String {
        switch device {
        case .iphone: "iphone"
        case .windows: "desktopcomputer"
        case .backend: "server.rack"
        case .watch: "applewatch"
        case .other: "circle.hexagongrid"
        }
    }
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

/// What a row says about a task: its title and what is happening now. The opened card also names its issue, pull
/// request, agent and labels.
struct FactoryRowLabel: View {
    let row: FactoryFloorRow
    let copy: JarvisFactoryCopy
    var showsNote = true
    /// Off in a section that already says the kind.
    var showsKind = true
    var showsReference = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var card: FactoryBoardCard { row.card }

    private var noteColor: Color {
        let palette = design.palette
        let factory = JarvisPalette.shared.factoryColors
        switch row.note {
        case .checksFailed, .sessionCrashed, .sessionExpired: return palette.critical
        case .checksPassed: return palette.positive
        case .needsYou: return factory.color(.decision)
        case .activity: return factory.color(row.needsDecision ? .decision : .working)
        default: return palette.inkMuted
        }
    }

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text(JarvisHomeDelivery.headline(card.issue.title))
                .font(JarvisFont.font(size: 14, weight: .medium))
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.leading)
                .lineLimit(showsReference ? nil : 3)
                .fixedSize(horizontal: false, vertical: true)
            if showsKind && row.isAwaitingTest {
                JarvisStatusTag(tone: .factory(.test), title: FactoryOverviewCopy.tone(.test))
            }
            // The blue tag or section already says a test; the note is left for what is new, such as failed checks.
            if showsNote, row.note != .awaitingTest {
                Text(copy.note(row.note))
                    .font(JarvisFont.font(size: 12, weight: .medium))
                    .foregroundStyle(noteColor)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
            }
            ForEach(card.issue.blockedBy, id: \.self) { blocker in
                Text(String(format: copy.text(.blockedBy), blocker))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.caution)
            }
            if showsReference {
                Text(verbatim: reference)
                    .font(JarvisFont.font(size: 12, mono: true))
                    .foregroundStyle(palette.inkMuted)
                    .multilineTextAlignment(.leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// The issue, pull request, agent and labels, shown on the opened card only.
    private var reference: String {
        var parts = ["#\(card.issue.number)"]
        if let pr = card.pr { parts.append("PR #\(pr.number)") }
        if let agent = FactoryFloor.agentOf(card) { parts.append(copy.agent(agent)) }
        // The kind already replaces the test label, and the legacy decision label would read as a decision.
        let hidden = row.isAwaitingTest ? ["needs-decision", FactoryAwaitingTest.label] : []
        parts += card.issue.labels.filter { !hidden.contains($0.lowercased()) }.prefix(3)
        return parts.joined(separator: " · ")
    }
}

/// The in-place card: the row on top with a close button, the open task below, in a full accent outline.
struct FactoryExpandedCard<Content: View>: View {
    let header: AnyView
    let closeTitle: String
    let identifier: String
    var closeDisabled = false
    /// The accent unless a confirmation colours the card.
    var outline: Color?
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
        .overlay { shape.strokeBorder(outline ?? palette.accent, lineWidth: JarvisFactoryLayout.outline) }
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

/// Queued, Coding, PR open, Checks, Review, Queue, Merged: only the steps this repository uses.
struct FactoryStageLine: View {
    let stages: [FactoryFlowStage]
    var selectedID: String?
    /// Nil draws the line to read, not to press.
    var onSelect: ((String) -> Void)?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(Array(stages.enumerated()), id: \.element.id) { index, stage in
                if let onSelect {
                    Button { onSelect(stage.id) } label: { column(index, stage) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(stage.label), \(stage.state)")
                        .accessibilityAddTraits(selectedID == stage.id ? .isSelected : [])
                        .accessibilityIdentifier("factory.stage.\(stage.id)")
                } else {
                    column(index, stage)
                }
            }
        }
        .padding(.horizontal, theme.spacing.small)
        .accessibilityElement(children: onSelect == nil ? .ignore : .contain)
        .accessibilityLabel(onSelect == nil ? "Now at \(currentLabel)" : "")
    }

    private var currentLabel: String {
        stages.first { $0.state == "current" || $0.state == "test" || $0.state == "blocked" }.map(label) ?? "–"
    }

    private func column(_ index: Int, _ stage: FactoryFlowStage) -> some View {
        let isNow = stage.state == "current" || stage.state == "test"
        return VStack(spacing: theme.spacing.xSmall) {
            HStack(spacing: 0) {
                rail(isOn: stage.state != "pending" && index > 0).opacity(index == 0 ? 0 : 1)
                dot(stage)
                rail(isOn: index + 1 < stages.count && stages[index + 1].state != "pending")
                    .opacity(index + 1 < stages.count ? 1 : 0)
            }
            Text(label(stage))
                .font(JarvisFont.font(size: 11, weight: isNow ? .semibold : .regular))
                .foregroundStyle(stage.state == "pending" ? design.palette.inkFaint
                    : stage.state == "test" ? JarvisPalette.shared.factoryColors.color(.test) : design.palette.ink)
                .lineLimit(2)
                .minimumScaleFactor(0.8)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, minHeight: onSelect == nil ? nil : JarvisFactoryLayout.stageHit, alignment: .top)
        .contentShape(Rectangle())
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
        case "test":
            Circle().fill(factory.color(.test))
                .frame(width: JarvisFactoryLayout.stageDot, height: JarvisFactoryLayout.stageDot)
                .background {
                    Circle().fill(factory.color(.test).opacity(0.22))
                        .frame(width: JarvisFactoryLayout.stageHalo, height: JarvisFactoryLayout.stageHalo)
                }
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
