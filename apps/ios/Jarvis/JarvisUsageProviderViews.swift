import JarvisCore
import SwiftUI

/// What the Azure and GitHub tabs of Usage (#2300) have read, kept by the page so switching tabs does not read again.
/// Each figure loads on its own, apart from the `/usage` report: a server without the routes shows that on these two
/// tabs only, and Tasks and agents keeps working.
///
/// What is held belongs to one signed-in client: a different one empties the store, so a figure is never shown under
/// another account. When a read cannot give the bill, the budget or the subscription, the last good one for the same
/// period and grouping stays on screen with its own read time (`JarvisAzureUsage.carryingLastGood`). After a failure
/// the page waits (`JarvisUsageReadPolicy`) instead of asking a throttled provider on every tab switch.
@MainActor @Observable
final class JarvisProviderUsageStore {
    struct Slot<Value> {
        var value: Value?
        var receivedAt: Date?
        /// The last read failed. With a value, that value is the one shown, marked as old.
        var failure: JarvisInsightsFailure?
        var failedAt: Date?
        /// A provider asked to be left alone until then.
        var throttledUntil: Date?
        var isLoading = false
    }

    struct AzureKey: Hashable {
        let period: JarvisUsagePeriod
        let groupBy: String
    }

    var azure: [AzureKey: Slot<JarvisAzureUsage>] = [:]
    var github = Slot<JarvisUsagePart<JarvisGitHubUsage>>()
    private var owner: ObjectIdentifier?

    /// Forgets everything when the signed-in client is not the one the figures were read with.
    func adopt(_ client: JarvisUsageClient) {
        let identity = ObjectIdentifier(client)
        guard owner != identity else { return }
        owner = identity
        azure = [:]
        github = Slot()
    }

    func loadAzure(_ key: AzureKey, client: JarvisUsageClient, force: Bool, now: Date = Date()) async {
        adopt(client)
        var slot = azure[key] ?? Slot()
        guard !slot.isLoading, Self.needsRead(slot, lifetime: JarvisUsageFreshness.azureLifetime, force: force, now: now)
        else { return }
        slot.isLoading = true
        azure[key] = slot
        do {
            let fresh = try await client.azure(period: key.period, groupBy: key.groupBy)
            let held = azure.values.compactMap(\.value)
            let usage = fresh.carryingLastGood(from: held)
            slot.value = usage
            slot.receivedAt = Date()
            slot.failure = nil
            slot.throttledUntil = nil
            slot.failedAt = fresh.hasUnreadPart || fresh.hasStalePart ? Date() : nil
        } catch is CancellationError {
        } catch {
            slot.failure = JarvisInsightsFailure(error)
            slot.failedAt = Date()
            slot.throttledUntil = JarvisUsageReadPolicy.throttledUntil(after: error, now: Date())
        }
        slot.isLoading = false
        azure[key] = slot
    }

    func loadGitHub(client: JarvisUsageClient, force: Bool, now: Date = Date()) async {
        adopt(client)
        guard !github.isLoading,
              Self.needsRead(github, lifetime: JarvisUsageFreshness.githubLifetime, force: force, now: now)
        else { return }
        github.isLoading = true
        do {
            let fresh = try await client.github()
            github.value = fresh.carryingLastGood(github.value)
            github.receivedAt = Date()
            github.failure = nil
            github.throttledUntil = nil
            if case .unavailable = fresh { github.failedAt = Date() } else { github.failedAt = nil }
        } catch is CancellationError {
        } catch {
            github.failure = JarvisInsightsFailure(error)
            github.failedAt = Date()
            github.throttledUntil = JarvisUsageReadPolicy.throttledUntil(after: error, now: Date())
        }
        github.isLoading = false
    }

    private static func needsRead<Value>(
        _ slot: Slot<Value>, lifetime: TimeInterval, force: Bool, now: Date
    ) -> Bool {
        JarvisUsageReadPolicy.needsRead(
            hasValue: slot.value != nil, receivedAt: slot.receivedAt, failedAt: slot.failedAt,
            throttledUntil: slot.throttledUntil, lifetime: lifetime, force: force, now: now
        )
    }
}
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

/// The Azure tab: the bill for the period against the period before, the month against the budget, and where the
/// money went. Money is in the bill's own currency; nothing is converted.
struct JarvisAzureUsageTab: View {
    let store: JarvisProviderUsageStore
    let key: JarvisProviderUsageStore.AzureKey
    let format: JarvisProviderUsageFormat
    let onGroupBy: (String) -> Void
    let onRetry: () -> Void
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        // While another grouping of the same period loads, the bill and budget already read stay on screen.
        let held = store.azure[key] ?? JarvisProviderUsageStore.Slot()
        let slot = held.value != nil || held.failure != nil
            ? held : (store.azure.first { $0.key.period == key.period && $0.value.value != nil }?.value ?? held)
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let usage = slot.value {
                if let failure = slot.failure {
                    JarvisUsageRefreshBanner(failure: failure, onRetry: onRetry)
                }
                JarvisAzureBillPanel(part: usage.bill, format: format, onRetry: onRetry).jarvisTypeBoundary()
                if let subscription = usage.subscription {
                    JarvisAzureSubscriptionPanel(part: subscription, format: format, onRetry: onRetry)
                        .jarvisTypeBoundary()
                }
                JarvisAzureBudgetPanel(part: usage.budget, format: format, onRetry: onRetry).jarvisTypeBoundary()
                JarvisAzureGroupsPanel(
                    part: usage.bill, groupBy: usage.groupBy, format: format, onGroupBy: onGroupBy
                ).jarvisTypeBoundary()
            } else if let failure = slot.failure {
                JarvisPanel(title: "Azure bill") {
                    JarvisUsagePartNotice(
                        subject: "Azure usage",
                        kind: failure == .unavailable ? .missingRoute : .failed(failure),
                        onRetry: failure == .unavailable ? nil : onRetry
                    )
                }
            } else {
                JarvisPanel(title: "Azure bill") {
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
        JarvisPanel(title: "Azure bill") {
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

/// The whole subscription for the period, beside the resource-group bill and never added to it.
struct JarvisAzureSubscriptionPanel: View {
    let part: JarvisUsagePart<JarvisAzureTotal>
    let format: JarvisProviderUsageFormat
    let onRetry: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        JarvisPanel(title: "Whole subscription") {
            switch part {
            case .ok(let total, let fetchedAt, let stale, let refreshError):
                let isOld = format.isOld(fetchedAt: fetchedAt, stale: stale, lifetime: JarvisUsageFreshness.azureLifetime)
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    Text(format.money(total.total, currency: total.currency))
                        .jarvisType(.numLG)
                        .foregroundStyle(design.palette.ink)
                        .accessibilityIdentifier("usage.azure.subscription.total")
                    Text(caption(total))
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
        .accessibilityIdentifier("usage.azure.subscription")
    }

    private func caption(_ total: JarvisAzureTotal) -> String {
        var text = "\(format.day(total.from)) – \(format.day(total.to)) · all resource groups, not only rg-jarvis"
        if let billedThrough = total.billedThrough { text += " · billed through \(format.day(billedThrough))" }
        if total.delayed {
            text += " · Azure is behind, so this will grow"
        } else if total.partial {
            text += " · not complete yet"
        }
        return text
    }
}

struct JarvisAzureBudgetPanel: View {
    let part: JarvisUsagePart<JarvisAzureBudget>
    let format: JarvisProviderUsageFormat
    let onRetry: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let title = part.value.map { "\(format.month($0.month)) against the budget" } ?? "Budget"
        JarvisPanel(title: title) {
            switch part {
            case .ok(let budget, let fetchedAt, let stale, let refreshError):
                let isOld = format.isOld(fetchedAt: fetchedAt, stale: stale, lifetime: JarvisUsageFreshness.azureLifetime)
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    meters(budget)
                    alertLine(budget)
                    JarvisUsageReadLine(fetchedAt: fetchedAt, isOld: isOld, refreshError: refreshError, format: format)
                }
                .jarvisStale(isOld)
            case .notConnected(let reason):
                JarvisUsagePartNotice(subject: "The Azure budget", kind: .notConnected(reason))
            case .unavailable(let reason):
                JarvisUsagePartNotice(subject: "The Azure budget", kind: .unavailable(reason), onRetry: onRetry)
            case .unknown:
                JarvisUsagePartNotice(subject: "The Azure budget", kind: .unknownState)
            }
        }
        .accessibilityIdentifier("usage.azure.budget")
    }

    @ViewBuilder
    private func meters(_ budget: JarvisAzureBudget) -> some View {
        let projected = forecastTotal(budget)
        let top = max(budget.amount, budget.spent, projected ?? 0)
        let goalText = "of \(format.money(budget.amount, currency: budget.currency))"
        JarvisBulletMeter(
            name: "Billed",
            value: budget.spent,
            goal: budget.amount,
            maximum: top,
            valueText: format.money(budget.spent, currency: budget.currency),
            goalText: goalText,
            color: color(for: budget.alert)
        )
        switch budget.forecast {
        case .ok(let total, _):
            JarvisBulletMeter(
                name: "Forecast",
                value: total,
                goal: budget.amount,
                maximum: top,
                valueText: format.money(total, currency: budget.currency),
                goalText: goalText,
                color: total > budget.amount ? design.palette.caution : design.palette.inkMuted
            )
        case .missing(let reason):
            JarvisKeyValueRow(label: "Forecast", value: reason.isEmpty ? "Not available" : "Not available: \(reason)")
        case nil:
            EmptyView()
        }
    }

    private func forecastTotal(_ budget: JarvisAzureBudget) -> Double? {
        guard case .ok(let total, _) = budget.forecast else { return nil }
        return total
    }

    private func alertLine(_ budget: JarvisAzureBudget) -> some View {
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
        if let billedThrough = budget.billedThrough {
            parts.append("billed through \(format.day(billedThrough))")
        }
        return Text(parts.joined(separator: " · "))
            .jarvisType(.caption)
            .foregroundStyle(design.palette.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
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
    let format: JarvisProviderUsageFormat
    let onRetry: () -> Void
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let slot = store.github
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
                JarvisPanel(title: "GitHub limits") {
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
        return JarvisPanel(title: "GitHub limits") {
            JarvisUsagePartNotice(subject: "GitHub usage", kind: kind, onRetry: canRetry ? onRetry : nil)
        }
    }
}

struct JarvisGitHubLimitsPanel: View {
    let usage: JarvisGitHubUsage
    let read: JarvisUsageReadLine
    let format: JarvisProviderUsageFormat
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let subtitle = [usage.plan.map { "\($0) plan" }, usage.resetsOn.map { "resets \(format.day($0))" }]
            .compactMap { $0 }.joined(separator: " · ")
        JarvisPanel(title: "GitHub limits", subtitle: subtitle.isEmpty ? nil : subtitle) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if let premium = usage.premiumRequests {
                    limit("Copilot premium requests", used: premium.used, included: premium.included, unit: format.number)
                }
                if let compute = usage.actionsCompute {
                    limit("Actions", used: compute.usedUsd, included: compute.included) { format.money($0, currency: "USD") }
                } else if let minutes = usage.actionsMinutes {
                    JarvisKeyValueRow(label: "Actions", value: "\(format.number(minutes.used)) min used", isMono: true)
                }
                if let storage = usage.storage {
                    if let average = storage.averageGb {
                        limit("Storage", used: average, included: storage.included) { "\(format.number($0)) GB" }
                    } else {
                        JarvisKeyValueRow(label: "Storage", value: "Unknown", isMono: true)
                    }
                }
                if let billed = usage.billedUsd {
                    JarvisKeyValueRow(label: "Billed this month", value: format.money(billed, currency: "USD"), isMono: true)
                }
                if usage.premiumRequests == nil, usage.actionsCompute == nil, usage.actionsMinutes == nil,
                   usage.storage == nil {
                    JarvisEmptyState(title: "No GitHub usage this month")
                }
                if let note = usage.includedNote, hasUnknownLimit {
                    Text(note)
                        .jarvisType(.caption)
                        .foregroundStyle(design.palette.inkFaint)
                        .fixedSize(horizontal: false, vertical: true)
                }
                read
            }
        }
        .accessibilityIdentifier("usage.github.limits")
    }

    private var hasUnknownLimit: Bool {
        (usage.premiumRequests.map { $0.included == nil } ?? false)
            || (usage.actionsCompute.map { $0.included == nil } ?? false)
            || (usage.storage.map { $0.included == nil } ?? false)
    }

    /// A bar only when the server knows the limit; otherwise what was used, with the limit called unknown.
    @ViewBuilder
    private func limit(
        _ name: String, used: Double, included: JarvisGitHubUsage.Included?, unit: @escaping (Double) -> String
    ) -> some View {
        if let included, let share = JarvisUsageLimit.share(used: used, of: included.amount) {
            JarvisBulletMeter(
                name: name,
                value: used,
                goal: included.amount,
                maximum: max(included.amount, used),
                valueText: unit(used),
                goalText: format.included(included, unit: unit),
                color: share >= 1 ? design.palette.critical : (share >= 0.8 ? design.palette.caution : design.palette.accent)
            )
        } else if let included {
            JarvisKeyValueRow(label: name, value: "\(unit(used)) used · none included (\(included.isPublishedPlan ? "published plan" : "server setting"))", isMono: true)
        } else {
            JarvisKeyValueRow(label: name, value: "\(unit(used)) used · limit unknown", isMono: true)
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
