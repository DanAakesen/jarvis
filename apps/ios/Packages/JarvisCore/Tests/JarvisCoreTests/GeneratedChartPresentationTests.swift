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

    func testLeadingTemperatureGutterAndNonFiniteInputsGuardXAxisTicks() {
        let coldPoints = (0..<24).map { hour in
            let label = String(format: "%02d:00", hour)
            let temp = hour == 2 ? -12.0 : (hour == 14 ? 4.0 : Double(hour % 6) - 6.0)
            return GeneratedChartPoint(x: .string(label), y: temp)
        }
        let warmPoints = (0..<24).map { hour in
            let label = String(format: "%02d:00", hour)
            return GeneratedChartPoint(x: .string(label), y: Double(hour % 5) + 4.0)
        }
        guard case .hourlyTemperature(let coldChart) = GeneratedChartPresentation.make(
            data: GeneratedChartData(kind: .line, series: [GeneratedChartSeries(name: "Temperature (°C)", points: coldPoints)])
        ),
        case .hourlyTemperature(let warmChart) = GeneratedChartPresentation.make(
            data: GeneratedChartData(kind: .line, series: [GeneratedChartSeries(name: "Temperature (°C)", points: warmPoints)])
        ) else {
            return XCTFail("Expected hourly temperature charts")
        }

        let enUS = Locale(identifier: "en_US")
        let coldGutterStd = coldChart.estimatedLeadingAxisWidth(scaledMicroFontSize: 12, locale: enUS)
        let warmGutterStd = warmChart.estimatedLeadingAxisWidth(scaledMicroFontSize: 12, locale: enUS)
        XCTAssertGreaterThan(coldGutterStd, warmGutterStd, "Negative multi-digit ticks (-12°C) need a wider leading gutter")

        // On 393 pt iPhone Pro (~325 pt chart width) at AccessibilityL, subtracting the leading negative-temperature
        // gutter reduces the usable plot width and thins x-axis ticks before labels can collide.
        let coldGutterAXL = coldChart.estimatedLeadingAxisWidth(scaledMicroFontSize: 21, locale: enUS)
        XCTAssertGreaterThan(coldGutterAXL, coldGutterStd)
        let ticksWithGutter = coldChart.xTickIndices(
            availableWidth: 325,
            scaledLabelWidth: 100,
            baseLabelWidth: 58,
            leadingAxisWidth: coldGutterAXL
        )
        let ticksWithoutGutter = coldChart.xTickIndices(
            availableWidth: 325,
            scaledLabelWidth: 100,
            baseLabelWidth: 58,
            leadingAxisWidth: 0
        )
        XCTAssertLessThanOrEqual(ticksWithGutter.count, ticksWithoutGutter.count)
        XCTAssertEqual(ticksWithGutter.first, 0)
        XCTAssertEqual(ticksWithGutter.last, 23)

        // Non-finite, non-positive and overflowing inputs must never trap on Int conversion.
        let edgeWidths: [Double] = [.nan, .infinity, -.infinity, -200, 0, 1e300]
        for width in edgeWidths {
            let ticks = coldChart.xTickIndices(
                availableWidth: width,
                scaledLabelWidth: width,
                baseLabelWidth: width,
                leadingAxisWidth: width
            )
            XCTAssertGreaterThanOrEqual(ticks.count, 2)
            XCTAssertEqual(ticks.first, 0)
            XCTAssertEqual(ticks.last, 23)
        }
    }

    func testPlotHeightScalingAndYAxisTickThinningPreventVerticalAxisCollisions() {
        // Standard 12 pt micro labels preserve baseHeight unchanged (no Chat/Voice regression).
        XCTAssertEqual(
            GeneratedHourlyTemperatureChart.plotHeight(baseHeight: 168, scaledMicroFontSize: 12),
            168,
            accuracy: 0.001
        )
        // AccessibilityL (24 pt micro) and AX5 (36 pt micro) grow chart height modestly within cap.
        let axlHeight = GeneratedHourlyTemperatureChart.plotHeight(baseHeight: 168, scaledMicroFontSize: 24)
        let ax5Height = GeneratedHourlyTemperatureChart.plotHeight(baseHeight: 168, scaledMicroFontSize: 36)
        XCTAssertGreaterThan(axlHeight, 168)
        XCTAssertLessThanOrEqual(ax5Height, 168 + 24)
        XCTAssertEqual(
            GeneratedHourlyTemperatureChart.plotHeight(baseHeight: 168, scaledMicroFontSize: .nan),
            168,
            accuracy: 0.001
        )

        // 1-2-5 nice-number stepping chooses step 5 (4 ticks) for span 10, and step 2 (6 ticks) for [-3, 5].
        let wideAxis = GeneratedChartYAxis.compute(values: [-4, -2, 0, 2, 4, 6], includeZero: false)
        XCTAssertEqual(wideAxis.step, 5)
        XCTAssertEqual(wideAxis.ticks, [-5, 0, 5, 10])

        // Dense 6-tick axis keeps all ticks at standard size and thins with guaranteed clearance across yAxis.range
        // (including top headroom and bottom padding) at AccessibilityL/AX5 and compact plot heights.
        let axis = GeneratedChartYAxis.compute(values: [-3, -1, 1, 3, 5], includeZero: false)
        XCTAssertEqual(axis.step, 2)
        XCTAssertEqual(axis.ticks, [-4, -2, 0, 2, 4, 6])
        XCTAssertGreaterThanOrEqual(axis.ticks.count, 5)
        let standardTicks = axis.fittedTicks(availableHeight: 168, scaledMicroFontSize: 12)
        XCTAssertEqual(standardTicks, axis.ticks)

        for (height, micro) in [(axlHeight, 23.0), (ax5Height, 32.0), (140.0, 26.0)] {
            let fitted = axis.fittedTicks(availableHeight: height, scaledMicroFontSize: micro, minimumGap: 4)
            XCTAssertGreaterThanOrEqual(fitted.count, 2)
            XCTAssertLessThan(fitted.count, axis.ticks.count)
            XCTAssertEqual(fitted.first, axis.ticks.first)
            XCTAssertEqual(fitted.last, axis.ticks.last)
            let labelHeight = (micro * 1.3).rounded(.up)
            let usableVertical = max(0, height - labelHeight - 10)
            let domainSpan = axis.range.upperBound - axis.range.lowerBound
            for pair in zip(fitted, fitted.dropFirst()) {
                let pixelGap = ((pair.1 - pair.0) / domainSpan) * usableVertical
                XCTAssertGreaterThanOrEqual(
                    pixelGap + 0.001,
                    labelHeight + 4,
                    "Adjacent y-axis ticks \(pair.0) and \(pair.1) must not collide at micro=\(micro)"
                )
            }
        }

        // Non-finite / overflow inputs on fittedTicks must never trap.
        XCTAssertEqual(axis.fittedTicks(availableHeight: .nan, scaledMicroFontSize: 20), [axis.ticks.first!, axis.ticks.last!])
        XCTAssertEqual(axis.fittedTicks(availableHeight: 1e300, scaledMicroFontSize: 1e-300), axis.ticks)
    }
}
