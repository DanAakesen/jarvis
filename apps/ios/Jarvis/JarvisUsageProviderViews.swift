import JarvisCore
import SwiftUI

/// Wording and number shapes shared by the Azure and GitHub tabs.
struct JarvisProviderUsageFormat {
    let language: JarvisAppLanguage
    let now: Date

    func money(_ value: Double, currency: String?) -> String {
        let formatter = NumberFormatter()
        formatter.locale = language.locale
        if let currency, !currency.isEmpty {
            formatter.numberStyle = .currency
            formatter.currencyCode = currency
        } else {
            formatter.numberStyle = .decimal
        }
        formatter.maximumFractionDigits = abs(value) >= 1000 ? 0 : 2
        formatter.minimumFractionDigits = abs(value) >= 1000 ? 0 : 2
        return formatter.string(from: NSNumber(value: value)) ?? String(format: "%.2f", value)
    }

    /// A cost with its sign: credits and refunds are negative, and a negative is shown with a minus.
    func signedMoney(_ value: Double, currency: String?) -> String {
        value < 0 ? "−" + money(abs(value), currency: currency) : money(value, currency: currency)
    }

    func number(_ value: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = language.locale
        formatter.numberStyle = .decimal
        formatter.maximumFractionDigits = value.rounded() == value ? 0 : 1
        return formatter.string(from: NSNumber(value: value)) ?? "\(value)"
    }

    func percent(_ fraction: Double) -> String {
        "\(Int((fraction * 100).rounded()))%"
    }

    /// `2026-12-11` as "11 Dec". The server's dates are calendar days in its own time zone, so they are shown as is.
    func day(_ value: String) -> String {
        guard let date = Self.dayParser.date(from: value) else { return value }
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.setLocalizedDateFormatFromTemplate("d MMM")
        return formatter.string(from: date)
    }

    /// `2026-12` as "December".
    func month(_ value: String) -> String {
        guard let date = Self.dayParser.date(from: value + "-01") else { return value }
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.setLocalizedDateFormatFromTemplate("LLLL")
        return formatter.string(from: date)
    }

    /// When a figure was read: the time today, otherwise the day and time.
    func instant(_ value: String) -> String {
        guard let date = JarvisUsageDates.instant(value) else { return value }
        let calendar = Calendar.current
        return JarvisInsightsDates.format(
            date, language: language,
            dateStyle: calendar.isDate(date, inSameDayAs: now) ? .none : .short, timeStyle: .short
        )
    }

    func isOld(fetchedAt: String, stale: Bool, lifetime: TimeInterval) -> Bool {
        JarvisUsageFreshness.isOld(fetchedAt: fetchedAt, stale: stale, lifetime: lifetime, now: now)
    }

    func included(_ included: JarvisGitHubUsage.Included, unit: (Double) -> String) -> String {
        if included.isPublishedPlan {
            let plan = included.plan.map { " \($0)" } ?? ""
            let checked = included.checkedOn.map { ", as published on \(day($0))" } ?? ""
            return "of \(unit(included.amount)) included in the\(plan) plan\(checked)"
        }
        return "of \(unit(included.amount)), as set on the server"
    }

    private static let dayParser: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()
}

/// A part the provider could not give, or a whole read that failed: told plainly, never as a zero.
struct JarvisUsagePartNotice: View {
    enum Kind {
        case notConnected(String)
        case unavailable(String)
        case unknownState
        case missingRoute
        case failed(JarvisInsightsFailure)
    }

    let subject: String
    let kind: Kind
    var onRetry: (() -> Void)?

    var body: some View {
        switch kind {
        case .notConnected(let reason):
            JarvisEmptyState(title: "\(subject) is not connected", message: reason.isEmpty ? nil : reason)
        case .unavailable(let reason):
            JarvisFailureNotice(
                title: "\(subject) did not answer",
                message: reason.isEmpty ? "The server could not read it just now." : reason,
                actionTitle: onRetry == nil ? nil : "Try again",
                action: onRetry
            )
        case .unknownState:
            JarvisEmptyState(
                title: "Not shown",
                message: "The server sent a state this version of the app does not know yet."
            )
        case .missingRoute:
            JarvisEmptyState(title: "Not on this server yet", message: "Update the Jarvis server to see \(subject) here.")
        case .failed(let failure):
            JarvisFailureNotice(
                title: "Could not load \(subject)",
                message: jarvisInsightsText(failure.localizationKey, .default),
                actionTitle: onRetry == nil ? nil : "Try again",
                action: onRetry
            )
        }
    }
}

/// When a shown figure was read and, when it is old, why: the server says it is stale, or it is more than twice the
/// cache lifetime old.
struct JarvisUsageReadLine: View {
    let fetchedAt: String
    let isOld: Bool
    var refreshError: String?
    let format: JarvisProviderUsageFormat
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        let read = "Read \(format.instant(fetchedAt))"
        let text = isOld
            ? read + (refreshError.map { ". Old: the last refresh failed (\($0))." } ?? ". Old: may be out of date.")
            : read
        Text(text)
            .jarvisType(.caption)
            .foregroundStyle(isOld ? palette.caution : palette.inkFaint)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// A refresh that failed while older figures stay on screen.
struct JarvisUsageRefreshBanner: View {
    let failure: JarvisInsightsFailure
    let onRetry: () -> Void

    var body: some View {
        let isNetwork = failure == .offline || failure == .timedOut
        JarvisStatusBanner(
            systemImage: isNetwork ? "wifi.slash" : "exclamationmark.triangle",
            title: "Could not refresh",
            message: "Showing what was read before.",
            isBad: !isNetwork,
            actionTitle: "Try again",
            action: onRetry
        )
    }
}

// MARK: Azure

/// The Azure tab: the overview of the whole subscription and the month against the budget, then the `rg-jarvis` bill
/// for the period against the period before, and where the money went. Money is in each part's own currency; nothing
/// is converted.
struct JarvisAzureUsageTab: View {
    let store: JarvisProviderUsageStore
    let client: JarvisUsageClient?
    let key: JarvisProviderUsageStore.AzureKey
    let format: JarvisProviderUsageFormat
    let onGroupBy: (String) -> Void
    let onRetry: () -> Void
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        // While another grouping of the same period loads, the bill and budget already read stay on screen, as long
        // as they still describe today. Nothing is drawn before this client's figures are adopted.
        let slot = store.azureSlotOrSamePeriod(key, for: client, now: format.now)
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let usage = slot.value {
                if let failure = slot.failure {
                    JarvisUsageRefreshBanner(failure: failure, onRetry: onRetry)
                }
                JarvisAzureOverviewPanel(
                    subscription: usage.subscription, budget: usage.budget, format: format, onRetry: onRetry
                ).jarvisTypeBoundary()
                JarvisAzureBillPanel(part: usage.bill, format: format, onRetry: onRetry).jarvisTypeBoundary()
                JarvisAzureGroupsPanel(
                    part: usage.bill, groupBy: usage.groupBy, format: format, onGroupBy: onGroupBy
                ).jarvisTypeBoundary()
            } else if let failure = slot.failure {
                JarvisPanel(title: "Azure usage") {
                    JarvisUsagePartNotice(
                        subject: "Azure usage",
                        kind: failure == .unavailable ? .missingRoute : .failed(failure),
                        onRetry: failure == .unavailable ? nil : onRetry
                    )
                }
            } else {
                JarvisPanel(title: "Azure usage") {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisSkeletonLine(width: theme.spacing.large * 8)
                        JarvisSkeletonLine(height: theme.spacing.large * 5)
                    }
                }
            }
        }
        .jarvisRefreshing(slot.isLoading && slot.value != nil)
        .accessibilityIdentifier("usage.azure")
    }
}

struct JarvisAzureBillPanel: View {
    let part: JarvisUsagePart<JarvisAzureBill>
    let format: JarvisProviderUsageFormat
    let onRetry: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        JarvisPanel(title: part.value?.scope.map { "\($0) bill" } ?? "Azure bill") {
            switch part {
            case .ok(let bill, let fetchedAt, let stale, let refreshError):
                let isOld = format.isOld(fetchedAt: fetchedAt, stale: stale, lifetime: JarvisUsageFreshness.azureLifetime)
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    billHeadline(bill)
                    billNotes(bill)
                    if bill.daily.contains(where: { $0.total > 0 }) {
                        billChart(bill)
                    } else {
                        JarvisEmptyState(title: "Nothing billed", message: "Azure has no cost for these days.")
                    }
                    if let breakdown = bill.breakdown?.value {
                        breakdownRows(breakdown, currency: bill.currency ?? breakdown.currency)
                    }
                    JarvisUsageReadLine(fetchedAt: fetchedAt, isOld: isOld, refreshError: refreshError, format: format)
                }
                .jarvisStale(isOld)
            case .notConnected(let reason):
                JarvisUsagePartNotice(subject: "Azure", kind: .notConnected(reason))
            case .unavailable(let reason):
                JarvisUsagePartNotice(subject: "Azure", kind: .unavailable(reason), onRetry: onRetry)
            case .unknown:
                JarvisUsagePartNotice(subject: "Azure", kind: .unknownState)
            }
        }
        .accessibilityIdentifier("usage.azure.bill")
    }

    private func billHeadline(_ bill: JarvisAzureBill) -> some View {
        let palette = design.palette
        var caption = "\(format.day(bill.from)) – \(format.day(bill.to))"
        if let change = bill.change {
            caption += " · \(change >= 0 ? "+" : "−")\(format.percent(abs(change))) against the \(bill.days) days before"
        } else if !bill.hasComparison {
            caption += " · no comparison: the \(bill.days) days before could not be read"
        } else if bill.previous != nil {
            caption += " · nothing billed the \(bill.days) days before"
        }
        if let billedThrough = bill.billedThrough {
            caption += " · billed through \(format.day(billedThrough))"
        }
        return JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            Text(format.money(bill.total, currency: bill.currency))
                .jarvisType(.numXL)
                .foregroundStyle(palette.ink)
                .accessibilityIdentifier("usage.azure.total")
            Text(caption)
                .jarvisType(.caption)
                .foregroundStyle(palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// What the figure covers, and why it may still move. The subscription is a separate panel and never part of it.
    @ViewBuilder
    private func billNotes(_ bill: JarvisAzureBill) -> some View {
        let palette = design.palette
        let scope = bill.scope.map { "\($0) · " } ?? ""
        let basis = bill.basis == "ActualCost" ? "actual cost" : bill.basis ?? "cost"
        Text(scope + basis)
            .jarvisType(.caption)
            .foregroundStyle(palette.inkMuted)
            .accessibilityIdentifier("usage.azure.scope")
        if bill.delayed == true {
            Text("Azure is behind: the last days are not posted yet, so this figure will grow.")
                .jarvisType(.caption)
                .foregroundStyle(palette.caution)
                .fixedSize(horizontal: false, vertical: true)
        } else if bill.partial == true {
            Text("The period is not over: the figure is what has been posted so far.")
                .jarvisType(.caption)
                .foregroundStyle(palette.inkFaint)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The bill by workload. A credit or refund is a negative cost and is shown as one, not as a smaller bill.
    @ViewBuilder
    private func breakdownRows(_ breakdown: JarvisAzureBreakdown, currency: String?) -> some View {
        if !breakdown.categories.isEmpty {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                Text("By workload")
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkMuted)
                ForEach(breakdown.categories) { category in
                    JarvisKeyValueRow(
                        label: Self.categoryTitle(category.key),
                        value: format.signedMoney(category.cost, currency: currency)
                            + (category.cost < 0 ? " credit" : "")
                    )
                }
            }
            .accessibilityIdentifier("usage.azure.breakdown")
        }
    }

    private static func categoryTitle(_ key: String) -> String {
        switch key {
        case "infrastructure": "Infrastructure"
        case "models": "Models"
        case "voice": "Voice"
        case "factory": "Factory"
        case "shared": "Shared"
        case "unclassified": "Not classified"
        default: key.prefix(1).uppercased() + key.dropFirst()
        }
    }

    @ViewBuilder
    private func billChart(_ bill: JarvisAzureBill) -> some View {
        let colors = seriesColors(count: bill.series.count)
        let buckets = bill.daily.map { day in
            JarvisStackedBarBucket(
                id: day.date,
                label: format.day(day.date),
                segments: day.costs.enumerated().map { index, cost in
                    JarvisStackedBarSegment(id: "\(day.date)-\(index)", value: cost, color: colors[min(index, colors.count - 1)])
                },
                isInProgress: !day.complete
            )
        }
        let peak = bill.daily.map(\.total).max() ?? 0
        JarvisStackedBarChart(
            buckets: buckets,
            topAxisLabel: format.money(peak, currency: bill.currency),
            bottomAxisLabel: "0"
        )
        .accessibilityIdentifier("usage.azure.chart")
        if bill.series.count > 1 {
            JarvisLegend(items: bill.series.enumerated().map { index, name in
                JarvisLegendItem(id: name, title: name, value: nil, color: colors[min(index, colors.count - 1)])
            })
        }
        if bill.daily.contains(where: { !$0.complete }) {
            Text("Faint days are not complete yet: Azure posts cost up to a day late.")
                .jarvisType(.caption)
                .foregroundStyle(design.palette.inkFaint)
        }
    }

    private func seriesColors(count: Int) -> [Color] {
        let palette = design.palette
        return Array([palette.data1, palette.data2, palette.data3, palette.data4, palette.inkFaint].prefix(max(count, 1)))
    }
}

/// The first Azure card: the whole subscription for the period and the month against the budget, as a general
/// overview. They are two scopes with their own period, read time, currency and state, so each keeps its own heading,
/// notice, old-figure mark and retry, and the card never adds or compares them. The `rg-jarvis` bill follows below.
struct JarvisAzureOverviewPanel: View {
    let subscription: JarvisUsagePart<JarvisAzureTotal>?
    let budget: JarvisUsagePart<JarvisAzureBudget>
    let format: JarvisProviderUsageFormat
    let onRetry: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        JarvisPanel(title: "Azure overview") {
            if let subscription {
                subscriptionSection(subscription)
                JarvisDivider()
            }
            budgetSection
            if subscription != nil {
                Text("Two separate figures with their own scope and period: they are not added together or compared.")
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkFaint)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("usage.azure.overview.scopes")
            }
        }
        .accessibilityIdentifier("usage.azure.overview")
    }

    private func heading(_ title: String, scope: String? = nil) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .xxSmall) {
            Text(title)
                .jarvisType(.subheading)
                .foregroundStyle(design.palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if let scope {
                Text(scope)
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: Whole subscription

    private func subscriptionSection(_ part: JarvisUsagePart<JarvisAzureTotal>) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            heading("Whole subscription", scope: "All resource groups, not only rg-jarvis")
            switch part {
            case .ok(let total, let fetchedAt, let stale, let refreshError):
                let isOld = format.isOld(fetchedAt: fetchedAt, stale: stale, lifetime: JarvisUsageFreshness.azureLifetime)
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    Text(format.money(total.total, currency: total.currency))
                        .jarvisType(.numLG)
                        .foregroundStyle(design.palette.ink)
                        .accessibilityIdentifier("usage.azure.subscription.total")
                    Text(subscriptionCaption(total))
                        .jarvisType(.caption)
                        .foregroundStyle(total.delayed ? design.palette.caution : design.palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                    JarvisUsageReadLine(fetchedAt: fetchedAt, isOld: isOld, refreshError: refreshError, format: format)
                }
                .jarvisStale(isOld)
            case .notConnected(let reason):
                JarvisUsagePartNotice(subject: "The subscription", kind: .notConnected(reason))
            case .unavailable(let reason):
                JarvisUsagePartNotice(subject: "The subscription", kind: .unavailable(reason), onRetry: onRetry)
            case .unknown:
                JarvisUsagePartNotice(subject: "The subscription", kind: .unknownState)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("usage.azure.subscription")
    }

    private func subscriptionCaption(_ total: JarvisAzureTotal) -> String {
        var text = "\(format.day(total.from)) – \(format.day(total.to))"
        if let billedThrough = total.billedThrough { text += " · billed through \(format.day(billedThrough))" }
        if total.delayed {
            text += " · Azure is behind, so this will grow"
        } else if total.partial {
            text += " · not complete yet"
        }
        return text
    }

    // MARK: Budget

    private var budgetSection: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            switch budget {
            case .ok(let budget, let fetchedAt, let stale, let refreshError):
                let isOld = format.isOld(fetchedAt: fetchedAt, stale: stale, lifetime: JarvisUsageFreshness.azureLifetime)
                heading("\(format.month(budget.month)) against the budget", scope: budgetPeriod(budget))
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    meters(budget)
                    alertLine(budget)
                    JarvisUsageReadLine(fetchedAt: fetchedAt, isOld: isOld, refreshError: refreshError, format: format)
                }
                .jarvisStale(isOld)
            case .notConnected(let reason):
                heading("Budget")
                JarvisUsagePartNotice(subject: "The Azure budget", kind: .notConnected(reason))
            case .unavailable(let reason):
                heading("Budget")
                JarvisUsagePartNotice(subject: "The Azure budget", kind: .unavailable(reason), onRetry: onRetry)
            case .unknown:
                heading("Budget")
                JarvisUsagePartNotice(subject: "The Azure budget", kind: .unknownState)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("usage.azure.budget")
    }

    /// The budget always covers the current month, whatever period the bill below is read for.
    private func budgetPeriod(_ budget: JarvisAzureBudget) -> String {
        var text = "Month to date"
        if let billedThrough = budget.billedThrough { text += " · billed through \(format.day(billedThrough))" }
        return text
    }

    @ViewBuilder
    private func meters(_ budget: JarvisAzureBudget) -> some View {
        let projected = forecastTotal(budget)
        let top = max(budget.amount, budget.spent, projected ?? 0)
        let amount = format.money(budget.amount, currency: budget.currency)
        if dynamicTypeSize.isAccessibilitySize {
            // A meter keeps its figures on one line; at accessibility sizes they go to rows that wrap instead.
            JarvisKeyValueRow(label: "Billed", value: "\(format.money(budget.spent, currency: budget.currency)) of \(amount)")
            if let projected {
                JarvisKeyValueRow(label: "Forecast", value: "\(format.money(projected, currency: budget.currency)) of \(amount)")
            }
        } else {
            JarvisBulletMeter(
                name: "Billed",
                value: budget.spent,
                goal: budget.amount,
                maximum: top,
                valueText: format.money(budget.spent, currency: budget.currency),
                goalText: amount,
                color: color(for: budget.alert)
            )
            if let projected {
                JarvisBulletMeter(
                    name: "Forecast",
                    value: projected,
                    goal: budget.amount,
                    maximum: top,
                    valueText: format.money(projected, currency: budget.currency),
                    goalText: amount,
                    color: projected > budget.amount ? design.palette.caution : design.palette.inkMuted
                )
            }
        }
        if case .missing(let reason) = budget.forecast {
            // One quiet line: the budget and what was billed stay complete without a forecast.
            let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
            Text(trimmed.isEmpty ? "No forecast yet" : "No forecast: \(trimmed)")
                .jarvisType(.caption)
                .foregroundStyle(design.palette.inkFaint)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("usage.azure.budget.forecastMissing")
        }
    }

    private func forecastTotal(_ budget: JarvisAzureBudget) -> Double? {
        guard case .ok(let total, _) = budget.forecast else { return nil }
        return total
    }

    @ViewBuilder
    private func alertLine(_ budget: JarvisAzureBudget) -> some View {
        if let text = alertText(budget) {
            Text(text)
                .jarvisType(.caption)
                .foregroundStyle(design.palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func alertText(_ budget: JarvisAzureBudget) -> String? {
        var parts: [String] = []
        switch budget.alert {
        case .none: parts.append("Within the budget")
        case .forecastOver: parts.append("The forecast goes over the budget")
        case .thresholdReached: parts.append("An alert threshold is reached")
        case .overBudget: parts.append("Over the budget")
        case .other: break
        }
        if case .ok(_, let reachedOn?) = budget.forecast {
            parts.append("reaches the budget on \(format.day(reachedOn))")
        }
        if !budget.alertPercents.isEmpty {
            parts.append("alerts at " + budget.alertPercents.map { "\(format.number($0))%" }.joined(separator: ", "))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func color(for alert: JarvisAzureBudget.Alert) -> Color {
        switch alert {
        case .overBudget: design.palette.critical
        case .thresholdReached, .forecastOver: design.palette.caution
        case .none, .other: design.palette.accent
        }
    }
}

struct JarvisAzureGroupsPanel: View {
    let part: JarvisUsagePart<JarvisAzureBill>
    let groupBy: String
    let format: JarvisProviderUsageFormat
    let onGroupBy: (String) -> Void
    @Environment(\.jarvisDesign) private var design

    private enum Grouping: String, CaseIterable, Hashable {
        case service, resource, meter
        var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
    }

    var body: some View {
        if let bill = part.value {
            JarvisPanel(title: "Where it went") {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    JarvisSegmentedBar(
                        title: "Where it went",
                        identifierPrefix: "usage.azure.groupBy",
                        items: Grouping.allCases.map { JarvisTabItem(tag: $0, title: $0.title) },
                        selection: Binding(
                            get: { Grouping(rawValue: groupBy) ?? .service },
                            set: { onGroupBy($0.rawValue) }
                        )
                    )
                    if bill.groups.isEmpty {
                        JarvisEmptyState(title: "Nothing billed", message: "No cost to split for these days.")
                    } else {
                        rows(bill)
                    }
                }
            }
            .accessibilityIdentifier("usage.azure.groups")
        }
    }

    private func rows(_ bill: JarvisAzureBill) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            ForEach(Array(bill.groups.enumerated()), id: \.element.id) { index, group in
                let share = bill.total > 0 ? max(group.cost, 0) / bill.total : 0
                JarvisShareBarRow(
                    title: group.name,
                    note: format.percent(share),
                    value: format.money(group.cost, currency: bill.currency),
                    share: min(share, 1),
                    tint: index == 0 ? design.palette.accent : nil
                )
            }
            if bill.groupCount > bill.groups.count {
                Text("And \(bill.groupCount - bill.groups.count) more, together in the total.")
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkFaint)
            }
        }
    }
}

// MARK: GitHub

/// The GitHub tab's figures: every GitHub limit with a bar only where the server knows the limit, then premium
/// requests per day and Actions minutes by runner.
struct JarvisGitHubUsageSection: View {
    let store: JarvisProviderUsageStore
    let client: JarvisUsageClient?
    let format: JarvisProviderUsageFormat
    let onRetry: () -> Void
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let slot = store.githubSlot(for: client, now: format.now)
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let part = slot.value {
                if let failure = slot.failure {
                    JarvisUsageRefreshBanner(failure: failure, onRetry: onRetry)
                }
                switch part {
                case .ok(let usage, let fetchedAt, let stale, let refreshError):
                    let isOld = format.isOld(
                        fetchedAt: fetchedAt, stale: stale, lifetime: JarvisUsageFreshness.githubLifetime
                    )
                    JarvisGitHubLimitsPanel(
                        usage: usage, read: JarvisUsageReadLine(
                            fetchedAt: fetchedAt, isOld: isOld, refreshError: refreshError, format: format
                        ), format: format
                    )
                    .jarvisStale(isOld)
                    .jarvisTypeBoundary()
                    JarvisGitHubDetailPanels(usage: usage, format: format)
                        .jarvisStale(isOld)
                        .jarvisTypeBoundary()
                case .notConnected(let reason):
                    githubPanel(.notConnected(reason))
                case .unavailable(let reason):
                    githubPanel(.unavailable(reason))
                case .unknown:
                    githubPanel(.unknownState)
                }
            } else if let failure = slot.failure {
                githubPanel(failure == .unavailable ? .missingRoute : .failed(failure))
            } else {
                JarvisPanel(title: "GitHub this month") {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisSkeletonLine(width: theme.spacing.large * 10)
                        JarvisSkeletonLine()
                    }
                }
            }
        }
        .jarvisRefreshing(slot.isLoading && slot.value != nil)
        .accessibilityIdentifier("usage.github")
    }

    private func githubPanel(_ kind: JarvisUsagePartNotice.Kind) -> some View {
        let canRetry: Bool = switch kind {
        case .unavailable, .failed: true
        default: false
        }
        return JarvisPanel(title: "GitHub this month") {
            JarvisUsagePartNotice(subject: "GitHub usage", kind: kind, onRetry: canRetry ? onRetry : nil)
        }
    }
}

struct JarvisGitHubLimitsPanel: View {
    let usage: JarvisGitHubUsage
    let read: JarvisUsageReadLine
    let format: JarvisProviderUsageFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let subtitle = [usage.plan.map { "\($0) plan" }, usage.resetsOn.map { "resets \(format.day($0))" }]
            .compactMap { $0 }.joined(separator: " · ")
        JarvisPanel(title: "GitHub this month", subtitle: subtitle.isEmpty ? nil : subtitle) {
            let model = JarvisGitHubLimitsModel(usage)
            billableUsage(model.billableUsage)
            if model.rows.isEmpty {
                JarvisEmptyState(title: "No GitHub usage this month")
            } else {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    ForEach(model.rows) { row in
                        rowView(row)
                    }
                }
                if model.hasAggregateUsage {
                    Text("Usage counts every repository, public ones included, before included amounts and discounts. It is separate from the billable usage above and not subtracted from it.")
                        .jarvisType(.caption)
                        .foregroundStyle(design.palette.inkFaint)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("usage.github.usageNote")
                }
            }
            read
        }
        .accessibilityIdentifier("usage.github.limits")
    }

    /// What may be billed so far this month, first: after discounts, across all metered products, without
    /// subscriptions. It is exposure to date, not a payment status or an invoice forecast. A missing figure is said to
    /// be missing, never shown as zero.
    private func billableUsage(_ value: JarvisGitHubLimitsModel.BillableUsage) -> some View {
        let palette = design.palette
        let amount: String
        let note: String
        switch value {
        case .amount(let usd):
            amount = format.money(usd, currency: "USD")
            note = "\(format.month(usage.month)) · \(JarvisGitHubLimitsModel.billableScope)"
        case .notReported:
            amount = "Not reported"
            note = JarvisGitHubLimitsModel.billableNotReported
        }
        return JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            Text(JarvisGitHubLimitsModel.billableTitle)
                .jarvisType(.caption)
                .foregroundStyle(palette.inkMuted)
            Text(amount)
                .jarvisType(.numLG)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("usage.github.billable.amount")
            Text(note)
                .jarvisType(.caption)
                .foregroundStyle(palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("usage.github.billable")
    }

    @ViewBuilder
    private func rowView(_ row: JarvisGitHubLimitsModel.Row) -> some View {
        switch row {
        case .premiumRequests(let used, let included):
            premiumRequests(used: used, included: included)
        case .actions(let beforeDiscountsUsd, let minutes):
            if let beforeDiscountsUsd {
                JarvisKeyValueRow(
                    label: "Actions before discounts", value: format.money(beforeDiscountsUsd, currency: "USD"), isMono: true
                )
            }
            if let minutes {
                JarvisKeyValueRow(label: "Actions minutes", value: "\(format.number(minutes)) min", isMono: true)
            }
        case .storage(let averageGb):
            JarvisKeyValueRow(
                label: "Storage usage",
                value: averageGb.map { "\(format.number($0)) GB average" } ?? "Not reported",
                isMono: true
            )
        }
    }

    /// A bar only when the server knows the limit; otherwise what was used, with the limit called unknown. The limit's
    /// source is its own line, so the meter keeps to short figures.
    @ViewBuilder
    private func premiumRequests(used: Double, included: JarvisGitHubUsage.Included?) -> some View {
        let name = "Copilot premium requests"
        if let included, let share = JarvisUsageLimit.share(used: used, of: included.amount) {
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                if dynamicTypeSize.isAccessibilitySize {
                    JarvisKeyValueRow(
                        label: name, value: "\(format.number(used)) of \(format.number(included.amount))", isMono: true
                    )
                } else {
                    Text(name).jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
                    JarvisBulletMeter(
                        name: "Used",
                        value: used,
                        goal: included.amount,
                        maximum: max(included.amount, used),
                        valueText: format.number(used),
                        goalText: format.number(included.amount),
                        color: share >= 1 ? design.palette.critical : (share >= 0.8 ? design.palette.caution : design.palette.accent)
                    )
                }
                Text(format.included(included, unit: format.number))
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkFaint)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else if let included {
            JarvisKeyValueRow(
                label: name,
                value: "\(format.number(used)) used · none included (\(included.isPublishedPlan ? "published plan" : "server setting"))",
                isMono: true
            )
        } else {
            JarvisKeyValueRow(label: name, value: "\(format.number(used)) used · limit unknown", isMono: true)
        }
    }
}

struct JarvisGitHubDetailPanels: View {
    let usage: JarvisGitHubUsage
    let format: JarvisProviderUsageFormat
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let premium = usage.premiumRequests, premium.daily.contains(where: { $0.count > 0 }) {
                JarvisPanel(title: "Copilot premium requests per day") {
                    JarvisBarChart(
                        points: premium.daily.enumerated().map { index, day in
                            JarvisChartPoint(id: index, label: format.day(day.date), value: day.count)
                        }
                    )
                }
                .accessibilityIdentifier("usage.github.premiumDaily")
            }
            if let minutes = usage.actionsMinutes, !minutes.byRunner.isEmpty {
                JarvisPanel(title: "Actions by runner") {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        ForEach(Array(minutes.byRunner.enumerated()), id: \.element.id) { index, runner in
                            let share = minutes.used > 0 ? max(runner.minutes, 0) / minutes.used : 0
                            JarvisShareBarRow(
                                title: runner.runner,
                                note: format.percent(share),
                                value: "\(format.number(runner.minutes)) min",
                                share: min(share, 1),
                                tint: index == 0 ? design.palette.accent : nil
                            )
                        }
                    }
                }
                .accessibilityIdentifier("usage.github.runners")
            }
        }
    }
}
