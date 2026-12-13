import Charts
import HealthKit
import JarvisCore
import SwiftUI

struct JarvisTrainingTotals: View {
    let count: String
    let calories: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .top))
        layout {
            JarvisHealthHeroStat(value: count, title: "Workouts", tint: JarvisPalette.shared.primaryColor)
            JarvisHealthHeroStat(value: calories, title: "Workout active kcal", tint: JarvisPalette.shared.secondaryColor)
        }
    }
}

struct JarvisTrainingSession: View {
    private static let heartRateChartHeight: CGFloat = 110

    let rows: [[String: JSONValue]]
    let name: ([String: JSONValue]) -> String
    let language: JarvisAppLanguage
    let client: JarvisHealthClient?
    let supportsSamples: Bool
    @State private var selection: String?
    @State private var reading: Reading?
    @State private var failed = false
    @State private var attempt = 0

    private struct Sample: Identifiable {
        let date: Date
        let low: Double
        let high: Double
        var id: Date { date }
    }
    private struct Reading {
        var samples: [Sample] = []
        var average: Double?
    }

    private func key(_ row: [String: JSONValue]) -> String {
        row["id"]?.stringValue ?? [row["start_at"]?.stringValue ?? "", name(row)].joined(separator: "|")
    }

    private func sessionTitle(_ row: [String: JSONValue]) -> String {
        guard rows.count > 1, let raw = row["start_at"]?.stringValue, let date = Self.instant(raw) else { return name(row) }
        return name(row) + " · " + date.formatted(.dateTime.hour().minute().locale(language.locale))
    }

    var body: some View {
        if let row = rows.first(where: { key($0) == selection }) ?? rows.first {
            VStack(alignment: .leading, spacing: 8) {
                if rows.count > 1 {
                    JarvisMenuButton(title: "Select workout", systemImage: "chevron.down", identifier: "health.training.session", text: sessionTitle(row)) {
                        ForEach(rows.indices, id: \.self) { index in
                            Button(sessionTitle(rows[index])) { selection = key(rows[index]) }
                        }
                    }
                } else { Text(sessionTitle(row)).font(JarvisFont.font(.bodySmall, weight: .medium)) }
                HStack {
                    Text("Heart rate").font(JarvisFont.font(.heading))
                    Spacer()
                    if let average = row["avg_heart_rate"]?.numberValue ?? reading?.average {
                        Text("\(average.formatted(.number.precision(.fractionLength(0)))) BPM avg")
                            .font(JarvisFont.font(.bodySmall)).monospacedDigit()
                    }
                }
                if let reading {
                    if !reading.samples.isEmpty {
                        Chart(reading.samples) { sample in
                            if sample.low == sample.high {
                                PointMark(x: .value("Time", sample.date), y: .value("BPM", sample.low))
                                    .symbolSize(10)
                            } else {
                                RuleMark(x: .value("Time", sample.date), yStart: .value("Low BPM", sample.low),
                                         yEnd: .value("High BPM", sample.high))
                                    .lineStyle(StrokeStyle(lineWidth: 3, lineCap: .round))
                            }
                        }
                        .foregroundStyle(JarvisPalette.shared.secondaryColor)
                        .chartYScale(domain: .automatic(includesZero: false))
                        .chartXAxis { AxisMarks(values: .automatic(desiredCount: 3)) { AxisValueLabel(format: .dateTime.hour().minute()) } }
                        .frame(height: Self.heartRateChartHeight)
                        .accessibilityLabel("Workout heart rate in beats per minute")
                    } else if failed {
                        JarvisLabelledButton(title: "Retry heart rate", systemImage: "arrow.clockwise", isCompact: true) { attempt += 1 }
                    } else if row["avg_heart_rate"]?.numberValue == nil && reading.average == nil {
                        Text("Heart rate unavailable").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                    }
                } else { JarvisLoadingView(size: .inline) }
            }
            .task(id: [key(row), row["healthkit_id"]?.stringValue ?? "", String(attempt)].joined(separator: "|")) {
                await load(row)
            }
        }
    }

    private static func instant(_ raw: String) -> Date? {
        (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw))
            ?? (try? Date.ISO8601FormatStyle().parse(raw))
    }

    // Keep measured extrema in each time bucket. An empty interval has no mark.
    private static func compact(_ samples: [Sample]) -> [Sample] {
        guard let first = samples.map(\.date).min(), let last = samples.map(\.date).max() else { return [] }
        let width = max(60, ceil(last.timeIntervalSince(first) / 48))
        let groups = Dictionary(grouping: samples) { Int($0.date.timeIntervalSince(first) / width) }
        return groups.keys.sorted().compactMap { key in
            guard let points = groups[key], let low = points.map(\.low).min(), let high = points.map(\.high).max(),
                  let date = points.map(\.date).min() else { return nil }
            return Sample(date: date, low: low, high: high)
        }
    }

    @MainActor private func load(_ row: [String: JSONValue]) async {
        reading = nil
        failed = false
        var result = Reading()
        var readFailed = false
        if let raw = row["healthkit_id"]?.stringValue, let uuid = UUID(uuidString: raw), HKHealthStore.isHealthDataAvailable() {
            do { result = try await Self.deviceReading(uuid) } catch { readFailed = true }
        }
        if result.samples.isEmpty, supportsSamples, row["device_only"]?.booleanValue != true,
           let id = row["id"]?.stringValue, let client, !Task.isCancelled {
            do {
                let query = try JarvisHealthQuery(source: .heartRate, metric: "heart_rate_data", workoutId: id, limit: 500)
                let response = try await client.queryAll(query)
                var weightedSum = 0.0
                var weight = 0.0
                var completeAverage = !response.coverage.hasMore
                let samples = response.items.compactMap { point -> Sample? in
                    guard let raw = point["sample_minute"]?.stringValue, let date = Self.instant(raw),
                          let unit = point["unit"]?.stringValue?.lowercased(), ["bpm", "count/min", "beats/min"].contains(unit) else { return nil }
                    let mean = point["avg_value"]?.numberValue
                    guard let low = point["min_value"]?.numberValue ?? mean,
                          let high = point["max_value"]?.numberValue ?? mean, high >= low else { return nil }
                    if let mean, let count = point["sample_count"]?.numberValue, count > 0 {
                        weightedSum += mean * count
                        weight += count
                    } else { completeAverage = false }
                    return Sample(date: date, low: low, high: high)
                }
                if result.average == nil, completeAverage, weight > 0 { result.average = weightedSum / weight }
                result.samples = Self.compact(samples)
                readFailed = false
            } catch { readFailed = true }
        }
        guard !Task.isCancelled else { return }
        reading = result
        failed = readFailed
    }

    private static func deviceReading(_ id: UUID) async throws -> Reading {
        let store = HKHealthStore()
        let workouts = HKSampleQueryDescriptor(predicates: [.workout(HKQuery.predicateForObject(with: id))], sortDescriptors: [], limit: 1)
        guard let workout = try await workouts.result(for: store).first else { return Reading() }
        let type = HKQuantityType(.heartRate)
        let unit = HKUnit.count().unitDivided(by: .minute())
        let average = workout.statistics(for: type)?.averageQuantity()?.doubleValue(for: unit)
        let query = HKSampleQueryDescriptor(predicates: [.quantitySample(type: type, predicate: HKQuery.predicateForObjects(from: workout))],
                                            sortDescriptors: [SortDescriptor(\.startDate)])
        let samples = try await query.result(for: store).compactMap { point -> Sample? in
            guard point.startDate >= workout.startDate, point.startDate <= workout.endDate else { return nil }
            let bpm = point.quantity.doubleValue(for: unit)
            return Sample(date: point.startDate, low: bpm, high: bpm)
        }
        let sampleAverage = samples.isEmpty ? nil : samples.reduce(0.0) { $0 + $1.low } / Double(samples.count)
        return Reading(samples: compact(samples), average: average ?? sampleAverage)
    }
}
