import AppIntents
import JarvisCore
import SwiftUI
import WidgetKit

private let statusOrder: [JarvisFactoryWidgetData.Status] = [.running, .awaiting, .review, .failed, .waiting]

/// Six rows do not fit the smallest widget, so beside a test row one empty row gives way.
private func statuses(_ data: JarvisFactoryWidgetData) -> [JarvisFactoryWidgetData.Status] {
    guard data.count(.test) > 0 else { return statusOrder }
    let givesWay: [JarvisFactoryWidgetData.Status] = [.waiting, .review, .failed, .running]
    let empty = givesWay.first { data.count($0) == 0 }
    let withTests: [JarvisFactoryWidgetData.Status] = [.running, .awaiting, .test, .review, .failed, .waiting]
    return withTests.filter { $0 != empty }
}

/// "As of 12:00" once the figures are not current.
private func asOf(_ data: JarvisFactoryWidgetData, stale: Bool, entry: JarvisWidgetEntry) -> String? {
    JarvisWidgetPhrase.asOf(data.generatedAt, isStale: stale, now: entry.date, language: entry.language)
}

/// "0 need you · As of 12:00" under the task rows once the figures are not current. While they are, the rows say it.
private func agedDecisionLine(_ data: JarvisFactoryWidgetData, stale: Bool, entry: JarvisWidgetEntry) -> String? {
    asOf(data, stale: stale, entry: entry).flatMap {
        JarvisWidgetPhrase.decisionLine(
            data.count(.awaiting), tests: data.count(.test), asOf: $0, language: entry.language
        )
    }
}

/// Beside a test row "Needs you" is named "Decisions", so the two do not read as the same thing.
private func title(_ status: JarvisFactoryWidgetData.Status, in data: JarvisFactoryWidgetData) -> JarvisWidgetCopy {
    switch status {
    case .running: .running
    case .awaiting: data.count(.test) > 0 ? .decisionsTitle : .awaiting
    case .test: .toTest
    case .review: .review
    case .failed: .failed
    case .waiting: .waiting
    }
}

private func countColour(_ status: JarvisFactoryWidgetData.Status, _ count: Int) -> Color {
    switch status {
    case .awaiting, .test, .failed: count > 0 ? JarvisWidgetPalette.status(status) : JarvisWidgetTone.ink
    case .running, .review, .waiting: JarvisWidgetTone.ink
    }
}

/// Status list (small): one row per status with a dot, label and count.
struct JarvisFactoryStatusWidgetView: View {
    let entry: JarvisWidgetEntry

    var body: some View {
        let language = entry.language
        JarvisWidgetStateView(state: entry.factory, language: language, emptyCopy: .emptyFactory) { data, stale in
            // The rows spread over the height; the small gap lets all five fit the smallest widget.
            VStack(alignment: .leading, spacing: statuses(data).count > 5 ? 0 : 2) {
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.factory.text(language: language),
                    trailing: asOf(data, stale: stale, entry: entry)
                )
                ForEach(statuses(data), id: \.self) { status in
                    HStack(spacing: 8) {
                        Circle().fill(JarvisWidgetPalette.status(status)).frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        Text(title(status, in: data).text(language: language))
                            .font(JarvisWidgetType.text(12))
                            .foregroundStyle(JarvisWidgetTone.ink)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Spacer(minLength: 2)
                        Text("\(data.count(status))")
                            .font(JarvisWidgetType.text(14, .semibold))
                            .foregroundStyle(countColour(status, data.count(status)))
                    }
                    .frame(maxHeight: .infinity)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("widget.factory.count.\(status.rawValue)")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .jarvisWidgetStaleAppearance(stale)
        }
        .jarvisWidgetSurface()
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
                    if let age = asOf(data, stale: stale, entry: entry) {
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

    /// "Needs you · Expires at 17:47": a task that waits on the user says so before its own line.
    private var stateLine: String {
        let label = JarvisWidgetCopy.awaiting.text(language: language)
        guard task.status == .awaiting, task.detail != label else { return task.detail }
        return "\(label) \u{00b7} \(task.detail)"
    }

    var body: some View {
        HStack(spacing: 9) {
            Circle().fill(JarvisWidgetPalette.status(task.status)).frame(width: 7, height: 7)
                .accessibilityHidden(true)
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
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.softwareFactory.text(language: language),
                    trailing: JarvisWidgetPhrase.factoryCounts(data, language: language)
                )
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
                if let line = agedDecisionLine(data, stale: stale, entry: entry) {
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
                JarvisFactoryTaskRow(task: task, language: entry.language)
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
                JarvisWidgetHeader(
                    title: JarvisWidgetCopy.softwareFactory.text(language: language),
                    trailing: JarvisWidgetPhrase.factoryCounts(data, language: language)
                )
                JarvisWidgetDivider()
                ForEach(data.tasks.prefix(5)) { task in
                    JarvisFactoryTaskRow(task: task, language: language)
                        .frame(maxHeight: .infinity, alignment: .leading)
                }
                if data.tasks.isEmpty {
                    Text(JarvisWidgetCopy.noTasks.text(language: language))
                        .font(JarvisWidgetType.text(12))
                        .foregroundStyle(JarvisWidgetTone.ink)
                }
                if let line = agedDecisionLine(data, stale: stale, entry: entry) {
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
