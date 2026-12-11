import Foundation
import JarvisCore
import SwiftUI

/// Chart sizes the Health cards draw with. Spacing, radius and text always come from the theme.
enum JarvisHealthLayout {
    static let weekBarHeight: CGFloat = 96
    static let weekBarGap: CGFloat = 6
    static let miniBarHeight: CGFloat = 26
    static let miniBarWidth: CGFloat = 5
    static let hypnogramHeight: CGFloat = 108
    static let hypnogramLabelWidth: CGFloat = 44
    static let nightsHeight: CGFloat = 96
    static let trainingBarsHeight: CGFloat = 72
    static let squareSize: CGFloat = 11
    static let squareGap: CGFloat = 3
    static let dotSize: CGFloat = 8
    static let dashLength: CGFloat = 3
    static let targetLineWidth: CGFloat = 1
    static let rowLabelWidth: CGFloat = 72
    static let numberColumnWidth: CGFloat = 52
    static let bodyChartHeight: CGFloat = 112
    static let heartChartHeight: CGFloat = 96
    /// The Overview's weight line, its week of nights and its energy ring.
    static let overviewLineHeight: CGFloat = 124
    static let overviewDotsHeight: CGFloat = 70
    static let overviewRingDiameter: CGFloat = 118
}

enum JarvisHealthTab: String, CaseIterable, Identifiable {
    case overview, training, steps, sleep, nutrition, body

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: "Overview"
        case .training: "Training"
        case .steps: "Steps"
        case .sleep: "Sleep"
        case .nutrition: "Nutrition"
        case .body: "Body"
        }
    }
}

/// How far back a Health tab looks: the period menu in the floating bar. Every tab but Overview follows it; All
/// (the whole stored history) exists only on Body, the one tab with a server route for it.
enum JarvisHealthSpan: String, CaseIterable, Identifiable {
    case week, month, threeMonths, year, all

    var id: String { rawValue }

    var title: String {
        switch self {
        case .week: "Week"
        case .month: "Month"
        case .threeMonths: "3 months"
        case .year: "Year"
        case .all: "All"
        }
    }

    /// Days back from today, today included; nil for all.
    var days: Int? {
        switch self {
        case .week: 7
        case .month: 30
        case .threeMonths: 91
        case .year: 365
        case .all: nil
        }
    }

    /// Whole weeks a weekly view covers, the current week included.
    var weeks: Int {
        switch self {
        case .week: 1
        case .month: 5
        case .threeMonths: 13
        case .year, .all: 52
        }
    }

    /// The bars a period chart draws: days up to a month, weeks for 3 months, months for a year.
    var grain: JarvisHealthBuckets.Grain {
        switch self {
        case .week, .month: .day
        case .threeMonths: .week
        case .year, .all: .month
        }
    }

    /// The periods a tab offers; the Overview has none, since it is always this week.
    static func options(for tab: JarvisHealthTab) -> [Self] {
        switch tab {
        case .overview: []
        case .body: allCases
        case .training, .steps, .sleep, .nutrition: [.week, .month, .threeMonths, .year]
        }
    }

    /// The period a tab shows for this choice: a choice the tab does not offer falls back to its longest one.
    func resolved(for tab: JarvisHealthTab) -> Self {
        let options = Self.options(for: tab)
        return options.contains(self) ? self : options.last ?? self
    }
}

/// Number, hour and day text for the Health cards, formatted for the app language.
struct JarvisHealthFormat {
    let language: JarvisAppLanguage
    private let dayFormatter: DateFormatter

    init(language: JarvisAppLanguage) {
        self.language = language
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.setLocalizedDateFormatFromTemplate("d MMM")
        dayFormatter = formatter
    }

    func number(_ value: Double, fraction: Int = 0) -> String {
        value.formatted(.number.precision(.fractionLength(fraction)).locale(language.locale))
    }

    func signed(_ value: Double, fraction: Int = 0) -> String {
        let magnitude = number(abs(value), fraction: fraction)
        if value > 0 { return "+" + magnitude }
        if value < 0 { return "\u{2212}" + magnitude }
        return magnitude
    }

    /// 9000 reads as 9.0k; smaller values keep their digits.
    func thousands(_ value: Double) -> String {
        value >= 1000 ? number(value / 1000, fraction: 1) + "k" : number(value)
    }

    /// 7.13 hours read as 7 h 08.
    func hours(_ value: Double) -> String {
        let minutes = Int((max(0, value) * 60).rounded())
        return String(format: "%d h %02d", minutes / 60, minutes % 60)
    }

    func minutes(_ value: Double) -> String {
        let total = Int(max(0, value).rounded())
        return total >= 60 ? String(format: "%d h %02d", total / 60, total % 60) : "\(total) min"
    }

    func day(_ day: String) -> String {
        JarvisHealthDays.date(day).map { dayFormatter.string(from: $0) } ?? day
    }

    func weekday(_ day: String) -> String {
        let letters = ["M", "T", "W", "T", "F", "S", "S"]
        return JarvisHealthDays.weekday(day).map { letters[$0] } ?? ""
    }

    /// "Dec 26": the month and the year's last two digits, so a year of months never repeats a label.
    func month(_ day: String) -> String {
        guard let date = JarvisHealthDays.date(day) else { return day }
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.setLocalizedDateFormatFromTemplate("MMM yy")
        return formatter.string(from: date)
    }

    /// The label of a period chart's bar: its day, the Monday of its week, or its month.
    func bucket(_ bucket: JarvisHealthBucket, grain: JarvisHealthBuckets.Grain) -> String {
        switch grain {
        case .day: day(bucket.start)
        case .week: day(JarvisHealthDays.weekStart(of: bucket.start) ?? bucket.start)
        case .month: month(bucket.start)
        }
    }

    /// The weekday's full name, for VoiceOver and the week heading.
    func weekdayName(_ day: String) -> String {
        guard let date = JarvisHealthDays.date(day) else { return day }
        var style = Date.FormatStyle(locale: language.locale, calendar: Calendar(identifier: .gregorian),
                                     timeZone: TimeZone(secondsFromGMT: 0) ?? .current)
        style = style.weekday(.wide)
        return date.formatted(style)
    }

    func clock(_ date: Date) -> String {
        date.formatted(.dateTime.hour().minute().locale(language.locale))
    }
}
