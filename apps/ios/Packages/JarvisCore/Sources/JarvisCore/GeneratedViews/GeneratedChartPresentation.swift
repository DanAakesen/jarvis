import Foundation

/// Structured unit metadata parsed strictly from an explicit parenthesized unit suffix in a chart series name
/// (such as `"Temperature (°C)"` or `"Rain (mm)"`). Never infers units from chart titles or prose.
public struct GeneratedChartSeriesUnit: Equatable, Sendable {
    public let baseName: String
    public let unit: String?

    public var isTemperature: Bool {
        unit == "°C" || unit == "°F"
    }

    public static func parse(seriesName: String) -> GeneratedChartSeriesUnit {
        let trimmed = seriesName.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "°C" || trimmed == "°F" {
            return .init(baseName: trimmed, unit: trimmed)
        }
        guard trimmed.hasSuffix(")"),
              let open = trimmed.lastIndex(of: "("),
              open < trimmed.index(before: trimmed.endIndex) else {
            return .init(baseName: trimmed, unit: nil)
        }
        let inside = trimmed[trimmed.index(after: open)..<trimmed.index(before: trimmed.endIndex)]
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !inside.isEmpty, !inside.contains("("), !inside.contains(")") else {
            return .init(baseName: trimmed, unit: nil)
        }
        let base = trimmed[..<open].trimmingCharacters(in: .whitespacesAndNewlines)
        return .init(baseName: base.isEmpty ? trimmed : base, unit: inside)
    }

    public static func formatValue(_ value: Double, unit: String?, locale: Locale) -> String {
        let normalized = abs(value) < 0.0005 ? 0 : value
        if unit == "°C" || unit == "°F", let unit {
            let number = normalized.formatted(.number.precision(.fractionLength(0...1)).locale(locale))
            return "\(number)\(unit)"
        }
        if unit == "%" {
            let number = normalized.formatted(.number.precision(.fractionLength(0...1)).locale(locale))
            return "\(number)%"
        }
        let number = normalized.formatted(.number.precision(.fractionLength(0...2)).locale(locale))
        if let unit, !unit.isEmpty {
            return "\(number) \(unit)"
        }
        return number
    }
}

/// Nice y-axis ticks and domain bounds with top headroom so the highest tick label never collides with a header.
public struct GeneratedChartYAxis: Equatable, Sendable {
    public let range: ClosedRange<Double>
    public let ticks: [Double]
    public let step: Double

    public static func compute(values: [Double], includeZero: Bool) -> GeneratedChartYAxis {
        var finite = values.filter(\.isFinite)
        if includeZero { finite.append(0) }
        guard var minimum = finite.min(), var maximum = finite.max() else {
            return .init(range: 0...1.15, ticks: [0, 0.5, 1], step: 0.5)
        }
        if minimum == maximum {
            let pad = max(abs(minimum) * 0.1, 1)
            minimum -= pad
            maximum += pad
        }
        let span = maximum - minimum
        let rawStep = span / 4
        let magnitude = pow(10, floor(log10(rawStep)))
        let normalized = rawStep / magnitude
        let step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude
        let tickMin = floor(minimum / step) * step
        let tickMax = ceil(maximum / step) * step
        var ticks: [Double] = []
        var cursor = tickMin
        let epsilon = step * 0.001
        while cursor <= tickMax + epsilon && ticks.count < 8 {
            ticks.append(abs(cursor) < epsilon ? 0 : cursor)
            cursor += step
        }
        if ticks.count < 2 {
            ticks = [tickMin, tickMin + step]
        }
        let topHeadroom = step * 0.35
        let bottomPadding = includeZero && minimum >= 0 ? 0 : step * 0.12
        let lower = includeZero && minimum >= 0 ? min(tickMin, 0) : (tickMin - bottomPadding)
        let upper = max(tickMax, maximum) + topHeadroom
        return .init(range: lower...upper, ticks: ticks, step: step)
    }

    /// Returns a thinned subset of `ticks` whose vertical spacing inside `availableHeight` keeps at least
    /// `minimumGap` points between adjacent labels at `scaledMicroFontSize`, preserving the lowest and highest ticks.
    public func fittedTicks(
        availableHeight: Double,
        scaledMicroFontSize: Double,
        minimumGap: Double = 4
    ) -> [Double] {
        guard ticks.count > 2 else { return ticks }
        guard availableHeight.isFinite, availableHeight > 0,
              scaledMicroFontSize.isFinite, scaledMicroFontSize > 0 else {
            return [ticks[0], ticks[ticks.count - 1]]
        }
        let safeGap = minimumGap.isFinite && minimumGap >= 0 ? minimumGap : 4
        let labelHeight = ceil(scaledMicroFontSize * 1.3)
        // Reserve bottom x-axis label height and top headroom out of the chart height before budgeting y-axis ticks.
        let usableVertical = max(0, availableHeight - labelHeight - 10)
        let slot = labelHeight + safeGap
        guard usableVertical > 0, slot.isFinite, slot > 0 else {
            return [ticks[0], ticks[ticks.count - 1]]
        }
        let stepPixels: Double
        let domainSpan = range.upperBound - range.lowerBound
        let tickSpan = ticks[ticks.count - 1] - ticks[0]
        let effectiveSpan = domainSpan.isFinite && domainSpan > tickSpan ? domainSpan : tickSpan
        if effectiveSpan.isFinite, effectiveSpan > 0, step.isFinite, step > 0 {
            stepPixels = (step / effectiveSpan) * usableVertical
        } else {
            stepPixels = usableVertical / Double(ticks.count - 1)
        }
        let rawRatio = stepPixels > 0 ? ceil(slot / stepPixels) : Double(ticks.count)
        let boundedStep = min(max(rawRatio.isFinite ? rawRatio : Double(ticks.count), 1), Double(ticks.count))
        let minIndexStep = Int(boundedStep)
        guard minIndexStep > 1 else { return ticks }
        var keptIndices: [Int] = [0]
        var index = minIndexStep
        while index < ticks.count - 1 {
            if (ticks.count - 1) - index >= minIndexStep {
                keptIndices.append(index)
            }
            index += minIndexStep
        }
        keptIndices.append(ticks.count - 1)
        return keptIndices.map { ticks[$0] }
    }
}

/// Structured hourly temperature series derived solely from explicit temperature degree units and hourly `x`
/// coordinates. Never uses title heuristics, prose scraping, invented values, or hardcoded locales.
public struct GeneratedHourlyTemperatureChart: Equatable, Sendable {
    public enum Phase: Equatable, Sendable {
        case past
        case current
        case future
        case neutral
    }

    public struct Point: Identifiable, Equatable, Sendable {
        public let index: Int
        public let hour: Int
        public let timeLabel: String
        public let value: Double
        public let phase: Phase
        public let timestamp: Date?
        public let localDateKey: String?

        public var id: Int { index }
    }

    public let seriesName: String
    public let unit: String
    public let points: [Point]
    /// Reliably identified current hour ONLY when points carry an explicit date and timezone offset matching `now`.
    public let currentPoint: Point?
    public let low: Point
    public let high: Point
    public let yAxis: GeneratedChartYAxis

    /// True when the series spans a full local day (24 hourly points or 00:00 through 23:00).
    public var isFullDay: Bool {
        points.count >= 24 || (points.first?.hour == 0 && points.last?.hour == 23)
    }

    /// Freezing reference line (`0°C` or `32°F`) only when strictly inside the chart's vertical range.
    public var freezingReference: Double? {
        let reference: Double = unit == "°F" ? 32 : 0
        guard yAxis.range.lowerBound < reference && yAxis.range.upperBound > reference else { return nil }
        return reference
    }

    public func xTickIndices(maxLabels: Int) -> [Int] {
        let count = points.count
        guard count > 1 else { return count == 1 ? [0] : [] }
        let clampedMax = max(2, min(count, maxLabels))
        if count == 24, points.first?.hour == 0, points.last?.hour == 23 {
            if clampedMax >= 5 { return [0, 6, 12, 18, 23] }
            if clampedMax == 4 { return [0, 8, 16, 23] }
            if clampedMax == 3 { return [0, 12, 23] }
            return [0, 23]
        }
        var indices: [Int] = []
        for slot in 0..<clampedMax {
            let candidate = Int((Double(slot) * Double(count - 1) / Double(clampedMax - 1)).rounded())
            if indices.last != candidate {
                indices.append(candidate)
            }
        }
        if indices.last != count - 1 {
            indices[indices.count - 1] = count - 1
        }
        return indices
    }

    /// Estimated horizontal width of the leading y-axis temperature gutter (longest formatted tick including minus
    /// signs plus axis padding) so x-axis tick budgeting uses only the usable plot width.
    public func estimatedLeadingAxisWidth(
        scaledMicroFontSize: Double,
        locale: Locale = .current
    ) -> Double {
        guard scaledMicroFontSize.isFinite, scaledMicroFontSize > 0 else { return 0 }
        let maxChars = yAxis.ticks
            .map { format($0, locale: locale).count }
            .max() ?? 4
        let glyphWidth = scaledMicroFontSize * 0.62
        return ceil(Double(max(maxChars, 2)) * glyphWidth + 12)
    }

    /// Returns a chart height that keeps the inner plot readable when Accessibility Dynamic Type enlarges axis tick
    /// labels while preserving `baseHeight` unchanged at standard sizes and avoiding vertical overflow on compact
    /// stages.
    public static func plotHeight(
        baseHeight: Double,
        scaledMicroFontSize: Double,
        scalingThreshold: Double = 16,
        maximumExtraHeight: Double = 24
    ) -> Double {
        let safeBase = baseHeight.isFinite && baseHeight > 0 ? baseHeight : 168
        guard scaledMicroFontSize.isFinite, scaledMicroFontSize > 0,
              scalingThreshold.isFinite, scalingThreshold > 0 else {
            return safeBase
        }
        let safeMaxExtra = maximumExtraHeight.isFinite && maximumExtraHeight >= 0 ? maximumExtraHeight : 24
        let extra = max(0, scaledMicroFontSize - scalingThreshold) * 0.75
        return safeBase + min(safeMaxExtra, ceil(extra))
    }

    /// Computes non-overlapping x-axis tick indices for `availableWidth` minus `leadingAxisWidth` using the Dynamic
    /// Type–scaled label slot width so large text sizes thin out cleanly (for example `00:00`, `12:00`, `23:00` or
    /// `00:00`, `23:00`) instead of colliding horizontally. Guards non-finite, non-positive and overflowing inputs.
    public func xTickIndices(
        availableWidth: Double,
        scaledLabelWidth: Double,
        baseLabelWidth: Double = 58,
        leadingAxisWidth: Double = 0
    ) -> [Int] {
        let safeBase = baseLabelWidth.isFinite && baseLabelWidth > 0 ? baseLabelWidth : 58
        let safeScaled = scaledLabelWidth.isFinite && scaledLabelWidth > 0 ? scaledLabelWidth : safeBase
        let safeLeading = leadingAxisWidth.isFinite && leadingAxisWidth > 0 ? leadingAxisWidth : 0
        let usableWidth = availableWidth.isFinite ? max(0, availableWidth - safeLeading) : 0
        let slot = max(safeBase, safeScaled * 0.85)
        guard usableWidth > 0, slot.isFinite, slot > 0 else {
            return xTickIndices(maxLabels: 2)
        }
        let rawBudget = floor(usableWidth / slot)
        let maxPossible = Double(max(2, points.count))
        let boundedBudget = min(max(rawBudget.isFinite ? rawBudget : 2, 2), maxPossible)
        return xTickIndices(maxLabels: Int(boundedBudget))
    }

    public func format(_ value: Double, locale: Locale) -> String {
        GeneratedChartSeriesUnit.formatValue(value, unit: unit, locale: locale)
    }

    public static func analyze(data: GeneratedChartData, now: Date = Date()) -> GeneratedHourlyTemperatureChart? {
        guard data.kind == .line || data.kind == .area,
              data.series.count == 1,
              let series = data.series.first,
              series.points.count >= 3 else {
            return nil
        }
        let unitInfo = GeneratedChartSeriesUnit.parse(seriesName: series.name)
        guard unitInfo.isTemperature, let unit = unitInfo.unit else { return nil }

        var parsed: [ParsedHour] = []
        parsed.reserveCapacity(series.points.count)
        for point in series.points {
            guard point.y.isFinite, case .string(let rawX) = point.x,
                  let hour = ParsedHour.parse(rawX) else {
                return nil
            }
            parsed.append(hour)
        }
        guard isMonotonicHourly(parsed) else { return nil }

        let currentIndex = resolveCurrentIndex(parsed: parsed, now: now)
        let points: [Point] = zip(parsed.indices, parsed).map { index, hour in
            let phase: Phase
            if let currentIndex {
                if index < currentIndex { phase = .past }
                else if index == currentIndex { phase = .current }
                else { phase = .future }
            } else {
                phase = .neutral
            }
            return Point(
                index: index,
                hour: hour.hour,
                timeLabel: hour.label,
                value: series.points[index].y,
                phase: phase,
                timestamp: hour.timestamp,
                localDateKey: hour.localDateKey
            )
        }
        guard let low = points.min(by: { $0.value < $1.value }),
              let high = points.max(by: { $0.value < $1.value }) else {
            return nil
        }
        let yAxis = GeneratedChartYAxis.compute(values: points.map(\.value), includeZero: false)
        return GeneratedHourlyTemperatureChart(
            seriesName: series.name,
            unit: unit,
            points: points,
            currentPoint: currentIndex.map { points[$0] },
            low: low,
            high: high,
            yAxis: yAxis
        )
    }

    private struct ParsedHour {
        let hour: Int
        let label: String
        let localDateKey: String?
        let timestamp: Date?
        let offsetSeconds: Int?

        static func parse(_ raw: String) -> ParsedHour? {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if let clock = parseClock(trimmed) { return clock }
            return parseISO8601(trimmed)
        }

        private static func parseClock(_ value: String) -> ParsedHour? {
            let parts = value.split(separator: ":", omittingEmptySubsequences: false)
            guard parts.count == 2,
                  parts[0].count == 1 || parts[0].count == 2,
                  parts[1] == "00",
                  parts[0].allSatisfy(\.isASCII), parts[0].allSatisfy(\.isNumber),
                  let hour = Int(parts[0]), (0...23).contains(hour) else {
                return nil
            }
            let label = hour < 10 ? "0\(hour):00" : "\(hour):00"
            return ParsedHour(hour: hour, label: label, localDateKey: nil, timestamp: nil, offsetSeconds: nil)
        }

        private static func parseISO8601(_ value: String) -> ParsedHour? {
            // Expected: YYYY-MM-DDTHH:00[:00[.fff]][Z|+HH:MM|-HH:MM|+HHMM|-HHMM]
            guard value.count >= 16 else { return nil }
            let chars = Array(value)
            guard chars[4] == "-", chars[7] == "-", (chars[10] == "T" || chars[10] == "t"),
                  chars[13] == ":" else {
                return nil
            }
            guard let year = asciiInt(chars[0..<4]),
                  let month = asciiInt(chars[5..<7]), (1...12).contains(month),
                  let day = asciiInt(chars[8..<10]), (1...31).contains(day),
                  let hour = asciiInt(chars[11..<13]), (0...23).contains(hour),
                  let minute = asciiInt(chars[14..<16]), minute == 0 else {
                return nil
            }
            var cursor = 16
            var second = 0
            if cursor < chars.count && chars[cursor] == ":" {
                guard cursor + 3 <= chars.count,
                      let parsedSecond = asciiInt(chars[(cursor + 1)..<(cursor + 3)]),
                      parsedSecond == 0 else {
                    return nil
                }
                second = parsedSecond
                cursor += 3
                if cursor < chars.count && chars[cursor] == "." {
                    cursor += 1
                    let fracStart = cursor
                    while cursor < chars.count && chars[cursor].isASCII && chars[cursor].isNumber {
                        cursor += 1
                    }
                    guard cursor > fracStart else { return nil }
                }
            }
            var offsetSeconds: Int?
            if cursor < chars.count {
                let tail = chars[cursor...]
                if tail.count == 1 && (tail.first == "Z" || tail.first == "z") {
                    offsetSeconds = 0
                } else if let signChar = tail.first, signChar == "+" || signChar == "-" {
                    let sign = signChar == "+" ? 1 : -1
                    let rest = Array(tail.dropFirst())
                    if rest.count == 5, rest[2] == ":",
                       let offH = asciiInt(rest[0..<2]), (0...23).contains(offH),
                       let offM = asciiInt(rest[3..<5]), (0...59).contains(offM) {
                        offsetSeconds = sign * (offH * 3600 + offM * 60)
                    } else if rest.count == 4,
                              let offH = asciiInt(rest[0..<2]), (0...23).contains(offH),
                              let offM = asciiInt(rest[2..<4]), (0...59).contains(offM) {
                        offsetSeconds = sign * (offH * 3600 + offM * 60)
                    } else {
                        return nil
                    }
                } else {
                    return nil
                }
            }

            var calendar = Calendar(identifier: .gregorian)
            let zone = TimeZone(secondsFromGMT: offsetSeconds ?? 0) ?? TimeZone(secondsFromGMT: 0)!
            calendar.timeZone = zone
            var components = DateComponents()
            components.year = year
            components.month = month
            components.day = day
            components.hour = hour
            components.minute = minute
            components.second = second
            guard let date = calendar.date(from: components),
                  calendar.component(.year, from: date) == year,
                  calendar.component(.month, from: date) == month,
                  calendar.component(.day, from: date) == day else {
                return nil
            }
            let dateKey = String(chars[0..<10])
            let label = hour < 10 ? "0\(hour):00" : "\(hour):00"
            return ParsedHour(
                hour: hour,
                label: label,
                localDateKey: dateKey,
                timestamp: offsetSeconds != nil ? date : nil,
                offsetSeconds: offsetSeconds
            )
        }

        private static func asciiInt(_ slice: ArraySlice<Character>) -> Int? {
            guard !slice.isEmpty, slice.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
            return Int(String(slice))
        }
    }

    private static func isMonotonicHourly(_ parsed: [ParsedHour]) -> Bool {
        if parsed.allSatisfy({ $0.timestamp != nil }) {
            for index in 1..<parsed.count {
                guard let prev = parsed[index - 1].timestamp, let curr = parsed[index].timestamp,
                      curr > prev else { return false }
            }
            return true
        }
        if parsed.allSatisfy({ $0.localDateKey != nil }) {
            for index in 1..<parsed.count {
                let prev = parsed[index - 1], curr = parsed[index]
                guard let prevKey = prev.localDateKey, let currKey = curr.localDateKey else { return false }
                if currKey < prevKey { return false }
                if currKey == prevKey && curr.hour <= prev.hour { return false }
            }
            return true
        }
        // Bare clock hours: either strictly increasing within one day, or consecutive hourly steps across midnight.
        guard parsed.allSatisfy({ $0.localDateKey == nil }) else { return false }
        let strictlyIncreasing = (1..<parsed.count).allSatisfy { parsed[$0].hour > parsed[$0 - 1].hour }
        if strictlyIncreasing { return true }
        guard parsed.count <= 24 else { return false }
        return (1..<parsed.count).allSatisfy { (parsed[$0 - 1].hour + 1) % 24 == parsed[$0].hour }
    }

    private static func resolveCurrentIndex(parsed: [ParsedHour], now: Date) -> Int? {
        guard let first = parsed.first, let last = parsed.last,
              let firstTimestamp = first.timestamp, let lastTimestamp = last.timestamp,
              parsed.allSatisfy({ $0.timestamp != nil && $0.offsetSeconds != nil }) else {
            return nil
        }
        guard now >= firstTimestamp && now < lastTimestamp.addingTimeInterval(3600) else {
            return nil
        }
        // Match the latest point at or before `now` whose local calendar date and hour match `now` in that point's
        // explicit timezone offset.
        var calendar = Calendar(identifier: .gregorian)
        var best: Int?
        for (index, item) in parsed.enumerated() {
            guard let timestamp = item.timestamp, let offset = item.offsetSeconds,
                  let zone = TimeZone(secondsFromGMT: offset) else { continue }
            if timestamp <= now {
                calendar.timeZone = zone
                let nowDateKey = String(
                    format: "%04d-%02d-%02d",
                    calendar.component(.year, from: now),
                    calendar.component(.month, from: now),
                    calendar.component(.day, from: now)
                )
                let nowHour = calendar.component(.hour, from: now)
                if item.localDateKey == nowDateKey && item.hour == nowHour {
                    return index
                }
                if now.timeIntervalSince(timestamp) < 3600 {
                    best = index
                }
            }
        }
        return best
    }
}

/// Top-level classification for rendering a `GeneratedChartData` payload.
public enum GeneratedChartPresentation: Equatable, Sendable {
    case hourlyTemperature(GeneratedHourlyTemperatureChart)
    case general(yAxis: GeneratedChartYAxis)

    public static func make(data: GeneratedChartData, now: Date = Date()) -> GeneratedChartPresentation {
        if let hourly = GeneratedHourlyTemperatureChart.analyze(data: data, now: now) {
            return .hourlyTemperature(hourly)
        }
        let values = data.series.flatMap(\.points).map(\.y)
        let yAxis = GeneratedChartYAxis.compute(values: values, includeZero: data.kind != .line)
        return .general(yAxis: yAxis)
    }
}
