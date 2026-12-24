import Foundation
import JarvisCore
import SwiftUI

/// Chart sizes the Health cards draw with. Spacing, radius and text always come from the theme.
enum JarvisHealthLayout {
    static let weekBarHeight: CGFloat = 96
    static let miniBarHeight: CGFloat = 26
    static let miniBarWidth: CGFloat = 5
    static let hypnogramHeight: CGFloat = 108
    static let hypnogramLabelWidth: CGFloat = 44
    static let trainingBarsHeight: CGFloat = 72
    static let squareSize: CGFloat = 11
    static let dotSize: CGFloat = 8
    static let targetLineWidth: CGFloat = 1
    static let numberColumnWidth: CGFloat = 52
    static let heartChartHeight: CGFloat = 96
    /// The Overview's sleep chart.
    static let overviewNightsHeight: CGFloat = 104
}

enum JarvisHealthTab: String, CaseIterable, Identifiable {
    case overview, training, nutrition

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: "Overview"
        case .training: "Training"
        case .nutrition: "Nutrition"
        }
    }
}

/// How far back Health looks: the one period menu in the floating bar, shared by all three tabs. Every period is
/// whole weeks ending today, so no week is cut in half (`JarvisHealthWindow`). Overview's today, last night and weekly
/// goals say so and do not follow it.
enum JarvisHealthSpan: String, CaseIterable, Identifiable {
    case week, month, threeMonths, year

    var id: String { rawValue }

    /// The menu's name for the period.
    var title: String {
        switch self {
        case .week: "7 days"
        case .month: "4 weeks"
        case .threeMonths: "13 weeks"
        case .year: "52 weeks"
        }
    }

    /// The name in the floating bar.
    var shortTitle: String {
        switch self {
        case .week: "7D"
        case .month: "4W"
        case .threeMonths: "13W"
        case .year: "52W"
        }
    }

    /// The period as a panel subtitle says it.
    var periodTitle: String { "Last \(title)" }

    /// Whole weeks back from today, today included.
    var weeks: Int {
        switch self {
        case .week: 1
        case .month: 4
        case .threeMonths: 13
        case .year: 52
        }
    }

    /// The bars a period chart draws: one a day up to 4 weeks, one a week beyond.
    var grain: JarvisHealthBuckets.Grain {
        switch self {
        case .week, .month: .day
        case .threeMonths, .year: .week
        }
    }
}

/// Number, hour and day text for the Health cards, formatted for the app language. The day formatter is built once
/// per language and shared, so making a format in a view body costs nothing.
struct JarvisHealthFormat {
    let language: JarvisAppLanguage
    private let dayFormatter: DateFormatter

    init(language: JarvisAppLanguage) {
        self.language = language
        dayFormatter = JarvisHealthFormatters.day(for: language)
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

    func clock(_ date: Date) -> String {
        date.formatted(.dateTime.hour().minute().locale(language.locale))
    }
}

/// The Health day formatters, one per language, built on first use.
private enum JarvisHealthFormatters {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var days: [JarvisAppLanguage: DateFormatter] = [:]

    static func day(for language: JarvisAppLanguage) -> DateFormatter {
        lock.lock()
        defer { lock.unlock() }
        if let formatter = days[language] { return formatter }
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.setLocalizedDateFormatFromTemplate("d MMM")
        days[language] = formatter
        return formatter
    }
}
