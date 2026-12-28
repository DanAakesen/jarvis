import JarvisCore
import SwiftUI

/// One project as a card: its name, how its open work splits and each kind counted on its own. Decisions are the only
/// red figure and tests the only blue one; a figure that is not known yet reads as a dash.
struct FactoryProjectCard: View {
    let project: FactoryProject
    let feed: FactoryProjectFeed?
    let language: JarvisAppLanguage
    let onOpen: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private static let tones: [FactoryOverviewTone] = [.needsDan, .test, .working, .queued]

    var body: some View {
        let report = feed?.report
        let state = feed?.state ?? .loading
        let checked = feed?.checkedAt.map { JarvisFactoryTime.checked($0, language: language) }
        JarvisRowButton(identifier: "factory.project.\(project.id)", action: onOpen) {
            JarvisPanel {
                HStack(spacing: theme.spacing.small) {
                    Text(project.name)
                        .jarvisType(.section)
                        .foregroundStyle(design.palette.ink)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: theme.spacing.small)
                    Image(systemName: JarvisFactoryGlyph.chevronRight)
                        .font(JarvisFont.font(size: 12, weight: .semibold))
                        .foregroundStyle(design.palette.inkFaint)
                        .accessibilityHidden(true)
                }
                if let report { JarvisSplitBar(parts: parts(report)) }
                figures(report)
                if state != .current, let status = FactoryOverviewCopy.status(state, checked: checked) {
                    Text(status)
                        .jarvisType(.micro)
                        .foregroundStyle(design.palette.inkFaint)
                }
            }
        }
        .accessibilityLabel(
            FactoryOverviewCopy.spokenProject(project.name, report: report, state: state, checked: checked))
    }

    private func parts(_ report: FactoryOverview) -> [(value: Double, color: Color)] {
        let parts = Self.tones.compactMap { tone -> (value: Double, color: Color)? in
            let count = report.count(of: tone)
            return count > 0 ? (Double(count), barColour(tone)) : nil
        }
        return parts.isEmpty ? [(1, design.palette.track)] : parts
    }

    private func barColour(_ tone: FactoryOverviewTone) -> Color {
        let factory = JarvisPalette.shared.factoryColors
        return switch tone {
        case .needsDan: factory.color(.decision)
        case .test: factory.color(.test)
        case .working: design.palette.inkMuted
        case .queued, .done: design.palette.lineStrong
        }
    }

    @ViewBuilder
    private func figures(_ report: FactoryOverview?) -> some View {
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                ForEach(Self.tones, id: \.self) { figure($0, report: report) }
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: theme.spacing.large) {
                    ForEach(Self.tones, id: \.self) { figure($0, report: report).fixedSize() }
                    Spacer(minLength: 0)
                }
                Grid(alignment: .leading, horizontalSpacing: theme.spacing.xLarge, verticalSpacing: theme.spacing.small) {
                    GridRow {
                        figure(.needsDan, report: report)
                        figure(.test, report: report)
                    }
                    GridRow {
                        figure(.working, report: report)
                        figure(.queued, report: report)
                    }
                }
            }
        }
    }

    private func figure(_ tone: FactoryOverviewTone, report: FactoryOverview?) -> some View {
        let count = report?.count(of: tone)
        let factory = JarvisPalette.shared.factoryColors
        let colour: Color = switch (tone, count ?? 0) {
        case (_, 0): design.palette.inkFaint
        case (.needsDan, _): factory.color(.decision)
        case (.test, _): factory.color(.test)
        default: design.palette.inkMuted
        }
        return VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            Text(count.map(String.init) ?? "–")
                .jarvisType(.numMD)
                .monospacedDigit()
                .foregroundStyle(colour)
            Text(FactoryOverviewCopy.group(tone))
                .jarvisType(.micro)
                .foregroundStyle(design.palette.inkMuted)
        }
    }
}

/// A named group with its one count; tapping shows or hides its rows.
struct FactoryGroupHeader: View {
    let title: String
    let count: Int
    let dot: JarvisStatusDot.Tone
    var countColour: Color?
    let isExpanded: Bool
    let identifier: String
    var isDisabled = false
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        JarvisPanel(isFlush: true) {
            JarvisRowButton(identifier: identifier, action: action) {
                HStack(spacing: theme.spacing.small) {
                    JarvisStatusDot(tone: dot)
                    Text(title)
                        .jarvisType(.subheading)
                        .foregroundStyle(design.palette.ink)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: theme.spacing.small)
                    Text(String(count))
                        .jarvisType(.numSM)
                        .monospacedDigit()
                        .foregroundStyle(countColour ?? design.palette.inkMuted)
                    Image(systemName: isExpanded ? JarvisFactoryGlyph.chevronDown : JarvisFactoryGlyph.chevronRight)
                        .font(JarvisFont.font(size: 11, weight: .semibold))
                        .foregroundStyle(design.palette.inkFaint)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, theme.spacing.xSmall)
            }
            .disabled(isDisabled)
            .accessibilityAddTraits(.isHeader)
            .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        }
    }
}

/// One project's work in named groups: what needs a decision, what waits for a test, then the rest, folded. Every
/// count and row comes from the delivery report.
struct FactoryOverviewView: View {
    let feed: FactoryProjectFeed?
    @Binding var expandedGroups: Set<FactoryOverviewTone>
    @Binding var expandedIssue: Int?
    let focus: FactoryWorkFocus?
    let searchText: String
    let copy: JarvisFactoryCopy
    let onOpenTask: (String) -> Void
    let onNewTask: () -> Void
    let onClearSearch: () -> Void
    let onRetry: () -> Void
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.openURL) private var openURL

    static func anchor(_ tone: FactoryOverviewTone) -> String { "group-\(tone.rawValue)" }
    static func anchor(issue: Int) -> String { "issue-\(issue)" }

    private var isSearching: Bool { !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        if let report = feed?.report {
            content(report)
        } else if let feed, !feed.isReading, feed.state == .unavailable || feed.state == .lastAvailable {
            JarvisFailureNotice(
                title: "Factory did not load",
                message: "Nothing was changed. Try again in a moment.",
                actionTitle: copy.text(.retry),
                action: onRetry
            )
            .accessibilityIdentifier("factory.failure")
        } else {
            JarvisLoadingPlaceholder(shape: .rows(3), label: copy.text(.loadingTasks))
                .accessibilityIdentifier("factory.loading")
        }
    }

    private func content(_ report: FactoryOverview) -> some View {
        let shown = FactoryOverviewCopy.groups.filter { report.count(of: $0) > 0 }
        let hidden = hiddenNeeds(report)
        return VStack(alignment: .leading, spacing: theme.spacing.medium) {
            if let focus, report.count(of: focus.tone) == 0, focus.tone == .needsDan || focus.tone == .test {
                FactoryQuietLine(text: copy.text(focus.tone == .test ? .focusNoTests : .focusNoDecisions))
            }
            if shown.isEmpty {
                JarvisEmptyState(
                    title: "Nothing is in flight.",
                    actionTitle: copy.text(.newTask),
                    actionImage: JarvisFactoryGlyph.plus,
                    action: onNewTask
                )
            }
            ForEach(shown, id: \.self) { tone in group(tone, report: report) }
            if isSearching && !shown.contains(where: { !rows($0, report: report).isEmpty }) {
                FactoryQuietLine(text: copy.text(.noSearchResults))
            }
            if hidden.decisions + hidden.tests > 0 {
                FactoryHiddenNeedsLine(decisions: hidden.decisions, tests: hidden.tests, onClear: onClearSearch)
            }
        }
        .accessibilityIdentifier("factory.overview")
    }

    private func rows(_ tone: FactoryOverviewTone, report: FactoryOverview) -> [FactoryOverviewItem] {
        let listed = focus.flatMap { $0.tone == tone ? report.items(focusedOn: $0) : nil } ?? report.items(in: tone)
        return listed.filter { $0.matches(searchText) }
    }

    private func hiddenNeeds(_ report: FactoryOverview) -> (decisions: Int, tests: Int) {
        guard isSearching else { return (0, 0) }
        return (
            report.items(in: .needsDan).filter { !$0.matches(searchText) }.count,
            report.items(in: .test).filter { !$0.matches(searchText) }.count
        )
    }

    @ViewBuilder
    private func group(_ tone: FactoryOverviewTone, report: FactoryOverview) -> some View {
        let listed = rows(tone, report: report)
        if !isSearching || !listed.isEmpty {
            let isExpanded = isSearching || expandedGroups.contains(tone)
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                FactoryGroupHeader(
                    title: FactoryOverviewCopy.group(tone),
                    count: isSearching ? listed.count : report.count(of: tone),
                    dot: dot(tone), countColour: countColour(tone), isExpanded: isExpanded,
                    identifier: "factory.group.\(tone.rawValue)", isDisabled: isSearching
                ) {
                    if expandedGroups.contains(tone) { expandedGroups.remove(tone) } else { expandedGroups.insert(tone) }
                }
                if isExpanded {
                    if !listed.isEmpty { panel(listed) }
                    if !isSearching { notes(tone, report: report) }
                }
            }
            .id(Self.anchor(tone))
            .jarvisMotion(.fast, value: expandedGroups)
        }
    }

    private func panel(_ items: [FactoryOverviewItem]) -> some View {
        JarvisPanel(isFlush: true) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 { JarvisDivider() }
                FactoryDeliveryRow(
                    item: item,
                    isOpen: expandedIssue == item.id,
                    copy: copy,
                    onToggle: { expandedIssue = expandedIssue == item.id ? nil : item.id },
                    onOpenTask: onOpenTask
                )
                .id(Self.anchor(issue: item.id))
            }
        }
        .jarvisMotion(.fast, value: expandedIssue)
    }

    /// Work a long list left out is said, not read as none; tests can also be searched on GitHub.
    @ViewBuilder
    private func notes(_ tone: FactoryOverviewTone, report: FactoryOverview) -> some View {
        let unlisted = report.unlisted(of: tone)
        if unlisted > 0 {
            FactoryQuietLine(text: counted(.focusUnlisted, unlisted))
            if tone == .test, let url = testsOnGitHub(report) {
                FactoryQuietLine(text: copy.text(.focusBroaderSearch))
                JarvisLabelledButton(
                    title: copy.text(.focusSearchGitHub), identifier: "factory.delivery.github", isCompact: true
                ) { openURL(url) }
                .padding(.horizontal, theme.spacing.xSmall)
            }
        }
        if let focus, focus.tone == tone, focus.elsewhere > 0 {
            FactoryQuietLine(text: counted(.focusElsewhere, focus.elsewhere))
        }
    }

    private func counted(_ key: JarvisFactoryLocalizationKey, _ count: Int) -> String {
        String(format: copy.text(key), locale: copy.language.locale, count)
    }

    private func testsOnGitHub(_ report: FactoryOverview) -> URL? {
        let query = "is%3Aissue+is%3Aopen+label%3A\(FactoryAwaitingTest.label)"
        return URL(string: "https://github.com/\(report.project.repo)/issues?q=\(query)")
    }

    private func dot(_ tone: FactoryOverviewTone) -> JarvisStatusDot.Tone {
        switch tone {
        case .needsDan: .factory(.decision)
        case .test: .factory(.test)
        case .working: .neutral
        case .queued, .done: .off
        }
    }

    private func countColour(_ tone: FactoryOverviewTone) -> Color? {
        switch tone {
        case .needsDan: JarvisPalette.shared.factoryColors.color(.decision)
        case .test: JarvisPalette.shared.factoryColors.color(.test)
        default: nil
        }
    }
}
