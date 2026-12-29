import JarvisCore
import SwiftUI

/// How old the saved snapshot is, in words (#2389: the system's relative style printed "Saved 2sec" on the Watch).
struct WatchSnapshotAge: View {
    let date: Date
    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            Text(Self.text(saved: date, now: context.date))
                .watchType(.small).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
        }
    }

    static func text(saved: Date, now: Date) -> String {
        let age = now.timeIntervalSince(saved)
        if age < 60 { return "Saved just now" }
        if age < 3600 { return "Saved \(Int(age / 60)) min ago" }
        if Calendar.current.isDate(saved, inSameDayAs: now) {
            return "Saved at \(saved.formatted(date: .omitted, time: .shortened))"
        }
        return "Saved \(saved.formatted(.dateTime.day().month(.abbreviated)))"
    }
}

enum WatchBodyFatSummary {
    static func trend(_ points: [WatchBodyFatPoint]) -> String {
        guard points.count > 1, let first = points.first, let last = points.last else { return "One measurement" }
        let change = last.percent - first.percent
        if abs(change) < 0.05 { return "Unchanged across \(points.count) measurements" }
        return "\(change > 0 ? "+" : "−")\(abs(change).formatted(.number.precision(.fractionLength(1)))) percentage points across \(points.count) measurements"
    }
}

#if DEBUG
struct WatchComplicationPreviewView: View {
    @EnvironmentObject private var connection: WatchConnection
    private var kind: String? {
        ProcessInfo.processInfo.arguments.first { $0.hasPrefix("--watch-complication=") }?
            .replacingOccurrences(of: "--watch-complication=", with: "")
    }
    var body: some View {
        let entry = WatchEntry(date: Date(), health: connection.snapshot, dashboard: connection.dashboard,
                               battery: WatchBatteryReading(level: 0.81, isCharging: false, measuredAt: Date()))
        let section = connection.dashboard?.homeBriefing?.section ?? .init()
        GeometryReader { proxy in
            let width = min(193, proxy.size.width)
            let height = width * 82 / 193
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .large) {
                    if kind == nil { Text("Synthetic data").font(.caption).foregroundStyle(JarvisTextTone.secondary.style) }
                    if kind == nil || kind == "round" {
                        HStack(spacing: 8) {
                            WatchDateGlance(entry: entry).watchRound()
                            WatchTaskRingGlance(entry: entry).watchRound()
                            WatchDictateGlance().watchRound()
                        }
                        HStack(spacing: 8) {
                            WatchBodyGlance(entry: entry, metric: .weight).watchRound()
                            WatchBodyGlance(entry: entry, metric: .fat).watchRound()
                            WatchBodyGlance(entry: entry, metric: .lean).watchRound()
                        }
                    }
                    if kind == nil || kind == "today" {
                        WatchTodayGlance(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "briefing" {
                        WatchBriefingCard(slide: .at(entry.date, section: section, rotation: nil))
                            .frame(width: width, height: height)
                    }
                    if kind == nil || kind == "next-task" {
                        WatchNextTaskCardView(card: .init(tasks: connection.dashboard?.todayTasks?.tasks, queue: []),
                                              openCount: entry.taskRing?.left)
                            .frame(width: width, height: height)
                    }
                    if kind == nil || kind == "health-card" {
                        WatchHealthCard(entry: entry).frame(width: width, height: height)
                    }
                }
            }
        }.navigationTitle("Fixture previews")
    }
}

private extension View {
    func watchRound() -> some View {
        frame(width: WatchDesignMetrics.roundButton, height: WatchDesignMetrics.roundButton).clipShape(Circle())
    }
}
#endif
