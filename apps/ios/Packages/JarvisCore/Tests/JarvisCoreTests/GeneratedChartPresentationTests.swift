import XCTest
@testable import JarvisCore

final class GeneratedChartPresentationTests: XCTestCase {
    func testUndatedHourlyTemperatureChartShowsRangeWithoutInventingNow() {
        let points = (0..<24).map { hour in
            let label = String(format: "%02d:00", hour)
            let temp = hour == 0 ? -1.0 : (hour == 13 ? 6.0 : Double(hour % 5))
            return GeneratedChartPoint(x: .string(label), y: temp)
        }
        let data = GeneratedChartData(
            kind: .line,
            series: [GeneratedChartSeries(name: "Temperature (°C)", points: points)]
        )

        guard case .hourlyTemperature(let chart) = GeneratedChartPresentation.make(data: data) else {
            return XCTFail("Expected hourly temperature presentation")
        }

        XCTAssertEqual(chart.unit, "°C")
        XCTAssertTrue(chart.isFullDay)
        XCTAssertTrue(GeneratedChartSeriesUnit.parse(seriesName: "Temperature (°C)").isTemperature)
        XCTAssertNil(chart.currentPoint, "Undated HH:00 series must not guess Now from the device clock")
        XCTAssertTrue(chart.points.allSatisfy { $0.phase == .neutral })
        XCTAssertEqual(chart.low.timeLabel, "00:00")
        XCTAssertEqual(chart.low.value, -1.0)
        XCTAssertEqual(chart.high.timeLabel, "13:00")
        XCTAssertEqual(chart.high.value, 6.0)
        XCTAssertEqual(chart.freezingReference, 0.0)
        XCTAssertEqual(chart.xTickIndices(maxLabels: 5), [0, 6, 12, 18, 23])
        XCTAssertEqual(chart.xTickIndices(availableWidth: 370, scaledLabelWidth: 58), [0, 6, 12, 18, 23])
        XCTAssertEqual(chart.xTickIndices(availableWidth: 370, scaledLabelWidth: 140), [0, 12, 23],
                       "AccessibilityL x-axis ticks must thin cleanly so time labels never collide on iPhone Pro width")
        XCTAssertEqual(chart.xTickIndices(availableWidth: 343, scaledLabelWidth: 140), [0, 23],
                       "Narrow phones at AccessibilityL must fall back to start/end time labels without collision")
        XCTAssertGreaterThan(chart.yAxis.range.upperBound, chart.yAxis.ticks.last ?? 0,
                             "Y-axis must reserve top headroom above the top tick")
        XCTAssertEqual(chart.format(4, locale: Locale(identifier: "en_US")), "4°C")
    }

    func testDatedHourlyTemperatureWithExplicitOffsetIdentifiesNowAndPastVsFuture() {
        let points = [
            GeneratedChartPoint(x: .string("2026-04-16T11:00:00+02:00"), y: 5),
            GeneratedChartPoint(x: .string("2026-04-16T12:00:00+02:00"), y: 7),
            GeneratedChartPoint(x: .string("2026-04-16T13:00:00+02:00"), y: 9),
            GeneratedChartPoint(x: .string("2026-04-16T14:00:00+02:00"), y: 8),
        ]
        let data = GeneratedChartData(
            kind: .line,
            series: [GeneratedChartSeries(name: "Temperature (°F)", points: points)]
        )
        // 12:35 +02:00 == 10:35 UTC
        let now = ISO8601DateFormatter().date(from: "2026-04-16T10:35:00Z")!

        guard case .hourlyTemperature(let chart) = GeneratedChartPresentation.make(data: data, now: now) else {
            return XCTFail("Expected hourly temperature presentation")
        }

        XCTAssertFalse(chart.isFullDay)
        XCTAssertEqual(chart.currentPoint?.timeLabel, "12:00")
        XCTAssertEqual(chart.currentPoint?.value, 7)
        XCTAssertEqual(chart.points.map(\.phase), [.past, .current, .future, .future])
        XCTAssertNil(chart.freezingReference, "32°F is outside 5...9°F")
        XCTAssertEqual(chart.format(7, locale: Locale(identifier: "en_US")), "7°F")

        // A date on another day must not mark any point as Now.
        let tomorrow = ISO8601DateFormatter().date(from: "2026-04-17T10:35:00Z")!
        guard case .hourlyTemperature(let futureDay) = GeneratedChartPresentation.make(data: data, now: tomorrow) else {
            return XCTFail("Expected hourly temperature presentation")
        }
        XCTAssertNil(futureDay.currentPoint)
        XCTAssertTrue(futureDay.points.allSatisfy { $0.phase == .neutral })
    }

    func testGeneralChartsNeverMisclassifyAsHourlyTemperatureAndKeepTopHeadroom() {
        let rainfall = GeneratedChartData(
            kind: .bar,
            series: [GeneratedChartSeries(name: "Rain (mm)", points: [
                GeneratedChartPoint(x: .string("Monday"), y: 6),
                GeneratedChartPoint(x: .string("Tuesday"), y: 2),
                GeneratedChartPoint(x: .string("Wednesday"), y: 8),
            ])]
        )
        let hourlyNonTemp = GeneratedChartData(
            kind: .line,
            series: [GeneratedChartSeries(name: "Requests (req/s)", points: [
                GeneratedChartPoint(x: .string("09:00"), y: 12),
                GeneratedChartPoint(x: .string("10:00"), y: 18),
                GeneratedChartPoint(x: .string("11:00"), y: 15),
            ])]
        )

        guard case .general(let rainAxis) = GeneratedChartPresentation.make(data: rainfall) else {
            return XCTFail("Bar chart must stay general")
        }
        XCTAssertEqual(rainAxis.range.lowerBound, 0)
        XCTAssertGreaterThan(rainAxis.range.upperBound, rainAxis.ticks.last ?? 0)

        guard case .general = GeneratedChartPresentation.make(data: hourlyNonTemp) else {
            return XCTFail("Non-temperature hourly line chart must stay general")
        }
    }
}
