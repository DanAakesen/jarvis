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
        GeometryReader { proxy in
            let width = min(193, proxy.size.width)
            let height = width * 82 / 193
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .large) {
                    if kind == nil { Text("Synthetic data").font(.caption).foregroundStyle(JarvisTextTone.secondary.style) }
                    if kind == nil || kind == "nutrition" {
                        WatchNutritionComplicationView(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "protein-left" {
                        WatchProteinLeftComplicationView(entry: entry).frame(width: 48, height: 48)
                    }
                    if kind == nil || kind == "home" {
                        WatchHomeComplicationView(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "tasks" {
                        WatchTasksComplicationView(entry: entry).frame(width: width, height: height)
                    }
                    if kind == nil || kind == "body-fat" {
                        WatchBodyFatComplicationView(entry: entry).frame(width: width, height: height)
                    }
                }
            }
        }.navigationTitle("Fixture previews")
    }
}
#endif
