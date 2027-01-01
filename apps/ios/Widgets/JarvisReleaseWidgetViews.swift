import JarvisCore
import SwiftUI
import WidgetKit

/// The release widgets (#3005): the Releases page's own reading, cut to Now and the latest releases. Columns take the
/// Factory colours chosen in Settings; additions are always green and removals always red.
private func groupColour(_ group: FactoryTimelineGroup) -> Color {
    let role: JarvisFactoryColorRole = switch group {
    case .queued: .queued
    case .working: .working
    case .toTest: .test
    case .done: .done
    }
    return JarvisWidgetTone.factory(role)
}

private enum ReleaseWidgetLayout {
    static let lead: CGFloat = 102
    static let time: CGFloat = 29
    static let rail: CGFloat = 17
    static let nowRow: CGFloat = 30
    static let mediumReleases = 3
}

private struct GroupFigure: Identifiable {
    let group: FactoryTimelineGroup
    let figure: JarvisReleaseWidgetData.Figure

    var id: String { group.rawValue }
}

private func grouped(_ figures: [JarvisReleaseWidgetData.Figure]) -> [GroupFigure] {
    FactoryTimelineGroup.allCases.enumerated().map { index, group in
        GroupFigure(group: group, figure: figures.indices.contains(index) ? figures[index] : .init(total: nil))
    }
}

private func spoken(_ figures: [JarvisReleaseWidgetData.Figure], doneHours: Int) -> [String] {
    grouped(figures).map { JarvisReleaseWidgetData.spoken($0.group, $0.figure, doneHours: doneHours) }
}

/// +added and −removed, nothing when there are none.
private struct ReleaseMoves: View {
    let figure: JarvisReleaseWidgetData.Figure
    var spacing: CGFloat = 3

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: spacing) {
            if let added = figure.added, added > 0 {
                Text("+\(added)").foregroundStyle(JarvisWidgetTone.positive)
            }
            if let removed = figure.removed, removed > 0 {
                Text("\u{2212}\(removed)").foregroundStyle(JarvisWidgetTone.critical)
            }
        }
        .font(JarvisWidgetType.text(11, .semibold))
        .monospacedDigit()
        .lineLimit(1)
        .minimumScaleFactor(0.7)
    }
}

/// Small: the four totals and what moved today.
struct JarvisReleasesSmallWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.releases, language: language, emptyCopy: .emptyReleases) { data, stale in
            let figures = grouped(data.today(at: entry.date))
            let title = data.todayTitle(at: entry.date)
            VStack(alignment: .leading, spacing: 0) {
                JarvisWidgetHeader(
                    title: title == "Today" ? JarvisWidgetCopy.factoryToday.text(language: language) : title,
                    trailing: data.asOf(at: entry.date, locale: language.locale),
                    trailingColour: stale ? JarvisWidgetTone.caution : nil
                )
                Grid(alignment: .leading, horizontalSpacing: 4, verticalSpacing: 5) {
                    ForEach([0, 2], id: \.self) { first in
                        GridRow {
                            ForEach(Array(figures[first..<first + 2])) { item in
                                quad(item.group, item.figure, doneHours: data.doneHours)
                            }
                        }
                    }
                }
                .padding(.top, 8)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        }
        .jarvisWidgetSurface()
    }

    private func quad(
        _ group: FactoryTimelineGroup, _ figure: JarvisReleaseWidgetData.Figure, doneHours: Int
    ) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(group.title(doneHours: doneHours))
                .font(JarvisWidgetType.text(10.5))
                .foregroundStyle(groupColour(group))
                .lineLimit(1)
            Text(figure.total.map(String.init) ?? "\u{2013}")
                .font(JarvisWidgetType.text(21, .semibold))
                .monospacedDigit()
                .foregroundStyle(figure.total == nil ? JarvisWidgetTone.ink : groupColour(group))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
            ReleaseMoves(figure: figure, spacing: 4)
                .frame(minHeight: 13, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisReleaseWidgetData.spoken(group, figure, doneHours: doneHours))
    }
}

/// Medium and large: Now, then the latest releases, each the row below plus what was added and removed.
private struct ReleaseTable: View {
    let data: JarvisReleaseWidgetData
    let releases: Int
    let isStale: Bool
    let showsToday: Bool
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        let shown = Array(data.releases.prefix(releases))
        VStack(alignment: .leading, spacing: 0) {
            JarvisWidgetHeader(
                title: JarvisWidgetCopy.releases.text(language: language),
                trailing: JarvisWidgetCopy.deliveryAsOf.formatted(
                    data.asOf(at: entry.date, locale: language.locale), language: language),
                trailingColour: isStale ? JarvisWidgetTone.caution : nil
            )
            columns
            VStack(spacing: 0) {
                row(
                    name: JarvisWidgetCopy.now.text(language: language), time: nil, mark: nil, figures: data.now,
                    isFirst: true, isLast: shown.isEmpty
                )
                .frame(height: showsToday ? ReleaseWidgetLayout.nowRow : nil)
                ForEach(shown) { release in
                    row(
                        name: release.name, time: data.when(release, at: entry.date, locale: language.locale),
                        mark: release.mark, figures: release.figures, isFirst: false,
                        isLast: release.id == shown.last?.id
                    )
                }
                // Fewer releases than the widget holds leave the rest of it empty instead of stretching rows.
                ForEach(shown.count..<releases, id: \.self) { _ in
                    Color.clear.frame(maxHeight: .infinity)
                }
            }
            .padding(.top, 2)
            if showsToday { footer(language) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var columns: some View {
        VStack(spacing: 3) {
            HStack(spacing: 0) {
                Color.clear.frame(width: ReleaseWidgetLayout.lead, height: 1)
                ForEach(FactoryTimelineGroup.allCases, id: \.self) { group in
                    Text(group.title(doneHours: data.doneHours))
                        .font(JarvisWidgetType.text(10.5))
                        .foregroundStyle(groupColour(group))
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            Rectangle().fill(JarvisWidgetTone.lineStrong).frame(height: 1)
        }
        .padding(.top, 7)
        .accessibilityHidden(true)
    }

    private func row(
        name: String, time: String?, mark: JarvisReleaseWidgetData.Mark?,
        figures: [JarvisReleaseWidgetData.Figure], isFirst: Bool, isLast: Bool
    ) -> some View {
        let isNow = mark == nil
        return HStack(spacing: 0) {
            HStack(spacing: 0) {
                Text(time ?? "")
                    .font(JarvisWidgetType.text(10.5))
                    .monospacedDigit()
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .frame(width: ReleaseWidgetLayout.time, alignment: .leading)
                ReleaseRail(mark: mark, isFirst: isFirst, isLast: isLast)
                    .frame(width: ReleaseWidgetLayout.rail)
                Text(name)
                    .font(JarvisWidgetType.text(isNow ? 12.5 : 11.5, isNow ? .semibold : .regular))
                    .foregroundStyle(mark == .failed ? JarvisWidgetTone.critical : JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Spacer(minLength: 0)
            }
            .frame(width: ReleaseWidgetLayout.lead)
            ForEach(grouped(figures)) { item in
                cell(item, isNow: isNow)
            }
        }
        .frame(maxHeight: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label(name: name, mark: mark, time: time, figures: figures))
    }

    private func cell(_ item: GroupFigure, isNow: Bool) -> some View {
        let figure = item.figure
        let isUnchanged = figure.added == 0 && figure.removed == 0
        return HStack(alignment: .firstTextBaseline, spacing: 3) {
            Text(figure.total.map(String.init) ?? "\u{2013}")
                .font(JarvisWidgetType.text(isNow ? 17 : 12.5, isUnchanged ? .regular : .semibold))
                .monospacedDigit()
                .foregroundStyle(figure.total == nil ? JarvisWidgetTone.ink : groupColour(item.group))
                .opacity(isUnchanged ? 0.7 : 1)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
            ReleaseMoves(figure: figure)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func label(
        name: String, mark: JarvisReleaseWidgetData.Mark?, time: String?,
        figures: [JarvisReleaseWidgetData.Figure]
    ) -> String {
        var parts = [name]
        if mark == .failed { parts.append("failed") }
        if mark == .cancelled { parts.append("cancelled") }
        if let time { parts.append(time) }
        parts += spoken(figures, doneHours: data.doneHours)
        return parts.joined(separator: ", ")
    }

    private func footer(_ language: JarvisAppLanguage) -> some View {
        let figures = data.today(at: entry.date)
        let title = data.todayTitle(at: entry.date)
        return VStack(spacing: 6) {
            Rectangle().fill(JarvisWidgetTone.lineStrong).frame(height: 1)
            HStack(spacing: 0) {
                Text(title == "Today" ? JarvisWidgetCopy.today.text(language: language) : title)
                    .font(JarvisWidgetType.text(11))
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .padding(.leading, ReleaseWidgetLayout.time)
                    .frame(width: ReleaseWidgetLayout.lead, alignment: .leading)
                ForEach(grouped(figures)) { item in
                    ReleaseMoves(figure: item.figure, spacing: 4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(([title] + spoken(figures, doneHours: data.doneHours)).joined(separator: ", "))
    }
}

/// The line through the releases: a circle is an iPhone build, a square a server release, a red ring a failed one and
/// an accent ring Now. A hollow node is one not proven to have reached users.
private struct ReleaseRail: View {
    let mark: JarvisReleaseWidgetData.Mark?
    let isFirst: Bool
    let isLast: Bool

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                Rectangle().fill(isFirst ? Color.clear : JarvisWidgetTone.lineStrong).frame(width: 1)
                Rectangle().fill(isLast ? Color.clear : JarvisWidgetTone.lineStrong).frame(width: 1)
            }
            node
        }
        .frame(maxHeight: .infinity)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var node: some View {
        switch mark {
        case nil: ring(JarvisWidgetTone.accent, size: 9)
        case .testflight?: Circle().fill(JarvisWidgetTone.inkFaint).frame(width: 7, height: 7)
        case .server?:
            RoundedRectangle(cornerRadius: 1.5).fill(JarvisWidgetTone.inkFaint).frame(width: 7, height: 7)
        case .failed?: ring(JarvisWidgetTone.critical, size: 8)
        case .unconfirmed?, .cancelled?: ring(JarvisWidgetTone.inkFaint, size: 8)
        }
    }

    private func ring(_ colour: Color, size: CGFloat) -> some View {
        Circle()
            .fill(JarvisWidgetTone.raised)
            .overlay { Circle().strokeBorder(colour, lineWidth: 1.5) }
            .frame(width: size, height: size)
    }
}

/// Medium: Now and the last three releases.
struct JarvisReleasesMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        JarvisWidgetStateView(state: entry.releases, language: entry.language, emptyCopy: .emptyReleases) { data, stale in
            ReleaseTable(
                data: data, releases: ReleaseWidgetLayout.mediumReleases, isStale: stale, showsToday: false,
                entry: entry)
        }
        .jarvisWidgetSurface()
    }
}

/// Large: Now, the last ten releases and today's movements.
struct JarvisReleasesLargeWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        JarvisWidgetStateView(state: entry.releases, language: entry.language, emptyCopy: .emptyReleases) { data, stale in
            ReleaseTable(
                data: data, releases: JarvisReleaseWidgetData.releaseLimit, isStale: stale, showsToday: true,
                entry: entry)
        }
        .jarvisWidgetSurface()
    }
}
