import JarvisCore
import SwiftUI

struct WatchSnapshotAge: View {
    let date: Date
    var body: some View {
        (Text("Saved") + Text(" ") + Text(date, style: .relative))
            .watchType(.small).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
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
        let entry = WatchEntry(date: Date(), health: connection.snapshot, dashboard: connection.dashboard)
        let upNext = WatchUpNextEntry(date: Date(), event: connection.dashboard?.agenda?.first, agendaKnown: connection.dashboard?.agenda != nil)
        GeometryReader { proxy in
            let width = min(193, proxy.size.width)
            let height = width * 82 / 193
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .large) {
                    if kind == nil { Text("Synthetic data").font(.caption).foregroundStyle(JarvisTextTone.secondary.style) }
                    if kind == nil || kind == "up-next" {
                        WatchUpNextGlance(entry: upNext).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "steps" {
                        WatchStepsGlance(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "nutrition" {
                        WatchNutritionGlance(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "home" {
                        WatchHomeGlance(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "tasks" {
                        WatchTasksGlance(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "body-fat" {
                        WatchBodyFatGlance(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "round" {
                        HStack(spacing: 8) {
                            WatchTasksTodayGlance(entry: entry).frame(width: 52, height: 52)
                            WatchActiveEnergyGlance(entry: entry).frame(width: 52, height: 52)
                            WatchProteinLeftGlance(entry: entry).frame(width: 52, height: 52)
                            WatchActionGlance(icon: .micFill, label: "Dictate a message").frame(width: 52, height: 52)
                            WatchActionGlance(icon: .dumbbell, label: "Log a lift").frame(width: 52, height: 52)
                        }
                    }
                }
            }
        }.navigationTitle("Fixture previews")
    }
}
#endif
