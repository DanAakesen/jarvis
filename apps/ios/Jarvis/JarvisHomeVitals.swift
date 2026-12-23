import JarvisCore
import SwiftUI

/// The latest recorded night, read from the health query for the Home sleep goal.
struct JarvisHomeSleep: Equatable {
    let last: JarvisHealthSleepNight

    /// "6h 54m" from hours.
    static func text(hours: Double) -> String {
        let minutes = Int((hours * 60).rounded())
        return "\(minutes / 60)h \(String(format: "%02d", minutes % 60))m"
    }
}

/// Drawing measures taken from the Home screen.
enum JarvisHomeMetrics {
    static let skeletonShortWidth: CGFloat = 160
    static let flightRise: CGFloat = -240
}
