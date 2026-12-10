import JarvisCore
import SwiftUI

private enum JarvisOpeningMetrics {
    static let openingBarCycle: Double = 1.5
    static let barWidth: CGFloat = 120
    static let barHeight: CGFloat = 3
    /// The fill of a bar that reports no progress: the share of the track the travelling segment covers.
    static let segmentFraction = 0.36
}

/// The quick off switch for the cold-start opening screen: Settings > General > Opening screen, or the
/// `--no-opening` launch argument in debug builds.
enum JarvisOpening {
    static let enabledKey = "jarvis.opening.enabled"

    static var isEnabled: Bool {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--no-opening") { return false }
        #endif
        return UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true
    }
}

/// The cold-start opening screen (ScreenPhoneFirstRun): the logo, the name, a thin bar and one caption on the flat page.
/// It never touches the microphone and never claims progress it cannot measure.
struct JarvisOpeningView: View {
    var progress: JarvisOpeningProgress = .indeterminate
    /// Holds the bar still while the app is inactive or the screen is covered.
    var isPaused = false
    /// True while the opening fades out on genuine readiness: an unmeasured bar stops rather than imply completion.
    var isFinishing = false

    var body: some View {
        JarvisGatePage {
            JarvisThemeVStack(spacing: .small) {
                Spacer(minLength: 0)
                JarvisBrandMark()
                JarvisGateText("Jarvis", .title)
                JarvisActivityBar(progress: isFinishing && progress.fraction != nil ? .measured(1) : progress, isPaused: isPaused || isFinishing)
                    .frame(width: JarvisOpeningMetrics.barWidth, height: JarvisOpeningMetrics.barHeight)
                    .jarvisPadding(.top, .large)
                Spacer(minLength: 0)
            }
        } actions: {
            JarvisGateText(JarvisOpeningCopy.caption, .small)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisNotesLocalization.string(.openingLabel))
        .accessibilityValue(progress.percent.map {
            String(format: JarvisNotesLocalization.string(.openingProgressValue), $0)
        } ?? "")
        .accessibilityAddTraits(.updatesFrequently)
        .accessibilityIdentifier("opening.screen")
    }
}

enum JarvisOpeningCopy {
    static let caption = "Checking your sign-in"
}

/// A slim linear activity bar: an accent fill when the work reports real progress, otherwise a segment
/// that travels along the same track. With Reduce Motion the segment holds still and breathes in opacity.
/// It carries no text; the screen that shows it exposes the accessibility label and value.
struct JarvisActivityBar: View {
    var progress: JarvisOpeningProgress
    var isPaused = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisDesign) private var design

    private let segmentFraction = JarvisOpeningMetrics.segmentFraction

    var body: some View {
        GeometryReader { geometry in
            let width = geometry.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(design.palette.fillControl)
                if let fraction = progress.fraction {
                    Capsule()
                        .fill(design.palette.accent)
                        .frame(width: width * fraction)
                        .jarvisAnimation(reduceMotion ? nil : .easeOut(duration: 0.25), value: fraction)
                } else if reduceMotion || isPaused {
                    TimelineView(.animation(minimumInterval: 1.0 / 15.0, paused: isPaused)) { timeline in
                        let beat = 0.5 + 0.5 * sin(timeline.date.timeIntervalSinceReferenceDate * 2 * .pi / 1.6)
                        Capsule()
                            .fill(design.palette.accent)
                            .frame(width: width * segmentFraction)
                            .offset(x: width * (1 - segmentFraction) / 2)
                            .opacity(reduceMotion ? 0.5 + 0.5 * beat : 1)
                    }
                } else {
                    TimelineView(.animation) { timeline in
                        let cycle = timeline.date.timeIntervalSinceReferenceDate
                            .truncatingRemainder(dividingBy: JarvisOpeningMetrics.openingBarCycle) / JarvisOpeningMetrics.openingBarCycle
                        let eased = cycle * cycle * (3 - 2 * cycle)
                        let segment = width * segmentFraction
                        Capsule()
                            .fill(design.palette.accent)
                            .frame(width: segment)
                            .offset(x: -segment + (width + segment) * eased)
                    }
                }
            }
            .clipShape(Capsule())
        }
        .accessibilityHidden(true)
    }
}
