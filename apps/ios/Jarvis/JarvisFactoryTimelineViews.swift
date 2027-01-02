import JarvisCore
import SwiftUI

/// What the timeline opens: one release, or Now, by the id its detail is read with.
struct FactoryTimelineSheet: Identifiable, Equatable {
    let projectID: String
    let rowID: String
    let pointID: String
    var id: String { "\(projectID)/\(pointID)" }
}

private func factoryColour(_ role: JarvisFactoryColorRole) -> Color {
    JarvisPalette.shared.factoryColors.color(role)
}

private extension FactoryTimelineGroup {
    var colour: Color {
        switch self {
        case .queued: factoryColour(.queued)
        case .working: factoryColour(.working)
        case .toTest: factoryColour(.test)
        case .done: factoryColour(.done)
        }
    }
}

private extension FactoryTimelinePlace {
    var colour: Color? {
        switch self {
        case .queued: factoryColour(.queued)
        case .working: factoryColour(.working)
        case .toTest: factoryColour(.test)
        case .done: factoryColour(.done)
        case .decision: factoryColour(.decision)
        case .new, .expired, .left: nil
        }
    }
}

/// Releases as a timeline (#3005): Overview's four figures stay on top and every upload and server release below says
/// what it did to them. The list of releases, commits, pull requests and runs follows at the end.
struct FactoryTimelineView<History: View>: View {
    /// Now's figures with today's movements.
    let header: [FactoryTimelineCell]
    /// Nil until the first reading arrives.
    let ledger: FactoryTimelineLedger?
    let doneHours: Int
    let isSearching: Bool
    let isReadingEarlier: Bool
    let earlierFailed: Bool
    let position: Binding<String?>
    @Binding var toggledDays: Set<String>
    @Binding var showsHistory: Bool
    /// The row and the id its detail is read with.
    let onOpen: (String, String) -> Void
    let onEarlier: () -> Void
    @ViewBuilder let history: () -> History

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                Section {
                    if isSearching {
                        history().padding(.top, theme.spacing.small)
                    } else {
                        timeline
                        historyRow
                        if showsHistory { history().padding(.top, theme.spacing.medium) }
                    }
                } header: {
                    summary
                }
            }
            .scrollTargetLayout()
            .padding(.horizontal, theme.spacing.medium)
            // The last row scrolls clear of the floating plus.
            .padding(.bottom, theme.spacing.xxxLarge + theme.spacing.xxxLarge)
        }
        .scrollPosition(id: position, anchor: .top)
        .accessibilityIdentifier("factory.timeline")
    }

    // MARK: - Summary

    private var summary: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            if typeSize.isAccessibilitySize {
                Text("Now, with today's changes")
                    .font(JarvisFont.font(size: 11))
                    .foregroundStyle(design.palette.inkFaint)
                FactoryTimelineFigures(cells: header, doneHours: doneHours)
            } else {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    summaryLine("") { cell in
                        Text(cell.group.title(doneHours: doneHours))
                            .font(JarvisFont.font(size: 11))
                            .foregroundStyle(cell.group.colour)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                    }
                    summaryLine("Now") { cell in
                        Text(cell.total.map(String.init) ?? "\u{2013}")
                            .font(JarvisFont.font(size: 22, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(cell.total == nil ? design.palette.inkFaint : cell.group.colour)
                    }
                    summaryLine("Today") { cell in FactoryTimelineMoves(cell: cell) }
                }
            }
            if let from = ledger?.todayFrom {
                Text("Today counted from \(from)")
                    .font(JarvisFont.font(size: 11))
                    .foregroundStyle(design.palette.inkFaint)
            }
        }
        .padding(.vertical, theme.spacing.xSmall)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { JarvisDivider(isStrong: true) }
        .jarvisPinnedGround()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            (["Now, with today's changes"] + header.map { $0.spoken(doneHours: doneHours) }
                + (ledger?.todayFrom.map { ["Today counted from \($0)"] } ?? [])).joined(separator: ". "))
        .accessibilityIdentifier("factory.timeline.summary")
    }

    private func summaryLine<Figure: View>(
        _ label: String, @ViewBuilder figure: @escaping (FactoryTimelineCell) -> Figure
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(label)
                .font(JarvisFont.font(size: 11))
                .foregroundStyle(design.palette.inkFaint)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .frame(width: JarvisFactoryLayout.timeRail, alignment: .leading)
            ForEach(header) { cell in
                figure(cell).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    // MARK: - Rows

    @ViewBuilder
    private var timeline: some View {
        if let ledger {
            ForEach(Array(ledger.days.enumerated()), id: \.element.id) { index, day in
                // The newest day starts open.
                let isOpen = (index == 0) != toggledDays.contains(day.id)
                dayRow(day, isOpen: isOpen, isFirst: index == 0).id("day-\(day.id)")
                if isOpen {
                    ForEach(day.entries) { entry in entryRow(entry) }
                }
            }
            if ledger.hasEarlier { earlier }
            if let footnote = ledger.footnote {
                FactoryQuietLine(text: footnote).padding(.vertical, theme.spacing.xSmall)
            }
        } else {
            JarvisLoadingPlaceholder(shape: .rows(4), label: "Releases")
                .accessibilityIdentifier("factory.timeline.loading")
        }
    }

    private func dayRow(_ day: FactoryTimelineLedger.Day, isOpen: Bool, isFirst: Bool) -> some View {
        JarvisRowButton(identifier: "factory.timeline.day.\(day.id)") {
            if toggledDays.contains(day.id) { toggledDays.remove(day.id) } else { toggledDays.insert(day.id) }
        } content: {
            HStack(alignment: .top, spacing: 0) {
                FactoryTimelineRail(style: .day(isOpen: isOpen))
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    HStack(alignment: .firstTextBaseline, spacing: theme.spacing.compact) {
                        Text(day.title)
                            .font(JarvisFont.font(size: 13, weight: .semibold))
                            .foregroundStyle(design.palette.ink)
                        Text("\u{B7} \(day.facts)")
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkFaint)
                    }
                    if !isOpen { FactoryTimelineFigures(cells: day.cells, doneHours: doneHours) }
                }
                .padding(.vertical, theme.spacing.xSmall)
                .frame(maxWidth: .infinity, alignment: .leading)
                // The summary's full-width divider already separates the first day.
                .overlay(alignment: .top) { if !isFirst { JarvisDivider(isStrong: true) } }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityLabel(
            ([day.title, day.facts] + (isOpen ? [] : day.cells.map { $0.spoken(doneHours: doneHours) }))
                .joined(separator: ". "))
        .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
    }

    @ViewBuilder
    private func entryRow(_ entry: FactoryTimelineLedger.Entry) -> some View {
        switch entry {
        case .row(let row):
            if let pointID = row.detailID {
                JarvisRowButton(identifier: "factory.timeline.row.\(row.id)") {
                    onOpen(row.id, pointID)
                } content: {
                    rowContent(row)
                }
                .accessibilityLabel(row.spoken(doneHours: doneHours))
            } else {
                rowContent(row)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(row.spoken(doneHours: doneHours))
            }
        case .gap(_, let text):
            HStack(alignment: .top, spacing: 0) {
                FactoryTimelineRail(style: .gap)
                Text(text)
                    .font(JarvisFont.font(size: 11))
                    .foregroundStyle(design.palette.inkFaint)
                    .padding(.vertical, theme.spacing.xSmall)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .top) { JarvisDivider() }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func rowContent(_ row: FactoryTimelineRow) -> some View {
        HStack(alignment: .top, spacing: 0) {
            FactoryTimelineRail(style: .mark(row.mark), time: row.time)
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.compact) {
                    Text(row.title)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(row.mark == .failed ? design.palette.critical : design.palette.inkMuted)
                    if let note = row.note {
                        Text("\u{B7} \(note)")
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(row.mark == .failed ? design.palette.critical : design.palette.inkFaint)
                    }
                }
                FactoryTimelineFigures(cells: row.cells, doneHours: doneHours)
                if let remark = row.remark {
                    Text(remark)
                        .font(JarvisFont.font(size: 11))
                        .foregroundStyle(design.palette.inkFaint)
                }
            }
            .padding(.vertical, theme.spacing.compact)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .top) { JarvisDivider() }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var earlier: some View {
        HStack(spacing: theme.spacing.small) {
            JarvisLabelledButton(
                title: "Earlier days", identifier: "factory.timeline.earlier", isBusy: isReadingEarlier,
                isCompact: true, action: onEarlier)
            if earlierFailed && !isReadingEarlier { FactoryQuietLine(text: "Did not load.") }
        }
        .padding(.vertical, theme.spacing.xSmall)
    }

    private var historyRow: some View {
        JarvisPanel(isFlush: true) {
            JarvisRowButton(identifier: "factory.history") {
                showsHistory.toggle()
            } content: {
                HStack(spacing: theme.spacing.small) {
                    Text("History")
                        .jarvisType(.subheading)
                        .foregroundStyle(design.palette.ink)
                    Spacer(minLength: theme.spacing.small)
                    Text("Releases, commits, pull requests, runs")
                        .jarvisType(.micro)
                        .foregroundStyle(design.palette.inkFaint)
                        .multilineTextAlignment(.trailing)
                    Image(systemName: showsHistory ? JarvisFactoryGlyph.chevronDown : JarvisFactoryGlyph.chevronRight)
                        .font(JarvisFont.font(size: 11, weight: .semibold))
                        .foregroundStyle(design.palette.inkFaint)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, theme.spacing.medium)
                .padding(.vertical, theme.spacing.xSmall)
            }
            .accessibilityValue(showsHistory ? "Expanded" : "Collapsed")
        }
        .padding(.top, theme.spacing.small)
    }
}

/// The line down the left, with the time and a mark for each release: round for an upload, square for the server, a
/// ring for Now, a failure or a cancellation.
private struct FactoryTimelineRail: View {
    enum Style: Equatable {
        case mark(FactoryTimelineRow.Mark)
        case day(isOpen: Bool)
        case gap
    }

    let style: Style
    var time: String?

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        ZStack(alignment: .topLeading) {
            line
            if let time {
                Text(time)
                    .font(JarvisFont.font(size: 11))
                    .monospacedDigit()
                    .foregroundStyle(design.palette.inkFaint)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .frame(width: JarvisFactoryLayout.railLine - JarvisFactoryLayout.ringNode, alignment: .leading)
                    .padding(.top, theme.spacing.compact)
            }
            mark
        }
        .frame(width: JarvisFactoryLayout.timeRail, alignment: .topLeading)
        .frame(maxHeight: .infinity, alignment: .top)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var line: some View {
        let colour = design.palette.lineStrong
        let x = JarvisFactoryLayout.railLine
        if style == .gap {
            FactoryTimelineDash(x: x)
                .stroke(colour, style: StrokeStyle(
                    lineWidth: JarvisFactoryLayout.hairline,
                    dash: [JarvisFactoryLayout.dash, JarvisFactoryLayout.dashGap]))
        } else {
            VStack(spacing: 0) {
                Rectangle().fill(colour).frame(height: JarvisFactoryLayout.nodeTop - JarvisFactoryLayout.nodeGap)
                Color.clear.frame(height: JarvisFactoryLayout.ringNode + 2 * JarvisFactoryLayout.nodeGap)
                Rectangle().fill(colour)
            }
            .frame(width: JarvisFactoryLayout.hairline)
            .offset(x: x - JarvisFactoryLayout.hairline / 2)
        }
    }

    @ViewBuilder
    private var mark: some View {
        switch style {
        case .mark(let mark):
            let isRing = mark == .now || mark == .failed || mark == .cancelled
            let side = isRing ? JarvisFactoryLayout.ringNode : JarvisFactoryLayout.node
            node(mark)
                .frame(width: side, height: side)
                .offset(
                    x: JarvisFactoryLayout.railLine - side / 2,
                    y: JarvisFactoryLayout.nodeTop + (JarvisFactoryLayout.ringNode - side) / 2)
        case .day(let isOpen):
            Image(systemName: isOpen ? JarvisFactoryGlyph.chevronDown : JarvisFactoryGlyph.chevronRight)
                .font(JarvisFont.font(size: 11, weight: .semibold))
                .foregroundStyle(design.palette.inkMuted)
                .frame(width: JarvisFactoryLayout.ringNode, height: JarvisFactoryLayout.ringNode)
                .offset(x: JarvisFactoryLayout.railLine - JarvisFactoryLayout.ringNode / 2, y: JarvisFactoryLayout.nodeTop)
        case .gap:
            EmptyView()
        }
    }

    @ViewBuilder
    private func node(_ mark: FactoryTimelineRow.Mark) -> some View {
        switch mark {
        case .now: Circle().strokeBorder(design.palette.accent, lineWidth: JarvisFactoryLayout.ring)
        case .failed: Circle().strokeBorder(design.palette.critical, lineWidth: JarvisFactoryLayout.ring)
        case .cancelled: Circle().strokeBorder(design.palette.inkFaint, lineWidth: JarvisFactoryLayout.ring)
        case .testflight: Circle().fill(design.palette.inkFaint)
        case .server:
            RoundedRectangle(cornerRadius: JarvisFactoryLayout.nodeCorner).fill(design.palette.inkFaint)
        case .unconfirmed:
            RoundedRectangle(cornerRadius: JarvisFactoryLayout.nodeCorner)
                .strokeBorder(design.palette.inkFaint, lineWidth: JarvisFactoryLayout.hairline)
        }
    }
}

private struct FactoryTimelineDash: Shape {
    let x: CGFloat

    func path(in rect: CGRect) -> Path {
        Path { path in
            path.move(to: CGPoint(x: x, y: rect.minY))
            path.addLine(to: CGPoint(x: x, y: rect.maxY))
        }
    }
}

/// The four figures of a row, in the summary's columns; one under the other at accessibility text sizes.
private struct FactoryTimelineFigures: View {
    let cells: [FactoryTimelineCell]
    let doneHours: Int

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                ForEach(cells) { cell in
                    HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                        Text(cell.group.title(doneHours: doneHours))
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkFaint)
                        FactoryTimelineFigure(cell: cell)
                    }
                }
            }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                ForEach(cells) { cell in
                    FactoryTimelineFigure(cell: cell).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }
}

/// A figure with what came in and went out; one nothing touched is quieter.
private struct FactoryTimelineFigure: View {
    let cell: FactoryTimelineCell

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xxSmall) {
            Text(cell.total.map(String.init) ?? "\u{2013}")
                .font(JarvisFont.font(size: 14, weight: cell.isUnchanged ? .regular : .semibold))
                .monospacedDigit()
                .foregroundStyle(cell.total == nil ? design.palette.inkFaint : cell.group.colour)
                .opacity(cell.isUnchanged ? JarvisFactoryLayout.unchangedOpacity : 1)
            FactoryTimelineMoves(cell: cell)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.7)
    }
}

private struct FactoryTimelineMoves: View {
    let cell: FactoryTimelineCell

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xxSmall) {
            if let added = cell.added, added > 0 {
                Text("+\(added)").foregroundStyle(design.palette.positive)
            }
            if let removed = cell.removed, removed > 0 {
                Text("\u{2212}\(removed)").foregroundStyle(design.palette.critical)
            }
        }
        .font(JarvisFont.font(size: 12, weight: .semibold))
        .monospacedDigit()
        .lineLimit(1)
        .minimumScaleFactor(0.7)
    }
}

/// One release, or Now: what moved and what it carried, and from there one item.
struct FactoryTimelineSheetView: View {
    let timeline: FactoryReleaseTimeline?
    /// The row it was opened from, shown while the detail is read.
    let row: FactoryTimelineRow?
    let feed: FactoryTimelineDetailFeed?
    let isReading: Bool
    /// Items moved after the detail was read.
    let isOutdated: Bool
    let language: JarvisAppLanguage
    let onRetry: () -> Void
    let onRefresh: () -> Void
    let onOpenOverview: (Int, FactoryTimelinePlace?) -> Void
    let onClose: () -> Void

    @State private var openItem: Int?
    /// The release's row the open item came from.
    @State private var openedRow: String?
    @AccessibilityFocusState private var focusedRow: String?
    @Environment(\.openURL) private var openURL
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var detail: FactoryTimelineDetail? { feed?.detail }
    private var doneHours: Int { timeline?.doneWindowHours ?? 48 }
    private var clock: FactoryTimelineClock {
        FactoryTimelineClock(timeZone: timeline?.timeZone, now: Date(), locale: language.locale)
    }
    private var isNow: Bool { row?.mark == .now }
    private var point: FactoryTimelinePoint? {
        detail?.point ?? timeline?.days.lazy.flatMap(\.points).first { $0.id == row?.id }
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    if let detail, let openItem, let item = detail.item(openItem) {
                        VStack(alignment: .leading, spacing: theme.spacing.small) {
                            itemPage(detail, item: item)
                        }
                        .accessibilityAction(.escape) { showRelease() }
                    } else {
                        releasePage
                    }
                }
                .padding(theme.spacing.large)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityIdentifier("factory.timeline.sheet")
            .onChange(of: openItem) { _, item in
                let row = openedRow
                Task {
                    // The other page is laid out first.
                    await Task.yield()
                    if item != nil {
                        proxy.scrollTo(Self.itemTop, anchor: .top)
                    } else if let row {
                        proxy.scrollTo(row, anchor: .center)
                        focusedRow = row
                    }
                }
            }
        }
    }

    // MARK: - A release

    @ViewBuilder
    private var releasePage: some View {
        heading(isNow ? "Now" : point?.heading ?? row?.title ?? "Release")
        if let line = stateLine { quiet(line) }
        miniFigures
        if let remark = row?.remark { quiet(remark) }
        if let failure = feed?.failure, !isReading {
            JarvisFailureNotice(
                title: failure == .expired ? "This view is out of date"
                    : failure == .tooLarge ? "Too much to show here" : "The details did not load",
                message: failure == .expired ? "Read the releases again."
                    : failure == .tooLarge ? "This release is larger than can be sent." : "Nothing was changed.",
                actionTitle: failure == .expired ? "Refresh" : "Retry",
                action: failure == .expired ? onRefresh : onRetry)
        }
        if let detail {
            moved(detail)
            if detail.point != nil { carried(detail) }
        } else if feed?.failure == nil || isReading {
            JarvisLoadingPlaceholder(shape: .rows(3), label: "Release details")
        }
        HStack(spacing: theme.spacing.small) {
            JarvisLabelledButton(
                title: "Close", identifier: "factory.timeline.close", isFullWidth: true, action: onClose)
            if let url = FactoryTimelineLedger.githubURL(point?.url, repo: timeline?.project.repo ?? "") {
                JarvisLabelledButton(
                    title: "Open run", identifier: "factory.timeline.run", isFullWidth: true) { openURL(url) }
            }
        }
        .padding(.top, theme.spacing.small)
    }

    private var stateLine: String? {
        if isNow {
            let observed = detail?.now?.observedAt ?? timeline?.now.observedAt
            return observed.flatMap(JarvisFactoryTime.date).map { "As of \(clock.stamp($0))" }
        }
        return point.map { point in
            [point.stateWords, JarvisFactoryTime.date(point.at).map(clock.stamp)].compactMap { $0 }
                .joined(separator: " \u{B7} ")
        }
    }

    private var cells: [FactoryTimelineCell] {
        if let reading = detail?.now {
            return FactoryTimelineCell.cells(counts: reading.counts, changes: detail?.changes ?? reading.changes)
        }
        if let point = detail?.point {
            let isObserved = point.observation == .observed
            return FactoryTimelineCell.cells(
                counts: isObserved ? point.counts : nil, changes: isObserved ? detail?.changes ?? point.changes : nil)
        }
        return row?.cells ?? []
    }

    private var miniFigures: some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(cells) { cell in
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(cell.group.title(doneHours: doneHours))
                        .font(JarvisFont.font(size: 11))
                        .foregroundStyle(cell.group.colour)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                    FactoryTimelineFigure(cell: cell)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(cells.map { $0.spoken(doneHours: doneHours) }.joined(separator: ". "))
    }

    @ViewBuilder
    private func moved(_ detail: FactoryTimelineDetail) -> some View {
        let sections = detail.moveSections
        ForEach(sections) { section in
            sectionTitle(count: section.count) {
                if section.to == .expired {
                    Text(section.to.title)
                } else {
                    Text(section.from.title).foregroundStyle(section.from.colour ?? design.palette.ink)
                    Text("\u{2192}").foregroundStyle(design.palette.inkFaint)
                    Text(section.to.title).foregroundStyle(section.to.colour ?? design.palette.ink)
                }
            }
            ForEach(section.numbers, id: \.self) { itemRow(detail, number: $0, in: section.id) }
        }
        if sections.isEmpty && !detail.hasUnlistedMoves {
            quiet(detail.changes == nil ? "What moved is not recorded." : "Nothing moved.")
        }
        if detail.hasUnlistedMoves { quiet("Some moves are not listed.") }
        if detail.changes?.incomplete == true { quiet("Some moves may be missing.") }
        if detail.itemsPage?.nextOffset != nil { quiet(isReading ? "Reading more titles\u{2026}" : "Some titles did not load.") }
    }

    @ViewBuilder
    private func carried(_ detail: FactoryTimelineDetail) -> some View {
        let issues = detail.releasedIssues
        let unlinked = detail.unlinkedCommits
        sectionTitle(count: detail.carriedCount) {
            Text(detail.carriedTitle)
        }
        if detail.point?.delivery == .unconfirmed { quiet("Delivery is not confirmed.") }
        ForEach(issues, id: \.self) { itemRow(detail, number: $0, in: "carried") }
        ForEach(unlinked, id: \.sha) { commit in
            line(title: commit.title, note: "commit")
        }
        if let note = detail.carriedNote { quiet(note) }
    }

    // MARK: - One item

    @ViewBuilder
    private func itemPage(_ detail: FactoryTimelineDetail, item: FactoryTimelineDetail.Item) -> some View {
        let facts = detail.facts(for: item, now: Date(), timeZone: timeline?.timeZone, locale: language.locale)
        heading(facts.title).id(Self.itemTop)
        if let devices = facts.devices { quiet(devices) }
        fact(isOutdated ? "Last read" : "Now", value: facts.now, colour: facts.place?.colour)
        if isOutdated {
            quiet(isReading ? "Reading where it is now\u{2026}" : "It may have moved since this was read.")
        }
        if let reported = facts.reported { fact("Reported", value: reported) }
        fact("iPhone builds", value: facts.builds)
        fact("Server", value: facts.server)
        HStack(spacing: theme.spacing.small) {
            JarvisLabelledButton(
                title: "Open in Overview", identifier: "factory.timeline.overview", isFullWidth: true
            ) { onOpenOverview(facts.number, facts.place) }
            if let url = facts.url {
                JarvisLabelledButton(
                    title: "Open on GitHub", identifier: "factory.timeline.github", isFullWidth: true
                ) { openURL(url) }
            }
        }
        .padding(.top, theme.spacing.small)
        HStack(spacing: theme.spacing.small) {
            JarvisLabelledButton(
                title: "Back to release", identifier: "factory.timeline.back", isFullWidth: true,
                action: showRelease)
            JarvisLabelledButton(
                title: "Close", identifier: "factory.timeline.close", isFullWidth: true, action: onClose)
        }
    }

    private static let itemTop = "factory.timeline.item.top"

    /// Back on the release, at the row the item was opened from.
    private func showRelease() {
        openItem = nil
    }

    // MARK: - Lines

    private func heading(_ text: String) -> some View {
        Text(text)
            .jarvisType(.section)
            .foregroundStyle(design.palette.ink)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
    }

    private func quiet(_ text: String) -> some View {
        Text(text)
            .font(JarvisFont.font(size: 12))
            .foregroundStyle(design.palette.inkFaint)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func sectionTitle<Title: View>(count: Int?, @ViewBuilder title: () -> Title) -> some View {
        VStack(spacing: theme.spacing.xxSmall) {
            HStack(spacing: theme.spacing.xxSmall) {
                title()
                Spacer(minLength: theme.spacing.small)
                Text(count.map(String.init) ?? "\u{2013}")
                    .monospacedDigit()
                    .foregroundStyle(design.palette.inkFaint)
            }
            .font(JarvisFont.font(size: 13, weight: .semibold))
            .foregroundStyle(design.palette.ink)
            JarvisDivider(isStrong: true)
        }
        .padding(.top, theme.spacing.small)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func itemRow(_ detail: FactoryTimelineDetail, number: Int, in part: String) -> some View {
        let item = detail.item(number)
        let devices = item?.devices?.map { FactoryDevice(area: $0).label }.joined(separator: " + ")
        let key = "\(part)-\(number)"
        return JarvisRowButton(identifier: "factory.timeline.item.\(number)") {
            openedRow = key
            openItem = number
        } content: {
            line(title: detail.title(of: number), note: devices)
        }
        .disabled(item == nil)
        .accessibilityFocused($focusedRow, equals: key)
        .id(key)
    }

    private func line(title: String, note: String?) -> some View {
        VStack(spacing: theme.spacing.xSmall) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                Text(title)
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.ink)
                    .lineLimit(1)
                Spacer(minLength: theme.spacing.small)
                if let note {
                    Text(note)
                        .font(JarvisFont.font(size: 11))
                        .foregroundStyle(design.palette.inkFaint)
                        .lineLimit(1)
                }
            }
            JarvisDivider()
        }
        .padding(.top, theme.spacing.xSmall)
        .accessibilityElement(children: .combine)
    }

    private func fact(_ label: String, value: String, colour: Color? = nil) -> some View {
        VStack(spacing: theme.spacing.xSmall) {
            JarvisDivider()
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.medium) {
                Text(label).foregroundStyle(design.palette.inkMuted)
                Spacer(minLength: theme.spacing.small)
                Text(value)
                    .font(JarvisFont.font(size: 13, weight: .semibold))
                    .foregroundStyle(colour ?? design.palette.ink)
                    .multilineTextAlignment(.trailing)
            }
            .font(JarvisFont.font(size: 13))
        }
        .accessibilityElement(children: .combine)
    }
}
