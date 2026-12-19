import JarvisCore
import SwiftUI

/// Usage > Tasks and agents: what the PI model spent this month on each surface (PI chat, Proactive, Voice), as the
/// server counted it. It sits here because this is where spending is read; the cap that limits it is in Settings >
/// Models. Reading never writes. A surface with no amount says "Not counted", never 0 DKK, and a failed refresh keeps
/// the last good rows with their own read time.
struct JarvisUsageSurfaceSpendPanel: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisOwnerControls) private var owner
    let language: JarvisAppLanguage
    /// The period picked for the Tasks report. The spend is always one calendar month, so a different pick is said aloud.
    var viewedPeriod: JarvisUsagePeriod = .currentMonth
    /// Whether the server vouches for the stored usage estimates. Voice and MAI are counted from those same estimates,
    /// so while this is false their amounts are not shown (PI chat and Proactive come from their own ledgers).
    let usageCostsVouched: Bool

    var body: some View {
        if let owner {
            content(owner).task { await owner.loadSpending() }
        }
    }

    /// "2026-05" as "May 2026", the month the server counted; nil when it sent none or one that cannot be read.
    static func monthLabel(_ period: String?, language: JarvisAppLanguage) -> String? {
        guard let period else { return nil }
        let parts = period.split(separator: "-")
        guard parts.count == 2, let year = Int(parts[0]), let month = Int(parts[1]), (1...12).contains(month) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
        guard let date = calendar.date(from: DateComponents(year: year, month: month, day: 1)) else { return nil }
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.locale = language.locale
        formatter.setLocalizedDateFormatFromTemplate("LLLL yyyy")
        return formatter.string(from: date)
    }

    @ViewBuilder
    private func content(_ owner: JarvisOwnerControlsModel) -> some View {
        if let breakdown = owner.spending.value {
            // The ledgers can sit in different months for a few hours at a month boundary (Proactive counts the
            // Copenhagen month, PI chat and Voice the UTC month); then no single month is claimed for the panel.
            let common = breakdown.commonPeriodKey
            let month = Self.monthLabel(common, language: language)
            let mixed = common == nil
            JarvisPanel(title: month.map { "PI spend by surface, \($0)" } ?? "PI spend by surface") {
                VStack(alignment: .leading, spacing: 0) {
                    if mixed {
                        Text("Spend is counted per calendar month, so each row names its own month. This does not follow the period picked above.")
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                            .jarvisPadding(.vertical, .small)
                            .accessibilityIdentifier("usage.surfaces.month")
                    } else if viewedPeriod != .currentMonth, let month {
                        Text("Spend is counted per calendar month. This shows \(month), whichever period is picked above.")
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                            .jarvisPadding(.vertical, .small)
                            .accessibilityIdentifier("usage.surfaces.month")
                    }
                    if let failure = owner.spending.failure {
                        JarvisOwnerStaleLine(
                            failure: failure, loadedAt: owner.spending.loadedAt, language: language,
                            identifier: "usage.surfaces.stale"
                        ) { Task { await owner.loadSpending() } }
                    }
                    ForEach(Array(breakdown.orderedSurfaces.enumerated()), id: \.element.key) { index, entry in
                        JarvisKeyValueRow(
                            label: Self.title(entry.key)
                                + (mixed ? Self.periodSuffix(breakdown.period(forSurface: entry.key), language: language) : ""),
                            value: JarvisSpendingBreakdown.showsAmount(forSurface: entry.key, usageCostsVouched: usageCostsVouched)
                                ? Self.value(entry.surface)
                                : JarvisInsightsLocalization.string(.usageSurfaceWithheld, language: language),
                            isMono: true, showsTopDivider: index > 0
                        )
                    }
                    if let note = breakdown.overlapNote {
                        Text(note)
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                            .jarvisPadding(.vertical, .small)
                    }
                }
            }
            .accessibilityIdentifier("usage.surfaces")
        } else if let failure = owner.spending.failure, failure != .unavailable {
            JarvisPanel(title: "PI spend by surface") {
                JarvisOwnerStaleLine(
                    failure: failure, loadedAt: nil, language: language, identifier: "usage.surfaces.error"
                ) { Task { await owner.loadSpending() } }
            }
        }
    }

    /// " · December 2026, Copenhagen" for a row whose month differs from the others.
    static func periodSuffix(_ period: JarvisSpendPeriod?, language: JarvisAppLanguage) -> String {
        guard let period, let month = monthLabel(period.key, language: language) else { return "" }
        return " · " + month + (period.zoneName.map { ", \($0)" } ?? "")
    }

    static func title(_ key: String) -> String {
        switch key {
        case "pi": "PI chat"
        case "proactive": "Proactive"
        case "realtime": "Voice (Realtime)"
        case "mai": "MAI"
        default: key.capitalized
        }
    }

    static func value(_ surface: JarvisSpendSurface) -> String {
        guard let spent = surface.spentDkk else { return "Not counted" }
        var value = spent.formatted(.number.precision(.fractionLength(0...2))) + " DKK"
        if surface.verified == false { value += " · estimate" }
        if let unverified = surface.unverifiedCount, unverified > 0 { value += " · \(unverified) unconfirmed" }
        return value
    }
}
