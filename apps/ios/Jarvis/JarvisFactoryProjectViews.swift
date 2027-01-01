import JarvisCore
import SwiftUI

/// One project as a card (ScreenPhoneFactory `.pc`): tests per device with the newest two, then its queue by stage.
/// Each part opens the project at what it shows. Decisions are the only red figure.
struct FactoryProjectCard: View {
    let project: FactoryProject
    /// The report with Dan's pending verdicts taken out.
    let report: FactoryOverview?
    let state: FactoryReadState
    let checkedAt: Date?
    let language: JarvisAppLanguage
    let onOpen: () -> Void
    let onOpenTests: (FactoryDevice?, Int?) -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    private var checked: String? { checkedAt.map { JarvisFactoryTime.checked($0, language: language) } }
    private var testColour: Color { JarvisPalette.shared.factoryColors.color(.test) }

    var body: some View {
        JarvisPanel(isFlush: true) {
            header
            if let report {
                if report.count(of: .test) > 0 {
                    JarvisDivider()
                    hero(report)
                    let newest = Array(report.newestTests.prefix(2))
                    if !newest.isEmpty {
                        JarvisDivider()
                        ForEach(newest) { testRow($0) }
                    }
                }
                JarvisDivider()
                JarvisRowButton(identifier: "factory.project.\(project.id).flow", action: onOpen) {
                    FactoryFlow(report: report)
                }
            } else if state == .loading || state == .updating {
                JarvisLoadingPlaceholder(shape: .rows(2), label: "Loading \(project.name)", isInset: true)
            }
        }
    }

    private var header: some View {
        TimelineView(.everyMinute) { timeline in
            JarvisRowButton(identifier: "factory.project.\(project.id)", action: onOpen) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: theme.spacing.small) {
                        name
                        tags
                        Spacer(minLength: theme.spacing.small)
                        age(now: timeline.date)
                        chevron
                    }
                    VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                        HStack(spacing: theme.spacing.small) {
                            name
                            Spacer(minLength: theme.spacing.small)
                            chevron
                        }
                        tags
                        age(now: timeline.date)
                    }
                }
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, theme.spacing.xxSmall)
            }
            .accessibilityLabel(
                FactoryOverviewCopy.spokenProject(project.name, report: report, state: state, checked: checked))
        }
    }

    private var name: some View {
        Text(project.name)
            .jarvisType(.section)
            .foregroundStyle(design.palette.ink)
            .multilineTextAlignment(.leading)
    }

    private var chevron: some View {
        Image(systemName: JarvisFactoryGlyph.chevronRight)
            .font(JarvisFont.font(size: 12, weight: .semibold))
            .foregroundStyle(design.palette.inkFaint)
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var tags: some View {
        if let report {
            let decisions = report.count(of: .needsDan)
            if decisions > 0 {
                JarvisStatusTag(tone: .factory(.decision), title: "\(decisions) need\(decisions == 1 ? "s" : "") you")
            }
            if let failing = report.failingItemsLabel { JarvisStatusTag(tone: .bad, title: failing) }
        }
    }

    @ViewBuilder
    private func age(now: Date) -> some View {
        if let words = ageWords(now: now) {
            Text(words)
                .jarvisType(.micro)
                .foregroundStyle(design.palette.inkFaint)
        }
    }

    private func ageWords(now: Date) -> String? {
        guard state == .current else { return FactoryOverviewCopy.status(state, checked: checked) }
        guard let checkedAt else { return nil }
        let age = FactoryAge.short(since: checkedAt, now: now)
        return age == "now" ? age : "\(age) ago"
    }

    private func hero(_ report: FactoryOverview) -> some View {
        let tests = report.count(of: .test)
        let counts = report.deviceCounts
        let devices = FactoryDevice.allCases.filter { (counts?[$0] ?? 0) > 0 }
        let largest = max(counts?.values.max() ?? 1, 1)
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.small))
            : AnyLayout(HStackLayout(alignment: .center, spacing: theme.spacing.medium))
        return layout {
            Button { onOpenTests(nil, nil) } label: {
                VStack(alignment: .leading, spacing: 0) {
                    Text(String(tests))
                        .font(JarvisFont.font(size: JarvisFactoryLayout.cardFigure, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(testColour)
                    Text("to test")
                        .jarvisType(.micro)
                        .foregroundStyle(design.palette.inkMuted)
                }
                .frame(minWidth: JarvisFactoryLayout.cardTotalWidth, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(tests) to test in \(project.name)")
            .accessibilityIdentifier("factory.project.\(project.id).tests")
            if !devices.isEmpty {
                VStack(spacing: 0) {
                    ForEach(devices) { device in
                        let count = counts?[device] ?? 0
                        JarvisBreakdownRow(
                            systemImage: JarvisFactoryGlyph.device(device), title: device.label, count: count,
                            share: Double(count) / Double(largest), color: testColour,
                            identifier: "factory.project.\(project.id).device.\(device.rawValue)",
                            accessibilityTitle: "\(count) \(device.label) to test"
                        ) { onOpenTests(device, nil) }
                    }
                }
            }
        }
        .padding(.horizontal, theme.spacing.medium)
        .padding(.vertical, theme.spacing.small)
    }

    private func testRow(_ item: FactoryOverviewItem) -> some View {
        TimelineView(.everyMinute) { timeline in
            JarvisRowButton(identifier: "factory.project.\(project.id).test.\(item.issue.number)") {
                onOpenTests(nil, item.issue.number)
            } content: {
                HStack(spacing: theme.spacing.small) {
                    Image(systemName: JarvisFactoryGlyph.device(item.device))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(testColour)
                        .accessibilityLabel(item.deviceLabel)
                    Text(JarvisHomeDelivery.headline(item.issue.title))
                        .font(JarvisFont.font(size: 13, weight: .medium))
                        .foregroundStyle(design.palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: theme.spacing.small)
                    if let age = FactoryAge.short(item.updatedAt, now: timeline.date) {
                        Text(age)
                            .jarvisType(.micro)
                            .foregroundStyle(design.palette.inkFaint)
                    }
                }
                .padding(.horizontal, theme.spacing.medium)
            }
        }
    }
}

/// Queued, the work in progress by stage, and done in the report's window. Red is failing checks.
struct FactoryFlow: View {
    let report: FactoryOverview

    var body: some View {
        let counts = report.stageCounts
        let failing = report.failingStageCounts
        let stages = FactoryStage.allCases
            .filter { $0 != .other || (counts?[.other] ?? 0) > 0 }
            .map { stage in
                JarvisQueueFlow.Stage(
                    id: stage.rawValue, title: stage.label, count: counts.map { $0[stage] ?? 0 },
                    failing: failing?[stage] ?? 0)
            }
        JarvisQueueFlow(
            queued: report.count(of: .queued), stages: stages, done: report.count(of: .done),
            doneTitle: "Done \(report.doneWindowHours) h", accessibilityText: spoken(stages))
    }

    private func spoken(_ stages: [JarvisQueueFlow.Stage]) -> String {
        var parts = ["\(report.count(of: .queued)) queued"]
        if stages.allSatisfy({ $0.count == nil }) {
            parts.append("\(report.count(of: .working)) working")
        } else {
            parts += stages.map { stage in
                let words = "\(stage.count ?? 0) \(stage.title.lowercased())"
                return stage.failing > 0 ? "\(words), \(stage.failing) with failing checks" : words
            }
        }
        parts.append("\(report.count(of: .done)) done in \(report.doneWindowHours) hours")
        return parts.joined(separator: ", ")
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

/// What a row or the opened item can do with a test (#2946).
struct FactoryVerdictActions {
    let isOnline: Bool
    let entry: (Int) -> FactoryVerdictEntry?
    /// Words he sent for an item that nothing has shown to have arrived.
    let kept: (Int) -> [FactoryFailureDraft]
    /// A lost answer being asked about again.
    let isChecking: (String) -> Bool
    /// The item whose approval is shown before it leaves the list.
    let settling: Int?
    let approve: (FactoryOverviewItem) -> Void
    let fail: (FactoryOverviewItem) -> Void
}

/// One project's work: the queue by stage, then decisions, tests by device and the rest, folded. Every count and row
/// comes from the delivery report.
struct FactoryOverviewView: View {
    let feed: FactoryProjectFeed?
    /// The report with Dan's pending verdicts taken out.
    let report: FactoryOverview?
    @Binding var expandedGroups: Set<FactoryOverviewTone>
    @Binding var context: FactoryViewContext
    @Binding var expandedIssue: Int?
    @Binding var testDevice: FactoryDevice?
    let focus: FactoryWorkFocus?
    let searchText: String
    let copy: JarvisFactoryCopy
    let verdicts: FactoryVerdictActions
    let onOpenTask: (String) -> Void
    let onNewTask: () -> Void
    let onClearSearch: () -> Void
    let onRetry: () -> Void
    let beyond: FactoryBeyondData
    /// An item opened from a release that no part here can show.
    var revealNote: FactoryRevealNote?
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.openURL) private var openURL

    static func anchor(_ tone: FactoryOverviewTone) -> String { "group-\(tone.rawValue)" }
    static func anchor(issue: Int) -> String { "issue-\(issue)" }
    static let noteAnchor = "factory.reveal.note"

    private var isSearching: Bool { !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        if let report {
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
        let shown = FactoryOverviewCopy.shownGroups(report)
        let isQuiet = report.openCount == 0 && report.count(of: .done) == 0
        let hidden = hiddenNeeds(report)
        // The item opened from a release leads the part that holds it.
        let extra = beyond.board.map { board in
            let parts = board.beyond(beyond.report ?? report, search: searchText)
            func leading(_ rows: [FactoryFloorRow]) -> [FactoryFloorRow] {
                rows.filter { $0.id == context.revealedIssue } + rows.filter { $0.id != context.revealedIssue }
            }
            return (open: leading(parts.open), done: leading(parts.done))
        }
        let searchesBeyond = isSearching && (context.showsEarlier || report.truncated)
        let unlisted = [FactoryOverviewTone.needsDan, .test, .working, .queued]
            .reduce(0) { $0 + report.unlisted(of: $1) }
        // Only rows on screen are wanted: an opened Done, the unlisted ones or a search.
        let wantsBeyond = searchesBeyond || (!isSearching
            && ((context.showsEarlier && isOpen(.done)) || (context.showsUnlisted && report.truncated && unlisted > 0)))
        return VStack(alignment: .leading, spacing: theme.spacing.medium) {
            if let revealNote { revealLine(revealNote, repo: report.project.repo) }
            if !isQuiet && !isSearching { summary(report) }
            if let focus, report.count(of: focus.tone) == 0, focus.tone == .needsDan || focus.tone == .test {
                FactoryQuietLine(text: copy.text(focus.tone == .test ? .focusNoTests : .focusNoDecisions))
            }
            if isQuiet {
                JarvisEmptyState(
                    title: "Nothing is in flight.",
                    actionTitle: copy.text(.newTask),
                    actionImage: JarvisFactoryGlyph.plus,
                    action: onNewTask
                )
            }
            ForEach(shown, id: \.self) { tone in
                if tone == .queued, let sections = report.queueSplit {
                    queue(sections, report: report)
                } else {
                    group(tone, report: report, earlier: extra?.done ?? [])
                }
            }
            if searchesBeyond {
                beyondSection(searchParts(extra, truncated: report.truncated), emptyText: "No other matches.")
            } else if isSearching {
                searchEarlier(found: shown.contains { !rows($0, report: report).isEmpty })
            } else if report.truncated && unlisted > 0 {
                unlistedIssues(unlisted, rows: extra?.open)
            } else if let row = extra?.open.first(where: { $0.id == context.revealedIssue }) {
                beyondSection([(title: "Not listed above", rows: [row])], emptyText: "")
            }
            if hidden.decisions + hidden.tests > 0 {
                FactoryHiddenNeedsLine(decisions: hidden.decisions, tests: hidden.tests, onClear: onClearSearch)
            }
        }
        .accessibilityIdentifier("factory.overview")
        // Typing never asks again; only what comes on or leaves the screen changes it.
        .task(id: wantsBeyond) { beyond.want(wantsBeyond) }
        .onDisappear { beyond.want(false) }
    }

    private static let earlierTitle = "Earlier \u{B7} 14 days"

    private func revealLine(_ note: FactoryRevealNote, repo: String) -> some View {
        let text = switch note.kind {
        case .outside: "#\(note.issue) is not in this Overview or its 14-day history."
        case .unread: "Could not check where #\(note.issue) is now."
        case .lastSeen: "Could not check #\(note.issue) now; this is where it was last seen."
        }
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            FactoryQuietLine(text: text)
            if let url = FactoryTimelineLedger.githubURL(
                "https://github.com/\(repo)/issues/\(note.issue)", repo: repo) {
                JarvisLabelledButton(
                    title: "Open on GitHub", identifier: "factory.reveal.github", isCompact: true
                ) { openURL(url) }
                .padding(.horizontal, theme.spacing.xSmall)
            }
        }
        .id(Self.noteAnchor)
    }

    private func searchParts(
        _ extra: (open: [FactoryFloorRow], done: [FactoryFloorRow])?, truncated: Bool
    ) -> [(title: String, rows: [FactoryFloorRow])] {
        var parts: [(title: String, rows: [FactoryFloorRow])] = []
        if truncated { parts.append((title: "Not listed above", rows: extra?.open ?? [])) }
        parts.append((title: Self.earlierTitle, rows: extra?.done ?? []))
        return parts
    }

    @ViewBuilder
    private func searchEarlier(found: Bool) -> some View {
        JarvisLabelledButton(
            title: "Search earlier \u{B7} 14 days", identifier: "factory.search.earlier", isCompact: true
        ) { context.showsEarlier = true }
        .padding(.horizontal, theme.spacing.xSmall)
        if !found { FactoryQuietLine(text: copy.text(.noSearchResults)) }
    }

    private func beyondSection(_ parts: [(title: String, rows: [FactoryFloorRow])], emptyText: String) -> some View {
        FactoryBeyondSection(
            parts: parts, emptyText: emptyText, data: beyond, expandedTaskID: $context.expandedTaskID)
    }

    @ViewBuilder
    private func unlistedIssues(_ count: Int, rows: [FactoryFloorRow]?) -> some View {
        JarvisLabelledButton(
            title: context.showsUnlisted ? "Hide the issues not listed" : "Show the \(count) not listed",
            identifier: "factory.unlisted", isCompact: true
        ) { context.showsUnlisted.toggle() }
        .padding(.horizontal, theme.spacing.xSmall)
        if context.showsUnlisted {
            beyondSection([(title: "Not listed above", rows: rows ?? [])], emptyText: "None could be matched.")
            if let rows, !rows.isEmpty, rows.count < count {
                FactoryQuietLine(text: "\(count - rows.count) more could not be matched.")
            }
        }
    }

    private func summary(_ report: FactoryOverview) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            JarvisPanel(isFlush: true) { FactoryFlow(report: report) }
            if let failing = report.failingItemsLabel { JarvisStatusTag(tone: .bad, title: failing) }
        }
    }

    /// The device chip in force; one whose tests are all answered shows all again.
    private func activeDevice(_ report: FactoryOverview) -> FactoryDevice? {
        testDevice.flatMap { device in (report.deviceCounts?[device] ?? 0) > 0 ? device : nil }
    }

    private func rows(_ tone: FactoryOverviewTone, report: FactoryOverview) -> [FactoryOverviewItem] {
        var listed = focus.flatMap { $0.tone == tone ? report.items(focusedOn: $0) : nil }
            ?? (tone == .test ? report.newestTests : report.items(in: tone))
        if tone == .test, !isSearching, let device = activeDevice(report) {
            listed = listed.filter { $0.devices.contains(device) }
        }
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
    private func group(
        _ tone: FactoryOverviewTone, report: FactoryOverview, earlier: [FactoryFloorRow]
    ) -> some View {
        let listed = rows(tone, report: report)
        if !isSearching || !listed.isEmpty {
            let isExpanded = isSearching || isOpen(tone)
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                JarvisListGroupHeader(
                    title: title(tone, report: report),
                    count: isSearching ? listed.count : report.count(of: tone),
                    tone: dot(tone), isExpanded: isExpanded, isDisabled: isSearching,
                    identifier: "factory.group.\(tone.rawValue)"
                ) { toggle(tone) }
                if isExpanded {
                    if tone == .test && !isSearching { deviceChips(report) }
                    if !listed.isEmpty { panel(listed) }
                    if !isSearching { notes(tone, report: report) }
                    if tone == .done && !isSearching { earlierWork(earlier) }
                }
            }
            .id(Self.anchor(tone))
            .jarvisMotion(.fast, value: expandedGroups)
            .jarvisMotion(.fast, value: context.expandedQueue)
        }
    }

    /// Closed work older than the report's window, read only when asked for.
    @ViewBuilder
    private func earlierWork(_ rows: [FactoryFloorRow]) -> some View {
        JarvisLabelledButton(
            title: context.showsEarlier ? "Hide earlier" : Self.earlierTitle,
            identifier: "factory.done.earlier", isCompact: true
        ) { context.showsEarlier.toggle() }
        .padding(.horizontal, theme.spacing.xSmall)
        if context.showsEarlier {
            beyondSection([(title: Self.earlierTitle, rows: rows)], emptyText: "No earlier issues.")
        }
    }

    /// Queued as adjacent groups, Ready, Backlog and the rest; a search hides a group without a match.
    @ViewBuilder
    private func queue(_ groups: [FactoryQueueGroup], report: FactoryOverview) -> some View {
        let listed = groups.map { group in (group: group, items: group.items.filter { $0.matches(searchText) }) }
            .filter { !isSearching || !$0.items.isEmpty }
        if !listed.isEmpty {
            VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                ForEach(listed, id: \.group.id) { entry in
                    let isExpanded = isSearching || context.expandedQueue.contains(entry.group.id)
                    JarvisListGroupHeader(
                        title: title(entry.group.id), count: isSearching ? entry.items.count : entry.group.count,
                        tone: dot(.queued), isExpanded: isExpanded, isDisabled: isSearching,
                        identifier: "factory.group.\(entry.group.id.rawValue)"
                    ) { context.toggleQueue(entry.group.id) }
                    if isExpanded {
                        if !entry.items.isEmpty { panel(entry.items) }
                        if !isSearching && entry.group.count > entry.group.items.count {
                            FactoryQuietLine(
                                text: counted(.focusUnlisted, entry.group.count - entry.group.items.count))
                        }
                    }
                }
                if let focus, focus.tone == .queued, focus.elsewhere > 0, !context.expandedQueue.isEmpty {
                    FactoryQuietLine(text: counted(.focusElsewhere, focus.elsewhere))
                }
            }
            .id(Self.anchor(.queued))
            .jarvisMotion(.fast, value: context.expandedQueue)
        }
    }

    private func title(_ section: FactoryQueueSection) -> String {
        switch section {
        case .ready: copy.column(.ready)
        case .backlog: copy.column(.backlog)
        case .other: "Other queued"
        }
    }

    private func isOpen(_ tone: FactoryOverviewTone) -> Bool {
        tone == .queued ? !context.expandedQueue.isEmpty : expandedGroups.contains(tone)
    }

    private func toggle(_ tone: FactoryOverviewTone) {
        if tone == .queued {
            context.toggleQueue(nil)
        } else {
            expandedGroups.formSymmetricDifference([tone])
        }
    }

    private func title(_ tone: FactoryOverviewTone, report: FactoryOverview) -> String {
        switch tone {
        case .needsDan: "Needs you"
        case .test: "To test"
        case .working: "Working"
        case .queued: "Queued"
        case .done: "Done \(report.doneWindowHours) h"
        }
    }

    @ViewBuilder
    private func deviceChips(_ report: FactoryOverview) -> some View {
        if let counts = report.deviceCounts {
            let devices = FactoryDevice.allCases.filter { (counts[$0] ?? 0) > 0 }
            if devices.count > 1 {
                ScrollView(.horizontal) {
                    HStack(spacing: theme.spacing.xSmall) {
                        JarvisChip(
                            title: "All \(report.count(of: .test))", isOn: activeDevice(report) == nil,
                            identifier: "factory.tests.all"
                        ) { testDevice = nil }
                        ForEach(devices) { device in
                            JarvisChip(
                                title: "\(device.label) \(counts[device] ?? 0)",
                                systemImage: JarvisFactoryGlyph.device(device), isOn: activeDevice(report) == device,
                                identifier: "factory.tests.\(device.rawValue)"
                            ) { testDevice = testDevice == device ? nil : device }
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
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
                    verdicts: verdicts,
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
        let unlisted = tone == .test ? report.unlistedTests(on: activeDevice(report)) : report.unlisted(of: tone)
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
        case .working: .factory(.working)
        case .queued: .off
        case .done: .factory(.done)
        }
    }
}
