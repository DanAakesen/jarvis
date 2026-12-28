import AppIntents
import JarvisCore
import SwiftUI
import WidgetKit

/// "As of 12:00" once the figures are not current, and "3 of 5 projects" when they cover only some.
private func asOf(_ data: JarvisFactoryWidgetData, stale: Bool, entry: JarvisWidgetEntry) -> String? {
    JarvisWidgetPhrase.asOf(
        data.generatedAt, scope: data.scope, isStale: stale, now: entry.date, language: entry.language)
}

/// "0 need you · As of 12:00" under the task rows once the figures are not current. While something needs Dan the
/// header carries the age.
private func agedQuietLine(_ data: JarvisFactoryWidgetData, stale: Bool, entry: JarvisWidgetEntry) -> String? {
    guard data.needsYouTotal == 0 else { return nil }
    return asOf(data, stale: stale, entry: entry).flatMap {
        JarvisWidgetPhrase.decisionLine(0, asOf: $0, language: entry.language)
    }
}

/// "Needs you" is decisions only; tests have their own row (#2761).
private func title(_ status: JarvisFactoryWidgetData.Status) -> JarvisWidgetCopy {
    switch status {
    case .running: .running
    case .awaiting: .needsYou
    case .test: .awaitingTest
    case .review: .review
    case .failed: .failed
    case .waiting: .waiting
    }
}

/// The decision colour is only for real decisions, and failures stay red; either zero is grey.
private func dotColour(_ status: JarvisFactoryWidgetData.Status, _ count: Int) -> Color {
    count == 0 && (status == .awaiting || status == .failed)
        ? JarvisWidgetTone.inkFaint : JarvisWidgetPalette.status(status)
}

private func countColour(_ status: JarvisFactoryWidgetData.Status, _ count: Int) -> Color {
    switch status {
    case .awaiting, .test, .failed: count > 0 ? JarvisWidgetPalette.status(status) : JarvisWidgetTone.ink
    case .running, .review, .waiting: JarvisWidgetTone.ink
    }
}

/// With something for Dan the header only names the widget and its age, and the counts line holds the figures; else it
/// keeps the design's counts.
private func factoryHeader(
    _ data: JarvisFactoryWidgetData, stale: Bool, entry: JarvisWidgetEntry
) -> JarvisWidgetHeader {
    let language = entry.language
    let name = JarvisWidgetCopy.softwareFactory.text(language: language)
    guard data.needsYouTotal > 0 else {
        return JarvisWidgetHeader(title: name, trailing: JarvisWidgetPhrase.factoryCounts(data, language: language))
    }
    let short = JarvisWidgetCopy.factory.text(language: language)
    return JarvisWidgetHeader(title: asOf(data, stale: stale, entry: entry).map { "\(short) \u{00b7} \($0)" } ?? name)
}

/// What needs Dan and what waits for a test, each only when it is not zero, then what runs, is in review and failed.
/// Review, then running and failed, give way on a narrow phone.
@ViewBuilder
private func countsLine(_ data: JarvisFactoryWidgetData, language: JarvisAppLanguage) -> some View {
    if data.needsYouTotal > 0 {
        ViewThatFits(in: .horizontal) {
            countsRow(data, [.running, .review, .failed], language: language)
            countsRow(data, [.running, .failed], language: language)
            countsRow(data, [.failed], language: language)
            countsRow(data, [], language: language)
        }
    }
}

private func countsRow(
    _ data: JarvisFactoryWidgetData, _ others: [JarvisFactoryWidgetData.Status], language: JarvisAppLanguage
) -> some View {
    let waiting = [JarvisFactoryWidgetData.Status.awaiting, .test].filter { data.count($0) > 0 }
    return HStack(spacing: 10) {
        ForEach(waiting + others, id: \.self) { status in
            let count = data.count(status)
            JarvisWidgetNeedsYou.count(
                count, title(status).text(language: language),
                dot: dotColour(status, count), number: countColour(status, count)
            )
            .accessibilityIdentifier("widget.factory.count.\(status == .awaiting ? "needsYou" : status.rawValue)")
        }
        Spacer(minLength: 0)
    }
}

/// Status list (small): what needs Dan, what waits for a test and what runs, then the other states on one line.
struct JarvisFactoryStatusWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.factory, language: language, emptyCopy: .emptyFactory) { data, stale in
            VStack(alignment: .leading, spacing: 2) {
                JarvisWidgetHeader(title: JarvisWidgetCopy.factory.text(language: language))
                if let age = asOf(data, stale: stale, entry: entry) {
                    JarvisWidgetAgeLine(text: age)
                }
                ForEach([JarvisFactoryWidgetData.Status.awaiting, .test, .running], id: \.self) { status in
                    let count = data.count(status)
                    row(
                        title(status), count: count,
                        dot: dotColour(status, count), number: countColour(status, count),
                        weight: status == .awaiting ? .semibold : .regular, language: language
                    )
                    .accessibilityIdentifier(
                        "widget.factory.count.\(status == .awaiting ? "needsYou" : status.rawValue)")
                }
                otherStates(data, language: language)
                    .font(JarvisWidgetType.text(11))
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .accessibilityIdentifier("widget.factory.other")
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    private func row(
        _ copy: JarvisWidgetCopy, count: Int, dot: Color, number: Color,
        weight: JarvisWidgetType.Weight = .regular, language: JarvisAppLanguage
    ) -> some View {
        HStack(spacing: 8) {
            Circle().fill(dot).frame(width: 7, height: 7)
                .accessibilityHidden(true)
            Text(copy.text(language: language))
                .font(JarvisWidgetType.text(12, weight))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 2)
            Text("\(count)")
                .font(JarvisWidgetType.text(14, .semibold))
                .foregroundStyle(number)
        }
        .frame(maxHeight: .infinity)
        .accessibilityElement(children: .combine)
    }

    /// "1 review · 2 failed": the states without a row, or "0 failed" when none of them has anything.
    private func otherStates(_ data: JarvisFactoryWidgetData, language: JarvisAppLanguage) -> Text {
        let others: [JarvisFactoryWidgetData.Status] = [.review, .failed, .waiting]
        var shown = others.filter { data.count($0) > 0 }
        if shown.isEmpty { shown = [.failed] }
        var line: Text?
        for status in shown {
            let count = data.count(status)
            let part: Text = Text(verbatim: "\(count) \(title(status).text(language: language).lowercased())")
                .foregroundStyle(status == .failed && count > 0 ? JarvisWidgetTone.critical : JarvisWidgetTone.ink)
            line = line.map { previous in Text("\(previous) \u{00b7} \(part)") } ?? part
        }
        return line ?? Text(verbatim: "")
    }
}

/// Done chart (small): finished tasks in the week and tasks done per day.
struct JarvisFactoryDoneWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.factory, language: language, emptyCopy: .emptyFactory) { data, stale in
            VStack(alignment: .leading, spacing: 6) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.factory.text(language: language),
                    trailing: JarvisWidgetCopy.done.text(language: language)
                )
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("\(data.doneTotal)")
                        .font(JarvisWidgetType.text(30, .semibold))
                        .tracking(-0.6)
                        .foregroundStyle(JarvisWidgetTone.ink)
                    // The done count comes from every task, so only its age applies, not the projects the report read.
                    if let age = JarvisWidgetPhrase.asOf(
                        data.generatedAt, isStale: stale, now: entry.date, language: language
                    ) {
                        Text(age)
                            .font(JarvisWidgetType.text(11.5))
                            .foregroundStyle(JarvisWidgetTone.ink)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                    }
                }
                JarvisWidgetBarChart(
                    values: data.doneLast7Days,
                    labels: JarvisWidgetFormat.dayLetters(endingOn: data.lastDay, language: language),
                    colour: JarvisWidgetTone.factory(.done),
                    accessibilityText: "\(data.doneTotal) \(JarvisWidgetCopy.done.text(language: language)): \(data.doneLast7Days.map(String.init).joined(separator: ", "))"
                )
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }
}

/// A task: a status dot, the title, one line of status text and, where the task allows it, one immediate action.
private struct JarvisFactoryTaskRow: View {
    let task: JarvisFactoryWidgetData.Task
    let language: JarvisAppLanguage
    /// The decision or test the row shows.
    let link: URL?

    /// "Needs you · Expires at 17:47": a task that waits on the user says so before its own line.
    private var stateLine: String {
        let label = JarvisWidgetCopy.awaiting.text(language: language)
        guard task.status == .awaiting, task.detail != label else { return task.detail }
        return "\(label) \u{00b7} \(task.detail)"
    }

    private var lines: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(task.title)
                .font(JarvisWidgetType.text(12.5, .semibold))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
            Text(stateLine)
                .font(JarvisWidgetType.text(11))
                .foregroundStyle(JarvisWidgetTone.ink)
                .lineLimit(1)
        }
        .privacySensitive()
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("widget.factory.task.\(task.id)")
    }

    var body: some View {
        HStack(spacing: 9) {
            Circle().fill(JarvisWidgetPalette.status(task.status)).frame(width: 7, height: 7)
                .accessibilityHidden(true)
            if let link {
                Link(destination: link) { lines }
            } else {
                lines
            }
            Spacer(minLength: 4)
            if let action = task.action { actionButton(action) }
        }
    }

    @ViewBuilder
    private func actionButton(_ action: JarvisFactoryWidgetData.Action) -> some View {
        switch action {
        case .approve:
            Button(intent: ApproveFactoryTaskIntent(targetID: task.id)) { icon(.checkmark, .approve, isPrimary: true) }
                .buttonStyle(.plain)
        case .pause:
            Button(intent: PauseFactoryTaskIntent(targetID: task.id)) { icon(.pauseFill, .pause) }
                .buttonStyle(.plain)
        case .resume:
            Button(intent: ResumeFactoryTaskIntent(targetID: task.id)) { icon(.playFill, .resume) }
                .buttonStyle(.plain)
        case .retry:
            Button(intent: RetryFactoryTaskIntent(targetID: task.id)) { icon(.arrowClockwise, .retry) }
                .buttonStyle(.plain)
        }
    }

    private func icon(_ name: JarvisIconName, _ copy: JarvisWidgetCopy, isPrimary: Bool = false) -> some View {
        JarvisWidgetRoundIcon(icon: name, isPrimary: isPrimary)
            .accessibilityLabel("\(copy.text(language: language)), \(task.title)")
    }
}

/// Medium: the counts in the header and as many tasks as will fit.
struct JarvisFactoryMediumWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.factory, language: language, emptyCopy: .emptyFactory) { data, stale in
            VStack(alignment: .leading, spacing: 8) {
                factoryHeader(data, stale: stale, entry: entry)
                countsLine(data, language: language)
                if data.tasks.isEmpty {
                    Spacer(minLength: 0)
                    Text(JarvisWidgetCopy.noTasks.text(language: language))
                        .font(JarvisWidgetType.text(12))
                        .foregroundStyle(JarvisWidgetTone.ink)
                } else {
                    ViewThatFits(in: .vertical) {
                        taskList(data, limit: 3).fixedSize(horizontal: false, vertical: true)
                        taskList(data, limit: 2).fixedSize(horizontal: false, vertical: true)
                        taskList(data, limit: 1)
                    }
                }
                Spacer(minLength: 0)
                if let line = agedQuietLine(data, stale: stale, entry: entry) {
                    JarvisWidgetFooter(text: line)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }

    private func taskList(_ data: JarvisFactoryWidgetData, limit: Int) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(data.tasks.prefix(limit)) { task in
                JarvisFactoryTaskRow(
                    task: task, language: entry.language,
                    link: JarvisWidgetLink.url(forRow: task, entry: entry))
            }
        }
    }
}

/// Large: the counts and up to five task rows.
struct JarvisFactoryLargeWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.factory, language: language, emptyCopy: .emptyFactory) { data, stale in
            VStack(alignment: .leading, spacing: 10) {
                factoryHeader(data, stale: stale, entry: entry)
                countsLine(data, language: language)
                JarvisWidgetDivider()
                ForEach(data.tasks.prefix(5)) { task in
                    JarvisFactoryTaskRow(
                        task: task, language: language, link: JarvisWidgetLink.url(forRow: task, entry: entry))
                        .frame(maxHeight: .infinity, alignment: .leading)
                }
                if data.tasks.isEmpty {
                    Text(JarvisWidgetCopy.noTasks.text(language: language))
                        .font(JarvisWidgetType.text(12))
                        .foregroundStyle(JarvisWidgetTone.ink)
                }
                if let line = agedQuietLine(data, stale: stale, entry: entry) {
                    Spacer(minLength: 0)
                    JarvisWidgetFooter(text: line)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
    }
}
