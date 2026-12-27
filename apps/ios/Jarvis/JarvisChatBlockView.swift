import Charts
import JarvisCore
import SwiftUI

private enum JarvisChatBlockMetrics {
    static let contentInset: CGFloat = 20
    static let emptyStateHeight: CGFloat = 180
    static let chatVisualPreviewMaxHeight: CGFloat = 280
}

private struct JarvisWorkspaceRuntimeKey: EnvironmentKey {
    static let defaultValue: WorkspaceRuntime? = nil
}

extension EnvironmentValues {
    /// The runtime that opens app routes for generated content shown outside the workspace sheet.
    var jarvisWorkspaceRuntime: WorkspaceRuntime? {
        get { self[JarvisWorkspaceRuntimeKey.self] }
        set { self[JarvisWorkspaceRuntimeKey.self] = newValue }
    }
}

private struct JarvisHiddenHTMLDeliveriesKey: EnvironmentKey {
    static let defaultValue: [HTMLDeliveryHide] = []
}

extension EnvironmentValues {
    /// The saved Voice visuals whose live window is on screen right now; Chat leaves exactly these out of its replay.
    var jarvisHiddenHTMLDeliveries: [HTMLDeliveryHide] {
        get { self[JarvisHiddenHTMLDeliveriesKey.self] }
        set { self[JarvisHiddenHTMLDeliveriesKey.self] = newValue }
    }
}

/// One generated block inside an assistant message. It scrolls with the thread, has no handle, close button or
/// dimming, and draws only from the stored block, so it never changes after the reply was written.
struct JarvisChatBlockView<Lead: View>: View {
    @Environment(\.jarvisTheme) private var theme
    private var maximumReadingWidth: CGFloat { 560 }

    let block: ChatBlock
    let language: JarvisAppLanguage
    @Binding var showsData: Bool
    let hasLead: Bool
    let leadIsTitle: Bool
    var isExpanded = false
    var nativeResult: ChatNativeResult? = nil
    var onOpenNativeResult: ((ChatNativeResult) -> Void)? = nil
    let toggleWindow: () -> Void
    @ViewBuilder let lead: () -> Lead

    @Environment(\.jarvisWorkspaceRuntime) private var runtime
    @Environment(\.openURL) private var openURL
    @State private var notice: String?

    private var locale: Locale { language.locale }

    var body: some View {
        if isExpanded { expandedWindow } else { inlineWindow }
    }

    private var inlineWindow: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if hasLead {
                HStack(alignment: .top) {
                    lead().frame(maxWidth: .infinity, alignment: .leading)
                    if !showsHeading { expandButton }
                }
            }
            if showsHeading {
                HStack {
                    Text(heading).font(JarvisFont.font(.heading)).accessibilityAddTraits(.isHeader)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    expandButton
                }
            }
            if !hasLead && !showsHeading {
                HStack { Spacer(); expandButton }
            }
            preview
            nativeResultButton
            if block.source.isPartial {
                Label(block.source.reason ?? text(.blockPartial), systemImage: "exclamationmark.triangle")
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
            if showsData, let table = dataTable {
                ChatBlockDataTable(table: table, language: language)
            }
            if let notice {
                Text(notice)
                    .font(JarvisFont.font(.caption))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityAddTraits(.updatesFrequently)
            }
        }
        .frame(maxWidth: maximumReadingWidth, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.block.\(block.id)")
        .contextMenu { menuItems }
    }

    private var expandedWindow: some View {
        VStack(spacing: 0) {
            HStack(spacing: theme.spacing.small) {
                Text(heading).font(JarvisFont.font(.heading)).lineLimit(1).accessibilityAddTraits(.isHeader)
                Spacer()
                nativeResultButton
                JarvisSheetCloseButton(title: text(.close), action: toggleWindow)
                    .accessibilityIdentifier("chat.block.close.\(block.id)")
            }
            .padding(.horizontal, JarvisChatBlockMetrics.contentInset)
            if case .view(.htmlApp) = block.content {
                content(fullScreen: true)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    content(fullScreen: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(JarvisChatBlockMetrics.contentInset)
                }
            }
        }
        .background { JarvisScreenBackground() }
    }

    private var showsHeading: Bool {
        if case .view(.map) = block.content { return false }
        return !leadIsTitle
    }

    /// A forecast names its place and date from its own data, so the heading can never disagree with the values.
    private var heading: String {
        if case .forecast(let forecast) = block.content {
            let date = ChatBlockFormatting.forecastDate(forecast.date, locale: locale) ?? forecast.date
            return "\(forecast.place) · \(date)"
        }
        return block.title
    }

    private var sourceLine: String {
        let issued = ChatBlockFormatting.issuedText(block.source.issuedAt, locale: locale) ?? block.source.issuedAt
        return String(format: text(.blockSourceLine), block.source.label, issued)
    }

    @ViewBuilder private var preview: some View {
        switch block.content {
        case .view(.map), .view(.htmlApp):
            content(fullScreen: false)
        // Words are an ordinary answer: shown in full, never cut off and never opened as a window.
        case .view where block.isPlainText:
            content(fullScreen: false)
                .fixedSize(horizontal: false, vertical: true)
        default:
            content(fullScreen: false)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxHeight: JarvisChatBlockMetrics.chatVisualPreviewMaxHeight, alignment: .top)
                .clipped()
        }
    }

    @ViewBuilder private func content(fullScreen: Bool) -> some View {
        switch block.content {
        case .forecast(let forecast):
            ChatBlockForecastView(forecast: forecast, summary: block.summary, language: language)
        case .chart(let chart):
            ChatBlockChartView(chart: chart, summary: block.summary, language: language)
        case .view(let view):
            if let runtime {
                GeneratedViewContent(
                    view: view,
                    runtime: runtime,
                    language: language,
                    previewImage: nil,
                    artifactVersion: block.artifactVersion,
                    isInlineChat: !fullScreen,
                    fullScreenHTML: fullScreen,
                    onAction: perform
                )
            } else {
                unsupported
            }
        case .imageArtifact(let id):
            if let runtime {
                ChatImageArtifact(id: id, title: block.title, language: language, runtime: runtime)
            } else { unsupported }
        case .unsupported:
            unsupported
        }
    }

    private var unsupported: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            Text(block.summary)
                .font(JarvisFont.font(.body))
                .foregroundStyle(JarvisTextTone.primary.style)
            Label(text(.blockUnsupported), systemImage: "exclamationmark.circle")
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(JarvisTextTone.secondary.style)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var expandButton: some View {
        if block.canOpenWindow {
            JarvisIconButton(title: "\(text(.blockExpandVisual)), \(block.title)", systemImage: "arrow.up.left.and.arrow.down.right",
                             identifier: "chat.block.open.\(block.id)", showsBackground: false) {
                toggleWindow()
            }
        }
    }

    @ViewBuilder private var nativeResultButton: some View {
        if let nativeResult, let onOpenNativeResult, ChatNativeResult.isEligibleTargetBlock(block) {
            JarvisLabelledButton(
                title: Self.nativeResultTitle(nativeResult),
                systemImage: Self.nativeResultIcon(nativeResult),
                identifier: "chat.block.native.\(block.id)",
                isCompact: true
            ) {
                onOpenNativeResult(nativeResult)
            }
        }
    }

    fileprivate static func nativeResultTitle(_ result: ChatNativeResult) -> String {
        switch result.payload {
        case .task:
            return "Open task"
        case .calendar, .calendarSchedule:
            let count = result.payload.calendarLink?.events.count ?? 0
            return count == 1 ? "Open event" : "Open events (\(count))"
        case .training:
            return "Explore training"
        case .cost(let link):
            switch link.source {
            case .usage: return "Explore usage"
            case .azure: return "Open Azure billing"
            }
        }
    }

    private static func nativeResultIcon(_ result: ChatNativeResult) -> String {
        switch result.payload {
        case .task: return "checklist"
        case .calendar, .calendarSchedule: return "calendar"
        case .training: return "figure.strengthtraining.traditional"
        case .cost(let link):
            switch link.source {
            case .usage: return "chart.bar.xaxis"
            case .azure: return "creditcard"
            }
        }
    }

    @ViewBuilder private var menuItems: some View {
        Section {
            if dataTable != nil {
                Button {
                    showsData.toggle()
                } label: {
                    Label(text(showsData ? .blockHideData : .blockViewData), systemImage: "tablecells")
                }
            }
            Button(action: copyData) {
                Label(text(.blockCopyData), systemImage: "doc.on.doc")
            }
        } header: {
            Text(sourceLine)
        }
    }

    /// The values behind a chart or a forecast as rows. A list or table block already shows its rows.
    private var dataTable: ChatBlockChart.Table? {
        switch block.content {
        case .chart(let chart):
            return chart.table(locale: locale, missing: text(.blockMissing))
        case .forecast(let forecast):
            let date = ChatBlockFormatting.forecastDate(forecast.date, locale: locale) ?? forecast.date
            let labels = ForecastDataLabels(
                place: text(.blockFieldPlace),
                date: text(.blockFieldDate),
                conditions: text(.blockFieldConditions),
                high: text(.blockFieldHigh),
                low: text(.blockFieldLow),
                rainChance: text(.blockFieldRainChance)
            )
            return ChatBlockChart.Table(
                header: [text(.blockFieldHeader), text(.blockValueHeader)],
                rows: forecast.dataRows(labels: labels, dateText: date, locale: locale, missing: text(.blockMissing))
            )
        case .view, .imageArtifact, .unsupported:
            return nil
        }
    }

    private func copyData() {
        UIPasteboard.general.string = block.plainText(
            locale: locale,
            missing: text(.blockMissing),
            sourceLine: sourceLine
        )
        notice = text(.blockCopied)
        AccessibilityNotification.Announcement(text(.blockCopied)).post()
    }

    private func perform(_ action: GeneratedViewAction) {
        guard let runtime else { return }
        notice = performGeneratedViewAction(action, runtime: runtime, language: language, openURL: openURL)
    }

    private func text(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: language)
    }
}

/// A calendar write in place of its list panel (`ChatCalendarReceipt`): the lines as ordinary selectable text when
/// no reply says them, and the action that opens the verified events.
struct JarvisChatCalendarReceiptRow: View {
    let block: ChatBlock
    let receipt: ChatCalendarReceipt
    /// Nil under a reply that already says what was written.
    let lines: String?
    /// Set when the message has several writes, so each action says which event it opens.
    let namesEvent: Bool
    let onOpen: (ChatNativeResult) -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            if let lines {
                JarvisSelectableReply(text: lines, identifier: "chat.block.text.\(block.id)", rendersMarkdown: false)
            }
            JarvisLabelledButton(
                title: title,
                systemImage: "calendar",
                identifier: "chat.block.native.\(block.id)",
                isCompact: true,
                accessibilityTitle: "\(action), \(receipt.items.map(\.title).joined(separator: ", "))"
            ) {
                onOpen(receipt.result)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.block.\(block.id)")
    }

    private var action: String { JarvisChatBlockView<EmptyView>.nativeResultTitle(receipt.result) }

    private var title: String {
        if namesEvent, receipt.items.count == 1, let item = receipt.items.first { return item.title }
        return action
    }
}

private struct ChatImageArtifact: View {
    let id: String
    let title: String
    let language: JarvisAppLanguage
    let runtime: WorkspaceRuntime
    @State private var url: URL?
    @State private var failed = false
    @State private var retry = 0

    var body: some View {
        Group {
            if let url {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image):
                        image.resizable().scaledToFit().accessibilityLabel(title)
                    case .failure: retryButton
                    default: loading
                    }
                }
            } else if failed { retryButton }
            else { loading }
        }
        .task(id: "\(id)-\(retry)") {
            url = nil
            failed = false
            do { url = try await runtime.imageArtifactURL(id: id) }
            catch { if !Task.isCancelled { failed = true } }
        }
    }

    private var loading: some View {
        JarvisLoadingPlaceholder(shape: .block, label: JarvisWorkspaceLocalization.string(.loadingImage, language: language))
            .frame(maxWidth: .infinity, minHeight: JarvisChatBlockMetrics.emptyStateHeight)
    }

    private var retryButton: some View {
        VStack {
            Text(JarvisWorkspaceLocalization.string(.imageUnavailable, language: language))
            JarvisLabelledButton(title: JarvisWorkspaceLocalization.string(.retry, language: language)) { retry += 1 }
        }
    }
}

private struct ChatBlockForecastView: View {
    let forecast: ChatBlockForecast
    let summary: String
    let language: JarvisAppLanguage

    private var locale: Locale { language.locale }

    var body: some View {
        JarvisThemeHStack(alignment: .center, spacing: .large) {
            Image(systemName: ChatBlockFormatting.symbolName(for: forecast.symbol))
                .font(JarvisFont.font(.numXL))
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityHidden(true)
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                if forecast.hasTemperature {
                    Text(forecast.highLowText(locale: locale))
                        .font(JarvisFont.font(.numLG, weight: .semibold))
                } else {
                    Text(text(.blockNotAvailable))
                        .font(JarvisFont.font(.heading))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                }
                Text(forecast.conditions)
                    .font(JarvisFont.font(.body))
                if let chance = forecast.rainChancePercent {
                    Text(String(
                        format: text(.blockRainChance),
                        ChatBlockFormatting.value(chance, unit: "%", locale: locale)
                    ))
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary)
    }

    private func text(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: language)
    }
}

private struct ChatBlockDataTable: View {
    @Environment(\.jarvisTheme) private var theme
    let table: ChatBlockChart.Table
    let language: JarvisAppLanguage

    var body: some View {
        ScrollView(.horizontal) {
            Grid(
                alignment: .leading,
                horizontalSpacing: theme.spacing.large,
                verticalSpacing: theme.spacing.xSmall
            ) {
                GridRow {
                    ForEach(Array(table.header.enumerated()), id: \.offset) { _, title in
                        Text(title)
                            .font(JarvisFont.font(.caption, weight: .semibold))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                    }
                }
                ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                    GridRow {
                        ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                            Text(cell).font(JarvisFont.font(.caption))
                        }
                    }
                }
            }
        }
        .scrollIndicators(.hidden)
        .accessibilityLabel(JarvisChatLocalization.string(.blockDataTable, language: language))
    }
}

private struct ChatBlockPlotPoint: Identifiable {
    let id: String
    let seriesIndex: Int
    let seriesName: String
    /// Points of one run are joined; a missing value ends the run, so a gap stays a gap.
    let run: String
    let label: String
    let value: Double
}

private struct ChatBlockChartView: View {
    let chart: ChatBlockChart
    let summary: String
    let language: JarvisAppLanguage

    @State private var selectedLabel: String?

    private var locale: Locale { language.locale }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                ForEach(Array(chart.panels.enumerated()), id: \.offset) { index, panel in
                    ChatBlockChartPanelView(
                        panel: panel,
                        panelIndex: index,
                        isLast: index == chart.panels.count - 1,
                        chart: chart,
                        allLabels: chart.labels(locale: locale),
                        language: language,
                        selectedLabel: $selectedLabel
                    )
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(summary)
            .accessibilityValue(accessibilityValue)
            readout
        }
    }

    private var readout: some View {
        Text(readoutText)
            .font(JarvisFont.font(.caption))
            .foregroundStyle(selectedLabel == nil ? .secondary : .primary)
            .accessibilityHidden(true)
    }

    private var readoutText: String {
        guard let selectedLabel else { return text(.blockSelectHint) }
        let values = chart.panels.flatMap { panel in
            panel.series.map { series -> String in
                let point = series.points.first {
                    ChatBlockChartPanel.label(for: $0.x, locale: locale) == selectedLabel
                }
                let value = point?.y.map { ChatBlockFormatting.value($0, unit: panel.unit, locale: locale) }
                return "\(series.name) \(value ?? text(.blockMissing))"
            }
        }
        return String(format: text(.blockSelected), selectedLabel, values.joined(separator: " · "))
    }

    private var accessibilityValue: String {
        chart.panels.map {
            $0.dataDescription(xLabel: chart.xLabel, locale: locale, missing: text(.blockMissing))
        }.joined(separator: " ")
    }

    private func text(_ key: JarvisChatLocalizationKey) -> String {
        JarvisChatLocalization.string(key, language: language)
    }
}

private struct ChatBlockChartPanelView: View {
    let panel: ChatBlockChartPanel
    let panelIndex: Int
    let isLast: Bool
    let chart: ChatBlockChart
    let allLabels: [String]
    let language: JarvisAppLanguage
    @Binding var selectedLabel: String?

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var locale: Locale { language.locale }
    private var labels: [String] { panel.labels(locale: locale) }
    private var showsPointValues: Bool { labels.count <= 6 && !dynamicTypeSize.isAccessibilitySize }
    private static let symbols: [BasicChartSymbolShape] = [.circle, .square, .triangle, .diamond]
    private static let legendSymbols = ["circle.fill", "square.fill", "triangle.fill", "diamond.fill"]

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            Text("\(panel.title) (\(panel.unit))")
                .font(JarvisFont.font(.subheading))
            if panel.series.count > 1 || panel.series.first?.name != panel.title {
                legend
            }
            if panel.hasValues {
                plot
            } else {
                Label(JarvisChatLocalization.string(.blockNoValues, language: language), systemImage: "chart.xyaxis.line")
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
    }

    private var legend: some View {
        JarvisThemeHStack(spacing: .medium) {
            ForEach(Array(panel.series.enumerated()), id: \.offset) { index, series in
                Label(series.name, systemImage: Self.legendSymbols[index % Self.legendSymbols.count])
                    .font(JarvisFont.font(.caption))
                    .foregroundStyle(color(index))
                    .labelStyle(.titleAndIcon)
            }
        }
    }

    private func color(_ seriesIndex: Int) -> Color {
        let colors = JarvisChartStyle.seriesColors
        return colors[(panelIndex + seriesIndex) % colors.count]
    }

    private var plotPoints: [ChatBlockPlotPoint] {
        var points: [ChatBlockPlotPoint] = []
        for (seriesIndex, series) in panel.series.enumerated() {
            var run = 0
            for (pointIndex, point) in series.points.enumerated() {
                guard let value = point.y else {
                    run += 1
                    continue
                }
                points.append(ChatBlockPlotPoint(
                    id: "\(seriesIndex)-\(pointIndex)",
                    seriesIndex: seriesIndex,
                    seriesName: series.name,
                    run: "\(seriesIndex)-\(run)",
                    label: ChatBlockChartPanel.label(for: point.x, locale: locale),
                    value: value
                ))
            }
        }
        return points
    }

    private var axisLabels: [String] {
        let stride = max(1, Int((Double(allLabels.count) / 6).rounded(.up)))
        return allLabels.enumerated().filter { $0.offset % stride == 0 }.map(\.element)
    }

    private func valueText(_ value: Double) -> String {
        ChatBlockFormatting.value(value, unit: panel.unit, locale: locale)
    }

    @ChartContentBuilder
    private func marks(for point: ChatBlockPlotPoint) -> some ChartContent {
        if panel.kind == .bar {
            BarMark(
                x: .value(chart.xLabel, point.label),
                y: .value(panel.title, point.value)
            )
            .position(by: .value(JarvisChatLocalization.string(.blockSeries, language: language), point.seriesName))
            .foregroundStyle(color(point.seriesIndex))
            .annotation(position: .top) {
                if showsPointValues { Text(valueText(point.value)).font(JarvisFont.font(.micro)) }
            }
        } else {
            if panel.kind == .area {
                AreaMark(
                    x: .value(chart.xLabel, point.label),
                    y: .value(panel.title, point.value),
                    series: .value(JarvisChatLocalization.string(.blockSeries, language: language), point.run),
                    stacking: .unstacked
                )
                .foregroundStyle(color(point.seriesIndex).opacity(JarvisChartStyle.areaOpacity))
            }
            LineMark(
                x: .value(chart.xLabel, point.label),
                y: .value(panel.title, point.value),
                series: .value(JarvisChatLocalization.string(.blockSeries, language: language), point.run)
            )
            .foregroundStyle(color(point.seriesIndex))
            PointMark(
                x: .value(chart.xLabel, point.label),
                y: .value(panel.title, point.value)
            )
            .symbol(Self.symbols[point.seriesIndex % Self.symbols.count])
            .foregroundStyle(color(point.seriesIndex))
            .annotation(position: .top) {
                if showsPointValues { Text(valueText(point.value)).font(JarvisFont.font(.micro)) }
            }
        }
    }

    private var plot: some View {
        Chart {
            ForEach(plotPoints) { point in
                marks(for: point)
            }
            if let selectedLabel, labels.contains(selectedLabel) {
                RuleMark(x: .value(chart.xLabel, selectedLabel))
                    .foregroundStyle(JarvisTextTone.mutedSecondary)
            }
        }
        .chartXScale(domain: allLabels)
        .chartYScale(domain: panel.domain)
        .chartXSelection(value: $selectedLabel)
        .chartXAxis {
            AxisMarks(values: axisLabels) { value in
                // The last label ends at its tick, so it stays inside the plot instead of being cut at the edge.
                AxisValueLabel(anchor: value.as(String.self) == axisLabels.last ? .topTrailing : .top) {
                    if let label = value.as(String.self) {
                        Text(label)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading) { _ in
                AxisGridLine()
                AxisValueLabel()
            }
        }
        .chartXAxisLabel(isLast ? chart.xLabel : "", alignment: .center)
        .frame(height: dynamicTypeSize.isAccessibilitySize ? 200 : 150)
    }
}
