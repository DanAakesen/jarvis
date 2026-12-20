import JarvisCore
import Charts
import SwiftUI

private enum GeneratedWorkspaceMetrics {
    static let contentInset: CGFloat = 20
    static let emptyStateHeight: CGFloat = 180
    static let hairlineThickness: CGFloat = 0.5
    static let timelineMarkerTopInset: CGFloat = 7
    static let chartHeight: CGFloat = 220
    static let voiceChartHeight: CGFloat = 184
    static let voiceHourlyChartHeight: CGFloat = 168
    static let chartTopInset: CGFloat = 4
    static let chartLabelWidth: CGFloat = 76
    static let hourlyLabelWidth: CGFloat = 58
    static let chartMinimumPointSpacing: CGFloat = 40
    static let chartMaximumWidth: CGFloat = 1_200
    static let hourlyPastLineWidth: CGFloat = 1.35
    static let hourlyFutureLineWidth: CGFloat = 1.75
    static let hourlyLineWidth: CGFloat = 1.75
    static let hourlyPastOpacity = 0.55
    static let hourlyAreaOpacity = 0.20
    static let hourlyRuleOpacity = 0.55
    static let hourlyPointSize: CGFloat = 34
    static let hourlySelectedPointSize: CGFloat = 46
    static let hourlyPointInnerSize: CGFloat = 12
    static let hourlyRuleWidth: CGFloat = 1
    static let hourlyDashLength: CGFloat = 3
    static let hourlySummaryDotSize: CGFloat = 6
    static let hourlyStatRowGap: CGFloat = 2
    static let hourlyScrubHoldDuration: Double = 0.15
    static let hourlyValuesColumns = 2
    static let timelineMarkerSize: CGFloat = 8
    static let codeLineNumberWidth: CGFloat = 36
    static let codeLineVerticalInset: CGFloat = 1
}

struct GeneratedWorkspaceSheet: View {
    let presented: PresentedWorkspaceView
    /// Observed so the live page follows a new delivery pin even when the view it shows is unchanged.
    @ObservedObject var runtime: WorkspaceRuntime
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var actionNotice: String?

    private var language: JarvisAppLanguage {
        .default
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .large) {
                    GeneratedViewContent(
                        view: presented.view,
                        runtime: runtime,
                        language: language,
                        previewImage: nil,
                        artifactVersion: runtime.htmlDeliveryPin(viewId: presented.viewId),
                        liveViewId: presented.viewId,
                        onAction: perform
                    )
                    if let actionNotice {
                        Text(actionNotice)
                            .font(JarvisFont.font(.bodySmall))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .accessibilityAddTraits(.updatesFrequently)
                    }
                }
                .padding(GeneratedWorkspaceMetrics.contentInset)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .jarvisAmbientBackground()
            .navigationTitle(presented.view.workspaceTitle(language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    JarvisSheetCloseButton(title: text(.closeAccessibility)) { dismiss() }
                }
                .sharedBackgroundVisibility(.hidden)
            }
        }
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
        .environment(\.locale, language.locale)
    }

    private func perform(_ action: GeneratedViewAction) {
        actionNotice = performGeneratedViewAction(action, runtime: runtime, language: language, openURL: openURL)
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}

/// Runs an action from generated content and returns the notice to show when it cannot be done.
@MainActor
func performGeneratedViewAction(
    _ action: GeneratedViewAction,
    runtime: WorkspaceRuntime,
    language: JarvisAppLanguage,
    openURL: OpenURLAction
) -> String? {
    func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
    switch action {
    case .openRoute(let route):
        return runtime.openRoute(route) ? nil : text(.destinationUnavailable)
    case .openLink(let value, _):
        guard let url = URL(string: value) else { return text(.invalidLink) }
        openURL(url)
        return nil
    case .callTool:
        return text(.toolUnavailable)
    case .window(let windowAction):
        return runtime.perform(windowAction) ? nil : text(.windowActionUnavailable)
    }
}

struct GeneratedViewContent: View {
    let view: GeneratedView
    let runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    let previewImage: Image?
    var artifactVersion: Int? = nil
    var liveViewId: String? = nil
    var voiceHTMLHeight: CGFloat? = nil
    var chartValuesExpanded: Binding<Bool>? = nil
    var isInlineChat = false
    var fullScreenHTML = false
    let onAction: (GeneratedViewAction) -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            renderer
            let actions = view.workspaceActions
            if !actions.isEmpty {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                        GeneratedActionControl(
                            action: action,
                            runtime: runtime,
                            language: language,
                            onAction: onAction
                        )
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var renderer: some View {
        switch view {
        case .table(let envelope):
            TableRenderer(data: envelope.data, language: language, fitsVoiceWindow: voiceHTMLHeight != nil)
        case .list(let envelope):
            ListRenderer(data: envelope.data, runtime: runtime, language: language, onAction: onAction)
        case .map(let envelope):
            JarvisAppleMapsCard(card: envelope.data)
        case .detail(let envelope):
            DetailRenderer(data: envelope.data)
        case .text(let envelope):
            TextRenderer(data: envelope.data)
        case .timeline(let envelope):
            TimelineRenderer(data: envelope.data)
        case .chart(let envelope):
            ChartRenderer(
                data: envelope.data,
                language: language,
                fitsVoiceWindow: voiceHTMLHeight != nil,
                externalValuesExpanded: chartValuesExpanded
            )
        case .taskCard(let envelope):
            TaskCardRenderer(data: envelope.data)
        case .status(let envelope):
            StatusRenderer(data: envelope.data, language: language)
        case .image(let envelope):
            ImageRenderer(data: envelope.data, previewImage: previewImage, language: language)
        case .htmlApp(let envelope):
            HTMLAppRenderer(
                artifactId: envelope.data.artifactId,
                runtime: runtime,
                language: language,
                title: envelope.title,
                artifactVersion: artifactVersion,
                voiceHeight: voiceHTMLHeight,
                isInlineChat: isInlineChat,
                fullScreen: fullScreenHTML,
                revision: voiceHTMLHeight == nil ? nil : envelope.source.updatedAt,
                liveViewId: liveViewId
            )
        case .knowledgeGraph(let envelope):
            KnowledgeGraphRenderer(data: envelope.data, language: language, onOpenNotes: runtime.openNotesGraph)
        case .code(let envelope):
            CodeRenderer(data: envelope.data, fitsVoiceWindow: voiceHTMLHeight != nil)
        case .unsupportedVersion:
            UnsupportedRenderer(kind: text(.unsupportedVersion), language: language)
        case .unknown:
            UnsupportedRenderer(kind: text(.unsupportedView), language: language)
        }
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}

private struct TableRenderer: View {
    @Environment(\.jarvisTheme) private var theme
    let data: GeneratedTableData
    let language: JarvisAppLanguage
    let fitsVoiceWindow: Bool

    var body: some View {
        Group {
            if fitsVoiceWindow {
                ViewThatFits(in: .horizontal) {
                    grid.fixedSize(horizontal: true, vertical: false)
                    JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                        ForEach(Array(data.rows.enumerated()), id: \.offset) { index, row in
                            if index > 0 { Divider() }
                            ForEach(Array(row.enumerated()), id: \.offset) { column, value in
                                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                                    if data.columns.indices.contains(column) {
                                        Text(data.columns[column]).font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
                                    }
                                    Text(display(value, language: language))
                                }
                            }
                        }
                    }
                }
            } else {
                ScrollView(.horizontal) { grid }
            }
        }
        .scrollIndicators(.hidden)
        .accessibilityLabel(
            JarvisWorkspaceLocalization.formatted(
                .tableSize,
                language: language,
                arguments: [data.columns.count, data.rows.count]
            )
        )
    }

    private var grid: some View {
        Grid(alignment: .leading, horizontalSpacing: theme.spacing.large, verticalSpacing: theme.spacing.medium) {
            GridRow {
                ForEach(Array(data.columns.enumerated()), id: \.offset) { _, column in
                    Text(column)
                        .font(JarvisFont.font(.subheading))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
            ForEach(Array(data.rows.enumerated()), id: \.offset) { _, row in
                GridRow {
                    ForEach(Array(row.enumerated()), id: \.offset) { _, value in
                        Text(display(value, language: language))
                            .font(JarvisFont.font(.body))
                            .foregroundStyle(JarvisTextTone.primary.style)
                    }
                }
            }
        }
        .jarvisPadding(.vertical, .medium)
    }
}

private struct ListRenderer: View {
    let data: GeneratedListData
    let runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    let onAction: (GeneratedViewAction) -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            ForEach(Array(data.items.enumerated()), id: \.offset) { index, item in
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    Text(item.title)
                        .font(JarvisFont.font(.title))
                    if let description = item.description {
                        Text(description)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                    }
                    if let details = item.details, !details.isEmpty {
                        LabelValueList(fields: details)
                    }
                    if let action = item.action {
                        GeneratedActionControl(
                            action: action,
                            runtime: runtime,
                            language: language,
                            onAction: onAction
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .jarvisPadding(.vertical, .medium)
                if index < data.items.count - 1 {
                    Rectangle()
                        .fill(Color(uiColor: .separator))
                        .frame(height: GeneratedWorkspaceMetrics.hairlineThickness)
                        .accessibilityHidden(true)
                }
            }
        }
    }
}

private struct DetailRenderer: View {
    let data: GeneratedDetailData

    var body: some View {
        LabelValueList(fields: data.fields)
    }
}

private struct LabelValueList: View {
    let fields: [GeneratedViewLabelValue]

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            ForEach(Array(fields.enumerated()), id: \.offset) { _, field in
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    Text(field.label)
                        .font(JarvisFont.font(.bodySmall))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    Text(field.value)
                        .font(JarvisFont.font(.body))
                        .textSelection(.enabled)
                }
            }
        }
    }
}

private struct TextRenderer: View {
    let data: GeneratedTextData

    var body: some View {
        Group {
            if data.format == .markdown {
                Text((try? AttributedString(markdown: data.content)) ?? AttributedString(data.content))
            } else {
                Text(data.content)
            }
        }
        .font(JarvisFont.font(.body))
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct TimelineRenderer: View {
    let data: GeneratedTimelineData

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            ForEach(Array(data.events.enumerated()), id: \.offset) { _, event in
                JarvisThemeHStack(alignment: .top, spacing: .medium) {
                    JarvisIcon(.circleFill)
                        .font(.system(size: GeneratedWorkspaceMetrics.timelineMarkerSize))
                        .foregroundStyle(Color.accentColor)
                        .padding(.top, GeneratedWorkspaceMetrics.timelineMarkerTopInset)
                        .accessibilityHidden(true)
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        if let at = event.at ?? event.label {
                            Text(at)
                                .font(JarvisFont.font(.bodySmall))
                                .foregroundStyle(JarvisTextTone.secondary.style)
                        }
                        Text(event.title)
                            .font(JarvisFont.font(.body, weight: .semibold))
                        if let description = event.description {
                            Text(description)
                                .font(JarvisFont.font(.body))
                                .foregroundStyle(JarvisTextTone.secondary.style)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .accessibilityElement(children: .contain)
    }
}

private struct ChartRenderer: View {
    @Environment(\.jarvisDesign) private var design
    @ScaledMetric(relativeTo: JarvisFont.textStyle(.micro)) private var scaledHourlyLabelWidth = GeneratedWorkspaceMetrics.hourlyLabelWidth
    @ScaledMetric(relativeTo: JarvisFont.textStyle(.micro)) private var scaledGeneralLabelWidth = GeneratedWorkspaceMetrics.chartLabelWidth
    @ScaledMetric(relativeTo: JarvisFont.textStyle(.micro)) private var scaledMicroFontSize = CGFloat(JarvisDesignTokens.typeStyle(.micro).size)
    let data: GeneratedChartData
    let language: JarvisAppLanguage
    let fitsVoiceWindow: Bool
    var externalValuesExpanded: Binding<Bool>? = nil
    @State private var selectedHourlyIndex: Int?
    #if DEBUG && targetEnvironment(simulator)
    @State private var hourlyPlotRect: CGRect = .zero
    #endif

    var body: some View {
        let presentation = GeneratedChartPresentation.make(data: data)
        Group {
            if chartPoints.isEmpty {
                Label(text(.noChartData), systemImage: "chart.xyaxis.line")
                    .foregroundStyle(design.palette.inkMuted)
            } else {
                switch presentation {
                case .hourlyTemperature(let hourly):
                    hourlyTemperatureSection(hourly).jarvisTypeBoundary()
                case .general(let yAxis):
                    generalSection(yAxis: yAxis).jarvisTypeBoundary()
                }
            }
        }
        .onChange(of: data) { _, _ in
            selectedHourlyIndex = nil
        }
    }

    private func hourlyTemperatureSection(_ hourly: GeneratedHourlyTemperatureChart) -> some View {
        let activeSelection = selectedHourlyIndex.flatMap { hourly.points.indices.contains($0) ? hourly.points[$0] : nil }
        return JarvisThemeVStack(alignment: .leading, spacing: .small) {
            hourlySummary(hourly, selected: activeSelection)
            hourlyPlot(hourly, selected: activeSelection)
            hourlyValuesSection(hourly)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func hourlySummary(
        _ hourly: GeneratedHourlyTemperatureChart,
        selected: GeneratedHourlyTemperatureChart.Point?
    ) -> some View {
        let palette = design.palette
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .bottom, spacing: CGFloat(JarvisDesignTokens.Space.s3)) {
                hourlyPrimaryStat(hourly, selected: selected)
                Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s2))
                hourlyRangeStats(hourly, selected: selected, alignTrailing: true)
            }
            VStack(alignment: .leading, spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                hourlyPrimaryStat(hourly, selected: selected)
                hourlyRangeStats(hourly, selected: selected, alignTrailing: false)
            }
        }
        .foregroundStyle(palette.ink)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private func hourlyPrimaryStat(
        _ hourly: GeneratedHourlyTemperatureChart,
        selected: GeneratedHourlyTemperatureChart.Point?
    ) -> some View {
        let palette = design.palette
        if let selected {
            Button {
                selectedHourlyIndex = nil
            } label: {
                VStack(alignment: .leading, spacing: GeneratedWorkspaceMetrics.hourlyStatRowGap) {
                    HStack(spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                        Circle()
                            .fill(palette.accent)
                            .frame(
                                width: GeneratedWorkspaceMetrics.hourlySummaryDotSize,
                                height: GeneratedWorkspaceMetrics.hourlySummaryDotSize
                            )
                            .accessibilityHidden(true)
                        Text(selected.timeLabel)
                            .font(JarvisFont.font(.caption, mono: true))
                            .foregroundStyle(palette.inkMuted)
                    }
                    Text(hourly.format(selected.value, locale: language.locale))
                        .font(JarvisFont.font(.numLG))
                        .foregroundStyle(palette.ink)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                formatted(
                    .chartSelectedHour,
                    selected.timeLabel,
                    hourly.format(selected.value, locale: language.locale)
                )
            )
            .accessibilityHint(text(.chartClearSelection))
            .accessibilityIdentifier("voice.chart.selected")
        } else if let current = hourly.currentPoint {
            VStack(alignment: .leading, spacing: GeneratedWorkspaceMetrics.hourlyStatRowGap) {
                HStack(spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                    Text(text(.chartNow))
                        .font(JarvisFont.font(.caption))
                        .foregroundStyle(palette.inkMuted)
                    Text(current.timeLabel)
                        .font(JarvisFont.font(.caption, mono: true))
                        .foregroundStyle(palette.inkFaint)
                }
                Text(hourly.format(current.value, locale: language.locale))
                    .font(JarvisFont.font(.numLG))
                    .foregroundStyle(palette.ink)
            }
            .accessibilityElement(children: .combine)
            .accessibilityHint(text(.chartTapToInspect))
            .accessibilityIdentifier("voice.chart.now")
        } else {
            hourlyEndpointStack(
                label: text(.chartLow),
                value: hourly.format(hourly.low.value, locale: language.locale),
                time: hourly.low.timeLabel,
                alignment: .leading
            )
            .accessibilityElement(children: .combine)
            .accessibilityHint(text(.chartTapToInspect))
        }
    }

    @ViewBuilder
    private func hourlyRangeStats(
        _ hourly: GeneratedHourlyTemperatureChart,
        selected: GeneratedHourlyTemperatureChart.Point?,
        alignTrailing: Bool
    ) -> some View {
        let hasPrimaryHour = selected != nil || hourly.currentPoint != nil
        if hasPrimaryHour {
            if hourly.isFullDay {
                VStack(
                    alignment: alignTrailing ? .trailing : .leading,
                    spacing: GeneratedWorkspaceMetrics.hourlyStatRowGap
                ) {
                    hourlyStatPair(
                        label: text(.chartHigh),
                        value: hourly.format(hourly.high.value, locale: language.locale),
                        time: hourly.high.timeLabel
                    )
                    hourlyStatPair(
                        label: text(.chartLow),
                        value: hourly.format(hourly.low.value, locale: language.locale),
                        time: hourly.low.timeLabel
                    )
                }
                .accessibilityElement(children: .combine)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: CGFloat(JarvisDesignTokens.Space.s2)) {
                    hourlyStatPair(
                        label: text(.chartLow),
                        value: hourly.format(hourly.low.value, locale: language.locale),
                        time: nil
                    )
                    hourlyStatPair(
                        label: text(.chartHigh),
                        value: hourly.format(hourly.high.value, locale: language.locale),
                        time: nil
                    )
                }
                .accessibilityElement(children: .combine)
            }
        } else {
            hourlyEndpointStack(
                label: text(.chartHigh),
                value: hourly.format(hourly.high.value, locale: language.locale),
                time: hourly.high.timeLabel,
                alignment: alignTrailing ? .trailing : .leading
            )
            .accessibilityElement(children: .combine)
        }
    }

    private func hourlyEndpointStack(
        label: String,
        value: String,
        time: String,
        alignment: HorizontalAlignment
    ) -> some View {
        let palette = design.palette
        return VStack(alignment: alignment, spacing: GeneratedWorkspaceMetrics.hourlyStatRowGap) {
            HStack(alignment: .firstTextBaseline, spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                Text(label)
                    .font(JarvisFont.font(.caption))
                    .foregroundStyle(palette.inkMuted)
                Text(time)
                    .font(JarvisFont.font(.micro, mono: true))
                    .foregroundStyle(palette.inkFaint)
            }
            Text(value)
                .font(JarvisFont.font(.numMD))
                .foregroundStyle(palette.ink)
        }
    }

    private func hourlyStatPair(label: String, value: String, time: String?) -> some View {
        let palette = design.palette
        return HStack(alignment: .firstTextBaseline, spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
            Text(label)
                .font(JarvisFont.font(.caption))
                .foregroundStyle(palette.inkMuted)
            Text(value)
                .font(JarvisFont.font(.numSM))
                .foregroundStyle(palette.ink)
            if let time {
                Text(time)
                    .font(JarvisFont.font(.micro, mono: true))
                    .foregroundStyle(palette.inkFaint)
            }
        }
    }

    private func hourlyPlot(
        _ hourly: GeneratedHourlyTemperatureChart,
        selected: GeneratedHourlyTemperatureChart.Point?
    ) -> some View {
        let basePlotHeight = fitsVoiceWindow
            ? GeneratedWorkspaceMetrics.voiceHourlyChartHeight
            : GeneratedWorkspaceMetrics.chartHeight
        let plotHeight = CGFloat(GeneratedHourlyTemperatureChart.plotHeight(
            baseHeight: Double(basePlotHeight),
            scaledMicroFontSize: Double(scaledMicroFontSize)
        ))
        return GeometryReader { geometry in
            let width = max(geometry.size.width, 1)
            hourlyChart(hourly, selected: selected, width: width, height: plotHeight)
        }
        .frame(height: plotHeight)
        .padding(.top, GeneratedWorkspaceMetrics.chartTopInset)
    }

    private func hourlyChart(
        _ hourly: GeneratedHourlyTemperatureChart,
        selected: GeneratedHourlyTemperatureChart.Point?,
        width: CGFloat,
        height: CGFloat
    ) -> some View {
        let palette = design.palette
        let range = hourly.yAxis.range
        let areaGradient = LinearGradient(
            colors: [palette.data1.opacity(GeneratedWorkspaceMetrics.hourlyAreaOpacity * design.gradient), palette.data1.opacity(0)],
            startPoint: .top,
            endPoint: .bottom
        )
        let leadingAxisWidth = hourly.estimatedLeadingAxisWidth(
            scaledMicroFontSize: Double(scaledMicroFontSize),
            locale: language.locale
        )
        let xTicks = hourly.xTickIndices(
            availableWidth: Double(width),
            scaledLabelWidth: Double(scaledHourlyLabelWidth),
            baseLabelWidth: Double(GeneratedWorkspaceMetrics.hourlyLabelWidth),
            leadingAxisWidth: leadingAxisWidth
        )
        let yTicks = hourly.yAxis.fittedTicks(
            availableHeight: Double(height),
            scaledMicroFontSize: Double(scaledMicroFontSize)
        )
        let lastIndex = max(hourly.points.count - 1, 1)

        return ZStack(alignment: .topLeading) {
            Chart {
            if let freezing = hourly.freezingReference {
                RuleMark(y: .value(text(.baseline), freezing))
                    .lineStyle(
                        StrokeStyle(
                            lineWidth: GeneratedWorkspaceMetrics.hourlyRuleWidth,
                            dash: [GeneratedWorkspaceMetrics.hourlyDashLength, GeneratedWorkspaceMetrics.hourlyDashLength]
                        )
                    )
                    .foregroundStyle(palette.lineStrong)
            }

            if let current = hourly.currentPoint {
                ForEach(hourly.points.filter { $0.index <= current.index }) { point in
                    LineMark(
                        x: .value(text(.xAxis), point.index),
                        y: .value(text(.yAxis), point.value),
                        series: .value(text(.series), "past")
                    )
                    .interpolationMethod(.monotone)
                    .lineStyle(StrokeStyle(lineWidth: GeneratedWorkspaceMetrics.hourlyPastLineWidth, lineCap: .round))
                    .foregroundStyle(palette.inkMuted.opacity(GeneratedWorkspaceMetrics.hourlyPastOpacity))
                }
                ForEach(hourly.points.filter { $0.index >= current.index }) { point in
                    AreaMark(
                        x: .value(text(.xAxis), point.index),
                        yStart: .value(text(.baseline), range.lowerBound),
                        yEnd: .value(text(.yAxis), point.value)
                    )
                    .interpolationMethod(.monotone)
                    .foregroundStyle(areaGradient)

                    LineMark(
                        x: .value(text(.xAxis), point.index),
                        y: .value(text(.yAxis), point.value),
                        series: .value(text(.series), "future")
                    )
                    .interpolationMethod(.monotone)
                    .lineStyle(StrokeStyle(lineWidth: GeneratedWorkspaceMetrics.hourlyFutureLineWidth, lineCap: .round))
                    .foregroundStyle(palette.data1)
                }
                RuleMark(x: .value(text(.xAxis), current.index))
                    .lineStyle(
                        StrokeStyle(
                            lineWidth: GeneratedWorkspaceMetrics.hourlyRuleWidth,
                            dash: [GeneratedWorkspaceMetrics.hourlyDashLength, GeneratedWorkspaceMetrics.hourlyDashLength]
                        )
                    )
                    .foregroundStyle(palette.data1.opacity(GeneratedWorkspaceMetrics.hourlyRuleOpacity))
                PointMark(x: .value(text(.xAxis), current.index), y: .value(text(.yAxis), current.value))
                    .symbolSize(GeneratedWorkspaceMetrics.hourlyPointSize)
                    .foregroundStyle(palette.data1)
                PointMark(x: .value(text(.xAxis), current.index), y: .value(text(.yAxis), current.value))
                    .symbolSize(GeneratedWorkspaceMetrics.hourlyPointInnerSize)
                    .foregroundStyle(palette.surface)
            } else {
                ForEach(hourly.points) { point in
                    AreaMark(
                        x: .value(text(.xAxis), point.index),
                        yStart: .value(text(.baseline), range.lowerBound),
                        yEnd: .value(text(.yAxis), point.value)
                    )
                    .interpolationMethod(.monotone)
                    .foregroundStyle(areaGradient)

                    LineMark(
                        x: .value(text(.xAxis), point.index),
                        y: .value(text(.yAxis), point.value)
                    )
                    .interpolationMethod(.monotone)
                    .lineStyle(StrokeStyle(lineWidth: GeneratedWorkspaceMetrics.hourlyLineWidth, lineCap: .round))
                    .foregroundStyle(palette.data1)
                }
            }

            if let selected {
                RuleMark(x: .value(text(.xAxis), selected.index))
                    .lineStyle(StrokeStyle(lineWidth: GeneratedWorkspaceMetrics.hourlyRuleWidth))
                    .foregroundStyle(palette.inkMuted)
                PointMark(x: .value(text(.xAxis), selected.index), y: .value(text(.yAxis), selected.value))
                    .symbolSize(GeneratedWorkspaceMetrics.hourlySelectedPointSize)
                    .foregroundStyle(palette.accent)
                PointMark(x: .value(text(.xAxis), selected.index), y: .value(text(.yAxis), selected.value))
                    .symbolSize(GeneratedWorkspaceMetrics.hourlyPointInnerSize)
                    .foregroundStyle(palette.surface)
            }
        }
        .chartXScale(domain: 0...lastIndex)
        .chartYScale(domain: range)
        .chartXAxis {
            AxisMarks(values: xTicks) { value in
                if let index = value.as(Int.self), hourly.points.indices.contains(index) {
                    let anchor: UnitPoint = index == xTicks.first ? .topLeading : (index == xTicks.last ? .topTrailing : .top)
                    AxisValueLabel(anchor: anchor) {
                        Text(hourly.points[index].timeLabel)
                            .font(JarvisFont.font(.micro, mono: true))
                            .foregroundStyle(palette.inkFaint)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: yTicks) { value in
                AxisGridLine()
                    .foregroundStyle(palette.grid)
                AxisValueLabel {
                    if let number = value.as(Double.self) {
                        Text(hourly.format(number, locale: language.locale))
                            .font(JarvisFont.font(.micro, mono: true))
                            .foregroundStyle(palette.inkFaint)
                    }
                }
            }
        }
        .chartLegend(.hidden)
        .chartOverlay { proxy in
            GeometryReader { geometry in
                let resolvedPlot = proxy.plotFrame.map { geometry[$0] } ?? .zero
                Rectangle()
                    .fill(.clear)
                    .contentShape(Rectangle())
                    .onAppear { recordHourlyPlotRect(resolvedPlot) }
                    .onChange(of: resolvedPlot) { _, next in recordHourlyPlotRect(next) }
                    // Single tap selects/clears; brief hold-and-drag scrubs hours without fighting
                    // multi-window horizontal swipes or vertical scrolling.
                    .onTapGesture(coordinateSpace: .local) { location in
                        guard let plotFrame = proxy.plotFrame else { return }
                        let plot = geometry[plotFrame]
                        guard plot.contains(location),
                              let index = hourlyIndex(at: location, in: plot, proxy: proxy, count: hourly.points.count) else { return }
                        selectedHourlyIndex = selectedHourlyIndex == index ? nil : index
                    }
                    .gesture(
                        LongPressGesture(minimumDuration: GeneratedWorkspaceMetrics.hourlyScrubHoldDuration)
                            .sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .local))
                            .onChanged { value in
                                guard case .second(true, let drag?) = value,
                                      let plotFrame = proxy.plotFrame else { return }
                                let plot = geometry[plotFrame]
                                if let index = hourlyIndex(at: drag.location, in: plot, proxy: proxy, count: hourly.points.count) {
                                    selectedHourlyIndex = index
                                }
                            }
                    )
            }
        }
        .jarvisMotion(.fast, value: selectedHourlyIndex)
        .frame(width: width, height: height)
        .accessibilityLabel(hourlyAccessibilitySummary(hourly))
        .accessibilityIdentifier("voice.chart.hourly")
            simulatorPlotMarker
        }
        .frame(width: width, height: height)
    }

    private func recordHourlyPlotRect(_ plot: CGRect) {
        #if DEBUG && targetEnvironment(simulator)
        if hourlyPlotRect != plot { hourlyPlotRect = plot }
        #endif
    }

    @ViewBuilder
    private var simulatorPlotMarker: some View {
        #if DEBUG && targetEnvironment(simulator)
        if hourlyPlotRect.width > 0, hourlyPlotRect.height > 0 {
            Color.clear
                .frame(width: hourlyPlotRect.width, height: hourlyPlotRect.height)
                .offset(x: hourlyPlotRect.minX, y: hourlyPlotRect.minY)
                .allowsHitTesting(false)
                .accessibilityElement()
                .accessibilityIdentifier("voice.chart.hourly.plot")
        }
        #endif
    }

    private func hourlyIndex(
        at location: CGPoint,
        in plot: CGRect,
        proxy: ChartProxy,
        count: Int
    ) -> Int? {
        guard count > 0, location.y >= plot.minY, location.y <= plot.maxY else { return nil }
        let clampedX = min(max(location.x - plot.minX, 0), max(plot.width, 1))
        guard let rawIndex: Double = proxy.value(atX: clampedX) else { return nil }
        return min(max(Int(rawIndex.rounded()), 0), count - 1)
    }

    @ViewBuilder
    private func hourlyValuesSection(_ hourly: GeneratedHourlyTemperatureChart) -> some View {
        if let externalValuesExpanded {
            if externalValuesExpanded.wrappedValue {
                hourlyValuesGrid(hourly)
            }
        } else {
            DisclosureGroup(text(.showValues)) {
                hourlyValuesGrid(hourly)
                    .jarvisPadding(.top, .xSmall)
            }
        }
    }

    private func hourlyValuesGrid(_ hourly: GeneratedHourlyTemperatureChart) -> some View {
        let palette = design.palette
        let columns = Array(
            repeating: GridItem(.flexible(), spacing: CGFloat(JarvisDesignTokens.Space.s3), alignment: .leading),
            count: GeneratedWorkspaceMetrics.hourlyValuesColumns
        )
        return LazyVGrid(columns: columns, alignment: .leading, spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
            ForEach(hourly.points, id: \.index) { point in
                HStack(spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                    Text(point.timeLabel)
                        .font(JarvisFont.font(.micro, mono: true))
                        .foregroundStyle(palette.inkMuted)
                    Spacer(minLength: CGFloat(JarvisDesignTokens.Space.s1))
                    Text(hourly.format(point.value, locale: language.locale))
                        .font(JarvisFont.font(.numSM))
                        .foregroundStyle(palette.ink)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .jarvisPadding(.top, .xSmall)
        .accessibilityIdentifier("voice.chart.values")
    }

    private func hourlyAccessibilitySummary(_ hourly: GeneratedHourlyTemperatureChart) -> String {
        let low = "\(text(.chartLow)) \(hourly.format(hourly.low.value, locale: language.locale)) \(hourly.low.timeLabel)"
        let high = "\(text(.chartHigh)) \(hourly.format(hourly.high.value, locale: language.locale)) \(hourly.high.timeLabel)"
        if let current = hourly.currentPoint {
            let now = "\(text(.chartNow)) \(hourly.format(current.value, locale: language.locale)) \(current.timeLabel)"
            return "\(hourly.seriesName). \(now). \(low). \(high)."
        }
        return "\(hourly.seriesName). \(low). \(high)."
    }

    private func generalSection(yAxis: GeneratedChartYAxis) -> some View {
        let basePlotHeight = fitsVoiceWindow ? GeneratedWorkspaceMetrics.voiceChartHeight : GeneratedWorkspaceMetrics.chartHeight
        let plotHeight = CGFloat(GeneratedHourlyTemperatureChart.plotHeight(
            baseHeight: Double(basePlotHeight),
            scaledMicroFontSize: Double(scaledMicroFontSize)
        ))
        return JarvisThemeVStack(alignment: .leading, spacing: .small) {
            GeometryReader { geometry in
                let width = max(
                    geometry.size.width,
                    min(
                        CGFloat(chartPoints.count) * GeneratedWorkspaceMetrics.chartMinimumPointSpacing,
                        GeneratedWorkspaceMetrics.chartMaximumWidth
                    )
                )
                if fitsVoiceWindow {
                    chart(width: geometry.size.width, height: plotHeight, yAxis: yAxis)
                } else {
                    ScrollView(.horizontal) { chart(width: width, height: plotHeight, yAxis: yAxis) }
                }
            }
            .frame(height: plotHeight)
            .padding(.top, GeneratedWorkspaceMetrics.chartTopInset)

            generalValuesSection
        }
    }

    @ViewBuilder
    private var generalValuesSection: some View {
        if let externalValuesExpanded {
            if externalValuesExpanded.wrappedValue {
                generalValuesList
            }
        } else {
            DisclosureGroup(text(.showValues)) {
                generalValuesList
                    .jarvisPadding(.top, .xSmall)
            }
        }
    }

    private var generalValuesList: some View {
        let palette = design.palette
        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            ForEach(Array(data.series.enumerated()), id: \.offset) { _, series in
                let unit = GeneratedChartSeriesUnit.parse(seriesName: series.name)
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    Text(series.name)
                        .font(JarvisFont.font(.subheading))
                        .foregroundStyle(palette.ink)
                    ForEach(Array(series.points.enumerated()), id: \.offset) { _, point in
                        Text("\(label(point.x)) · \(GeneratedChartSeriesUnit.formatValue(point.y, unit: unit.unit, locale: language.locale))")
                            .font(JarvisFont.font(.caption))
                            .foregroundStyle(palette.inkMuted)
                    }
                }
            }
        }
        .accessibilityIdentifier("voice.chart.values")
    }

    private func chart(width: CGFloat, height: CGFloat, yAxis: GeneratedChartYAxis) -> some View {
        let palette = design.palette
        let colors = [palette.data1, palette.data2, palette.data3, palette.data4]
        return Chart(chartPoints) { point in
            if data.kind == .bar {
                BarMark(
                    x: .value(text(.xAxis), point.x),
                    yStart: .value(text(.baseline), 0),
                    yEnd: .value(text(.yAxis), point.y)
                )
                .position(by: .value(text(.series), point.series))
                .foregroundStyle(by: .value(text(.series), point.series))
            } else if data.kind == .area {
                AreaMark(
                    x: .value(text(.xAxis), point.x),
                    yStart: .value(text(.baseline), 0),
                    yEnd: .value(text(.yAxis), point.y)
                )
                .foregroundStyle(by: .value(text(.series), point.series))
                .opacity(JarvisChartStyle.areaOpacity)
                LineMark(x: .value(text(.xAxis), point.x), y: .value(text(.yAxis), point.y))
                    .foregroundStyle(by: .value(text(.series), point.series))
            } else {
                LineMark(x: .value(text(.xAxis), point.x), y: .value(text(.yAxis), point.y))
                    .foregroundStyle(by: .value(text(.series), point.series))
            }
        }
        .chartForegroundStyleScale(
            domain: data.series.map(\.name),
            range: data.series.indices.map { colors[$0 % colors.count] }
        )
        .chartXScale(domain: xDomain)
        .chartYScale(domain: yAxis.range)
        .chartXAxis {
            let safeWidth = width.isFinite && width > 0 ? Double(width) : 0
            let labelSlot = max(Double(GeneratedWorkspaceMetrics.chartLabelWidth), Double(scaledGeneralLabelWidth) * 0.85)
            let rawBudget = labelSlot > 0 ? floor(safeWidth / labelSlot) : 2
            let voiceBudget = Int(min(max(rawBudget.isFinite ? rawBudget : 2, 2), Double(max(2, chartPoints.count))))
            let values = xAxisValues(maxLabels: fitsVoiceWindow ? voiceBudget : 6)
            AxisMarks(values: values) { value in
                let number = value.as(Double.self)
                // The first and last labels stay inside the plot bounds instead of clipping at the edges.
                let anchor: UnitPoint = number != nil && number == values.first
                    ? .topLeading
                    : (number != nil && number == values.last ? .topTrailing : .top)
                AxisValueLabel(anchor: anchor) {
                    if let number {
                        Text(xLabel(number))
                            .font(JarvisFont.font(.micro, mono: true))
                            .foregroundStyle(palette.inkFaint)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
        }
        .chartYAxis {
            let yTicks = yAxis.fittedTicks(
                availableHeight: Double(height),
                scaledMicroFontSize: Double(scaledMicroFontSize)
            )
            AxisMarks(position: .leading, values: yTicks) { value in
                AxisGridLine()
                    .foregroundStyle(palette.grid)
                AxisValueLabel {
                    if let number = value.as(Double.self) {
                        Text(formatNumber(number))
                            .font(JarvisFont.font(.micro, mono: true))
                            .foregroundStyle(palette.inkFaint)
                    }
                }
            }
        }
        .chartLegend(position: .bottom, alignment: .leading)
        .frame(width: width, height: height)
        .accessibilityLabel(chartSummary)
    }

    private var chartPoints: [WorkspaceChartDataPoint] {
        let allPoints = data.series.flatMap(\.points)
        let categorical = data.kind == .bar || allPoints.contains { if case .string = $0.x { true } else { false } }
        let categories = categoryLabels
        let points = data.series.enumerated().flatMap { seriesIndex, series in
            series.points.enumerated().map { pointIndex, point in
                let position: Double
                switch point.x {
                case .number(let value):
                    position = categorical
                        ? Double(categories.firstIndex(of: label(point.x)) ?? 0)
                        : value
                case .string:
                    position = Double(categories.firstIndex(of: label(point.x)) ?? 0)
                }
                return WorkspaceChartDataPoint(
                    id: "\(seriesIndex)-\(pointIndex)",
                    seriesIndex: seriesIndex,
                    pointIndex: pointIndex,
                    series: series.name,
                    x: position,
                    y: point.y
                )
            }
        }
        return points.sorted {
            if $0.seriesIndex != $1.seriesIndex { return $0.seriesIndex < $1.seriesIndex }
            return categorical ? $0.pointIndex < $1.pointIndex : $0.x < $1.x
        }
    }

    private var categoryLabels: [String] {
        var labels: [String] = []
        for point in data.series.flatMap(\.points) {
            let value = label(point.x)
            if !labels.contains(value) { labels.append(value) }
        }
        return labels
    }

    private var xDomain: ClosedRange<Double> {
        if data.kind == .bar || data.series.flatMap(\.points).contains(where: {
            if case .string = $0.x { true } else { false }
        }) {
            let count = Double(max(categoryLabels.count, 1))
            return -0.5...(count - 0.5)
        }
        let values = chartPoints.map(\.x)
        guard let minimum = values.min(), let maximum = values.max() else { return 0...1 }
        return minimum == maximum ? (minimum - 0.5)...(maximum + 0.5) : minimum...maximum
    }

    private func xAxisValues(maxLabels: Int) -> [Double] {
        if data.kind == .bar || data.series.flatMap(\.points).contains(where: {
            if case .string = $0.x { true } else { false }
        }) {
            let count = categoryLabels.count
            let ticks = min(count, maxLabels)
            guard ticks > 1 else { return count == 0 ? [] : [0] }
            return (0..<ticks).map { (Double($0) * Double(count - 1) / Double(ticks - 1)).rounded() }
        }
        let range = xDomain
        let intervals = min(4, max(1, maxLabels - 1))
        return (0...intervals).map { range.lowerBound + (range.upperBound - range.lowerBound) * Double($0) / Double(intervals) }
    }

    private var chartSummary: String {
        let kind: JarvisWorkspaceLocalizationKey
        switch data.kind {
        case .line: kind = .chartLine
        case .bar: kind = .chartBar
        case .area: kind = .chartArea
        }
        let summary = data.series.map { series in
            let unit = GeneratedChartSeriesUnit.parse(seriesName: series.name)
            guard let minimum = series.points.map(\.y).min(),
                  let maximum = series.points.map(\.y).max() else {
                return formatted(.chartNoValues, series.name)
            }
            return formatted(
                .chartRange,
                series.name,
                GeneratedChartSeriesUnit.formatValue(minimum, unit: unit.unit, locale: language.locale),
                GeneratedChartSeriesUnit.formatValue(maximum, unit: unit.unit, locale: language.locale)
            )
        }.joined(separator: ". ")
        return formatted(.chartSummary, text(kind), summary)
    }

    private func xLabel(_ value: Double) -> String {
        if data.kind == .bar || data.series.flatMap(\.points).contains(where: {
            if case .string = $0.x { true } else { false }
        }) {
            let index = Int(value.rounded())
            guard categoryLabels.indices.contains(index) else { return "" }
            return categoryLabels[index]
        }
        return formatNumber(value)
    }

    private func label(_ coordinate: GeneratedChartPoint.Coordinate) -> String {
        switch coordinate {
        case .number(let value): formatNumber(value)
        case .string(let value): value
        }
    }

    private func formatNumber(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0...2)).locale(language.locale))
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }

    private func formatted(_ key: JarvisWorkspaceLocalizationKey, _ arguments: CVarArg...) -> String {
        JarvisWorkspaceLocalization.formatted(key, language: language, arguments: arguments)
    }
}

private struct WorkspaceChartDataPoint: Identifiable {
    let id: String
    let seriesIndex: Int
    let pointIndex: Int
    let series: String
    let x: Double
    let y: Double
}

private struct TaskCardRenderer: View {
    let data: GeneratedTaskCardData

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            Text(data.title)
                .font(JarvisFont.font(.title, weight: .semibold))
            Label(data.state.capitalized, systemImage: "checkmark.circle")
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(JarvisTextTone.secondary.style)
            if let summary = data.summary {
                Text(summary)
                    .font(JarvisFont.font(.body))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct StatusRenderer: View {
    let data: GeneratedStatusData
    let language: JarvisAppLanguage

    var body: some View {
        JarvisThemeHStack(alignment: .top, spacing: .medium) {
            Image(systemName: symbol(for: data.state))
                .font(.system(size: JarvisSwiftUITheme.baseline.size.icon))
                .foregroundStyle(color(for: data.state))
                .accessibilityHidden(true)
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(data.label)
                    .font(JarvisFont.font(.title))
                if let value = data.value {
                    Text(value)
                        .font(JarvisFont.font(.body))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
                Text(statusTitle)
                    .font(JarvisFont.font(.bodySmall, weight: .medium))
                    .foregroundStyle(color(for: data.state))
            }
        }
    }

    private var statusTitle: String {
        let key: JarvisWorkspaceLocalizationKey
        switch data.state {
        case .ok: key = .statusOK
        case .warning: key = .statusWarning
        case .error: key = .statusError
        case .unknown: key = .statusUnknown
        }
        return JarvisWorkspaceLocalization.string(key, language: language)
    }

    private func symbol(for state: GeneratedStatusData.State) -> String {
        switch state {
        case .ok: "checkmark.circle.fill"
        case .warning: "exclamationmark.triangle.fill"
        case .error: "xmark.octagon.fill"
        case .unknown: "questionmark.circle"
        }
    }

    private func color(for state: GeneratedStatusData.State) -> Color {
        switch state {
        case .ok: .green
        case .warning: .orange
        case .error: .red
        case .unknown: .secondary
        }
    }
}

private struct ImageRenderer: View {
    @Environment(\.jarvisTheme) private var theme
    let data: GeneratedImageData
    let previewImage: Image?
    let language: JarvisAppLanguage

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .large) {
            ForEach(Array(data.images.enumerated()), id: \.offset) { _, image in
                if let previewImage {
                    previewImage
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, minHeight: GeneratedWorkspaceMetrics.emptyStateHeight)
                        .clipShape(RoundedRectangle(cornerRadius: theme.radius.card))
                        .accessibilityLabel(image.alt)
                } else if let url = URL(string: image.url) {
                    AsyncImage(url: url) { phase in
                        switch phase {
                        case .success(let loaded):
                            loaded
                                .resizable()
                                .scaledToFit()
                        case .failure:
                            Label(text(.imageUnavailable), systemImage: "photo")
                                .foregroundStyle(JarvisTextTone.secondary.style)
                                .frame(maxWidth: .infinity, minHeight: GeneratedWorkspaceMetrics.emptyStateHeight)
                        case .empty:
                            JarvisLoadingPlaceholder(shape: .block, label: text(.loadingImage))
                                .frame(maxWidth: .infinity, minHeight: GeneratedWorkspaceMetrics.emptyStateHeight)
                        @unknown default:
                            Label(text(.imageUnavailable), systemImage: "photo")
                                .foregroundStyle(JarvisTextTone.secondary.style)
                                .frame(maxWidth: .infinity, minHeight: GeneratedWorkspaceMetrics.emptyStateHeight)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: theme.radius.card))
                    .accessibilityLabel(image.alt)
                }
            }
        }
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}

/// A view this version of the app has no renderer for. The title is the view's own and is shown by the page that
/// presents it, so this says only why there is nothing to draw.
private struct UnsupportedRenderer: View {
    let kind: String
    let language: JarvisAppLanguage

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            Label(kind, systemImage: "rectangle.slash")
                .font(JarvisFont.font(.bodySmall))
            Text(text(.nativeUnavailable))
                .font(JarvisFont.font(.body))
                .foregroundStyle(JarvisTextTone.secondary.style)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}

/// Which notes a search matched. The backend names them by an opaque id, so the card gives the count and the search
/// and sends the owner to the graph in Notes.
private struct KnowledgeGraphRenderer: View {
    let data: GeneratedKnowledgeGraphData
    let language: JarvisAppLanguage
    let onOpenNotes: () -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            Text(JarvisWorkspaceLocalization.formatted(.knowledgeGraphQuery, language: language, arguments: [data.query]))
                .font(JarvisFont.font(.body))
            Text(JarvisWorkspaceLocalization.formatted(.knowledgeGraphCount, language: language, arguments: [data.highlight.count]))
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(JarvisTextTone.secondary.style)
            JarvisLabelledButton(
                title: JarvisWorkspaceLocalization.string(.openNotes, language: language),
                systemImage: "arrow.up.right",
                identifier: "workspace.knowledgeGraph.openNotes",
                action: onOpenNotes
            )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Numbered code wraps inside Voice windows and scrolls horizontally in the workspace.
private struct CodeRenderer: View {
    let data: GeneratedCodeData
    let fitsVoiceWindow: Bool

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if !data.location.isEmpty {
                Text(data.location)
                    .font(JarvisFont.font(.caption))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .textSelection(.enabled)
            }
            if fitsVoiceWindow {
                lines
            } else {
                ScrollView(.horizontal) { lines }.scrollIndicators(.hidden)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var lines: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(data.displayLines) { line in
                JarvisThemeHStack(alignment: .firstTextBaseline, spacing: .medium) {
                    Text(line.isHighlighted ? "›" : " ")
                        .font(JarvisFont.font(.bodySmall, weight: .semibold, mono: true))
                        .foregroundStyle(JarvisTextTone.primary.style)
                        .accessibilityHidden(true)
                    Text("\(line.number)")
                        .font(JarvisFont.font(.code))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .frame(minWidth: GeneratedWorkspaceMetrics.codeLineNumberWidth, alignment: .trailing)
                    Text(line.text.isEmpty ? " " : line.text)
                        .font(JarvisFont.font(.bodySmall, mono: true))
                        .foregroundStyle(JarvisTextTone.primary.style)
                        .fixedSize(horizontal: !fitsVoiceWindow, vertical: true)
                }
                .padding(.vertical, GeneratedWorkspaceMetrics.codeLineVerticalInset)
                .background(line.isHighlighted ? Color.primary.opacity(0.1) : .clear)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct GeneratedActionControl: View {
    let action: GeneratedViewAction
    let runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    let onAction: (GeneratedViewAction) -> Void

    var body: some View {
        if let title = title, runtime.canPerform(action) {
            JarvisLabelledButton(title: title, systemImage: symbol) { onAction(action) }
        } else {
            Label(title ?? text(.actionUnavailable), systemImage: "xmark.circle")
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityLabel(formatted(.actionUnavailableOnPhone, title ?? text(.actionUnavailable)))
        }
    }

    private var title: String? {
        switch action {
        case .openRoute(let route):
            switch GeneratedViewRoute(route: route) {
            case .home: text(.openHome)
            case .usage: text(.openUsage)
            case .settings: text(.openSettings)
            case .factoryTask: text(.openTask)
            case .factoryProject, .factoryRelease: text(.openFactory)
            case nil: formatted(.routeUnavailable, route)
            }
        case .openLink(_, let label):
            label
        case .callTool(let tool):
            formatted(.toolUnavailableLabel, tool)
        case .window(let windowAction):
            switch windowAction.operation {
            case .focus: text(.focusView)
            case .restore: text(.restoreView)
            case .close: text(.closeView)
            case .minimise: text(.minimiseView)
            case .move: text(.moveView)
            case .resize: text(.resizeView)
            }
        }
    }

    private var symbol: String {
        switch action {
        case .openRoute: "arrow.up.right"
        case .openLink: "link"
        case .callTool: "wrench"
        case .window(let windowAction):
            switch windowAction.operation {
            case .focus: "arrow.up.forward.app"
            case .restore: "arrow.up.left.and.arrow.down.right"
            case .close: "xmark"
            case .minimise: "minus"
            case .move, .resize: "arrow.up.left.and.arrow.down.right"
            }
        }
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }

    private func formatted(_ key: JarvisWorkspaceLocalizationKey, _ arguments: CVarArg...) -> String {
        JarvisWorkspaceLocalization.formatted(key, language: language, arguments: arguments)
    }
}

extension GeneratedView {
    func workspaceTitle(language: JarvisAppLanguage) -> String {
        switch self {
        case .table(let value): value.title
        case .list(let value): value.title
        case .map(let value): value.title
        case .detail(let value): value.title
        case .text(let value): value.title
        case .timeline(let value): value.title
        case .chart(let value): value.title
        case .taskCard(let value): value.title
        case .status(let value): value.title
        case .image(let value): value.title
        case .htmlApp(let value): value.title
        case .knowledgeGraph(let value): value.title
        case .code(let value): value.title
        case .unsupportedVersion, .unknown:
            JarvisWorkspaceLocalization.string(.generatedView, language: language)
        }
    }

    var workspaceActions: [GeneratedViewAction] {
        switch self {
        case .table(let value): value.actions ?? []
        case .list(let value): value.actions ?? []
        case .map(let value): value.actions ?? []
        case .detail(let value): value.actions ?? []
        case .text(let value): value.actions ?? []
        case .timeline(let value): value.actions ?? []
        case .chart(let value): value.actions ?? []
        case .taskCard(let value): value.actions ?? []
        case .status(let value): value.actions ?? []
        case .image(let value): value.actions ?? []
        case .htmlApp(let value): value.actions ?? []
        case .knowledgeGraph(let value): value.actions ?? []
        case .code(let value): value.actions ?? []
        case .unsupportedVersion, .unknown: []
        }
    }
}

private func display(_ value: JSONValue, language: JarvisAppLanguage) -> String {
    switch value {
    case .string(let value): value
    case .number(let value): value.formatted(.number.precision(.fractionLength(0...2)).locale(language.locale))
    case .bool(let value):
        JarvisWorkspaceLocalization.string(value ? .yes : .no, language: language)
    case .null: "—"
    case .array, .object: JarvisWorkspaceLocalization.string(.value, language: language)
    }
}

#if DEBUG
private enum GeneratedWorkspacePreviewSamples {
    private static let payloads = [
        """
        {"version":1,"title":"Synthetic table","renderer":"table","source":{"id":"fixture","status":"complete"},"data":{"columns":["Item","State"],"rows":[["Notes","Ready"],["Voice","Paused"]]}}
        """,
        """
        {"version":1,"title":"Synthetic list","renderer":"list","source":{"id":"fixture","status":"complete"},"data":{"items":[{"title":"Workspace item","description":"Synthetic description","details":[{"label":"State","value":"Ready"}]}]}}
        """,
        """
        {"version":1,"title":"Synthetic detail","renderer":"detail","source":{"id":"fixture","status":"complete"},"data":{"fields":[{"label":"Owner","value":"Synthetic"},{"label":"State","value":"Ready"}]}}
        """,
        """
        {"version":1,"title":"Synthetic text","renderer":"text","source":{"id":"fixture","status":"complete"},"data":{"format":"markdown","content":"**Synthetic** generated content."}}
        """,
        """
        {"version":1,"title":"Synthetic timeline","renderer":"timeline","source":{"id":"fixture","status":"complete"},"data":{"events":[{"at":"Today","title":"Created","description":"Synthetic event"},{"at":"Earlier","title":"Updated"}]}}
        """,
        """
        {"version":1,"title":"Synthetic chart","renderer":"chart","source":{"id":"fixture","status":"complete"},"data":{"kind":"line","series":[{"name":"Sample series","points":[{"x":"A","y":2},{"x":"B","y":5},{"x":"C","y":3}]}]}}
        """,
        """
        {"version":1,"title":"Synthetic task","renderer":"task-card","source":{"id":"fixture","status":"complete"},"data":{"id":"fixture-task","title":"Synthetic task","state":"ready","summary":"No owner data."}}
        """,
        """
        {"version":1,"title":"Synthetic status","renderer":"status","source":{"id":"fixture","status":"complete"},"data":{"label":"Service","value":"Available","state":"ok"}}
        """,
        """
        {"version":1,"title":"Synthetic image","renderer":"image","source":{"id":"fixture","status":"complete"},"data":{"images":[{"url":"https://fixture.blob.core.windows.net/synthetic.png","alt":"Synthetic image"}]}}
        """,
        """
        {"version":1,"title":"Synthetic HTML app","renderer":"html-app","source":{"id":"fixture","status":"complete"},"data":{"artifactId":"123e4567-e89b-42d3-a456-426614174000"}}
        """,
        """
        {"version":1,"title":"Synthetic graph","renderer":"knowledge-graph","source":{"id":"fixture","status":"complete"},"data":{"query":"synthetic query","highlight":[]}}
        """,
        """
        {"version":1,"title":"Synthetic code","renderer":"code","source":{"id":"fixture","status":"complete"},"data":{"repo":"example/project","path":"src/example.swift","content":"let sample = true\\n","startLine":1}}
        """,
        """
        {"version":1,"title":"Future renderer","renderer":"future-card","source":{"id":"fixture","status":"complete"},"data":{"sample":true}}
        """,
        """
        {"version":2,"title":"Future version","renderer":"text","source":{"id":"fixture","status":"complete"},"data":{"format":"plain","content":"Synthetic unsupported version."}}
        """,
    ]

    static var views: [GeneratedView] {
        payloads.compactMap { payload in
            let decoder = JSONDecoder()
            decoder.userInfo[GeneratedViewDecodingContext.trustedBlobHostKey] = "fixture.blob.core.windows.net"
            return try? decoder.decode(GeneratedView.self, from: Data(payload.utf8))
        }
    }
}

private struct GeneratedWorkspacePreviewGallery: View {
    @Environment(\.jarvisTheme) private var theme
    @StateObject private var runtime = WorkspaceRuntime(client: nil)

    private var language: JarvisAppLanguage {
        .default
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .large) {
                    ForEach(Array(GeneratedWorkspacePreviewSamples.views.enumerated()), id: \.offset) { _, view in
                        GeneratedViewContent(
                            view: view,
                            runtime: runtime,
                            language: language,
                            previewImage: JarvisIconName.photo.image,
                            onAction: { _ in }
                        )
                        .padding(GeneratedWorkspaceMetrics.contentInset)
                        .background {
                            JarvisGlassSurface()
                                .clipShape(RoundedRectangle(cornerRadius: theme.radius.card))
                        }
                    }
                }
                .padding(GeneratedWorkspaceMetrics.contentInset)
            }
            .navigationTitle(JarvisWorkspaceLocalization.string(.generatedView, language: language))
        }
        .environment(\.locale, language.locale)
    }
}

#Preview("Generated workspace renderers") {
    GeneratedWorkspacePreviewGallery()
}
#endif
