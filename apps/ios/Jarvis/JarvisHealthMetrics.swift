import Foundation
import JarvisCore
import SwiftUI

/// Chart sizes the Health cards draw with. Spacing, radius and text always come from the theme.
enum JarvisHealthMetrics {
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

/// How far back the Body tab looks. The other tabs have fixed windows that match their cards.
enum JarvisHealthSpan: String, CaseIterable, Identifiable {
    case day, week, month, all

    var id: String { rawValue }

    var title: String {
        switch self {
        case .day: "Day"
        case .week: "Week"
        case .month: "Month"
        case .all: "All"
        }
    }

    /// nil for all.
    var days: Int? {
        switch self {
        case .day: 1
        case .week: 7
        case .month: 30
        case .all: nil
        }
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

    func clock(_ date: Date) -> String {
        date.formatted(.dateTime.hour().minute().locale(language.locale))
    }
}
