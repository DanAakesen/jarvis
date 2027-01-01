#if DEBUG
import JarvisCore
import SwiftUI
import WidgetKit

/// Debug builds only: the widgets and the activities drawn inside the app, with made-up data, so the simulator
/// captures can compare them with `ScreenPhoneWidgets`, `ScreenPhoneWidgetsMore` and `ScreenPhoneLiveActivities`.
/// Real builds contain none of this. Launch arguments:
/// - `--widgets-preview` opens the widgets; `--widgets-page=1…5` picks the page (small widgets, large Day, Health,
///   Factory, Lock Screen and Control Centre), and 6…11 the Home Screen families in full colour, with the background
///   removed and tinted (see `JarvisWidgetPreviewCard` for what those stand-ins can and cannot show). 12 is the
///   release widgets.
/// - `--activities-preview` opens the activities; `--activities-page=1…2` picks Factory or Voice.
/// The system's own tinted and clear renderings are approximated, not reproduced.
private func previewPage(_ name: String) -> Int {
    ProcessInfo.processInfo.arguments.first { $0.hasPrefix("--\(name)=") }
        .flatMap { Int($0.dropFirst(name.count + 3)) } ?? 1
}

struct JarvisWidgetsPreviewScreen: View {
    private let entry = JarvisWidgetSamples.entry()
    private let page = previewPage("widgets-page")

    var body: some View {
        VStack(spacing: 12) {
            switch page {
            case 2: pageDay
            case 3: pageHealth
            case 4: pageFactory
            case 5: pageLock
            case 6...11: pagePresentation
            case 12: pageReleases
            default: pageSmall
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(presentation == .standard ? JarvisWidgetTone.palette.page : wallpaper)
        .ignoresSafeArea()
        .environment(\.dynamicTypeSize, .large)
    }

    // MARK: Rendering modes (#2455)

    /// Pages 6 to 11: each Home Screen family in each presentation. 6 and 7 full colour, 8 and 9 with the
    /// background removed, 10 and 11 tinted; the even page has small and medium, the odd one large.
    private var presentation: JarvisWidgetPresentation {
        switch page {
        case 8, 9: .backgroundRemoved
        case 10, 11: .tinted
        default: .standard
        }
    }

    /// A flat mid-tone stand-in for a blurred wallpaper: the hardest backdrop for grey text on translucent glass.
    private var wallpaper: Color { JarvisWidgetTone.palette.dark.lineStrong.color }

    /// Upcoming on a quiet day: nothing left today and one task on a coming day (the case in #2455).
    private var quietEntry: JarvisWidgetEntry {
        let future = JarvisWidgetSamples.notes().futureTasks.map { Array($0.prefix(1)) }
        let quiet = JarvisNotesWidgetData(
            generatedAt: JarvisWidgetSamples.now, tasksToday: 0, tasks: [], notes: [], futureTasks: future
        )
        return JarvisWidgetSamples.entry(notes: .content(quiet, isStale: false))
    }

    private var caption: String {
        switch presentation {
        case .standard: "Full colour"
        case .backgroundRemoved: "Background removed (StandBy, system glass)"
        case .tinted: "Tinted or clear (system tint approximated)"
        }
    }

    @ViewBuilder
    private var pagePresentation: some View {
        let mode = presentation
        Text(caption)
            .font(JarvisWidgetType.text(13, .semibold))
            .foregroundStyle(mode == .standard ? JarvisWidgetTone.ink : JarvisIslandTone.ink)
        if page.isMultiple(of: 2) {
            HStack(spacing: 12) {
                JarvisWidgetPreviewCard(family: .systemSmall, presentation: mode) { JarvisHomeSmallWidgetView(entry: entry) }
                JarvisWidgetPreviewCard(family: .systemSmall, presentation: mode) {
                    JarvisUpcomingWidgetView(entry: entry, family: .systemSmall)
                }
            }
            JarvisWidgetPreviewCard(family: .systemMedium, presentation: mode) { JarvisGymMediumWidgetView(entry: entry) }
            JarvisWidgetPreviewCard(family: .systemMedium, presentation: mode) { JarvisFactoryMediumWidgetView(entry: entry) }
            JarvisWidgetPreviewCard(family: .systemMedium, presentation: mode) {
                JarvisUpcomingWidgetView(entry: quietEntry, family: .systemMedium)
            }
        } else {
            JarvisWidgetPreviewCard(family: .systemLarge, presentation: mode) { JarvisHomeLargeWidgetView(entry: entry) }
            JarvisWidgetPreviewCard(family: .systemLarge, presentation: mode) {
                JarvisUpcomingWidgetView(entry: quietEntry, family: .systemLarge)
            }
        }
    }

    private var pageSmall: some View {
        VStack(spacing: 12) {
            HStack(spacing: 12) {
                JarvisWidgetPreviewCard(family: .systemSmall) { JarvisHomeSmallWidgetView(entry: entry) }
                JarvisWidgetPreviewCard(family: .systemSmall) { JarvisAgendaSmallWidgetView(entry: entry) }
            }
            HStack(spacing: 12) {
                JarvisWidgetPreviewCard(family: .systemSmall) {
                    JarvisUpcomingWidgetView(entry: entry, family: .systemSmall)
                }
                JarvisWidgetPreviewCard(family: .systemSmall) { JarvisReleasesSmallWidgetView(entry: entry) }
            }
            JarvisWidgetPreviewCard(family: .systemMedium) { JarvisHomeMediumWidgetView(entry: entry) }
        }
    }

    private var pageDay: some View {
        VStack(spacing: 12) {
            JarvisWidgetPreviewCard(family: .systemLarge) { JarvisHomeLargeWidgetView(entry: entry) }
            JarvisWidgetPreviewCard(family: .systemMedium) {
                JarvisUpcomingWidgetView(entry: entry, family: .systemMedium)
            }
            JarvisWidgetPreviewCard(family: .systemMedium) { JarvisGymMediumWidgetView(entry: entry) }
        }
    }

    private var pageHealth: some View {
        VStack(spacing: 12) {
            HStack(spacing: 12) {
                JarvisWidgetPreviewCard(family: .systemSmall) { JarvisGymStepsWidgetView(entry: entry) }
                JarvisWidgetPreviewCard(family: .systemSmall) { JarvisGymWorkoutsWidgetView(entry: entry) }
            }
            JarvisWidgetPreviewCard(family: .systemLarge) { JarvisGymLargeWidgetView(entry: entry) }
        }
    }

    private var pageFactory: some View {
        VStack(spacing: 12) {
            JarvisWidgetPreviewCard(family: .systemMedium) { JarvisFactoryMediumWidgetView(entry: entry) }
            JarvisWidgetPreviewCard(family: .systemLarge) { JarvisFactoryLargeWidgetView(entry: entry) }
        }
    }

    private var pageReleases: some View {
        VStack(spacing: 12) {
            JarvisWidgetPreviewCard(family: .systemSmall) { JarvisReleasesSmallWidgetView(entry: entry) }
            JarvisWidgetPreviewCard(family: .systemMedium) { JarvisReleasesMediumWidgetView(entry: entry) }
            JarvisWidgetPreviewCard(family: .systemLarge) { JarvisReleasesLargeWidgetView(entry: entry) }
        }
    }

    private var pageLock: some View {
        VStack(spacing: 14) {
            HStack(spacing: 12) {
                JarvisLockPreviewCard(family: .accessoryRectangular) {
                    JarvisLockUpNextWidgetView(entry: entry, familyOverride: .accessoryRectangular)
                }
                JarvisLockPreviewCard(family: .accessoryRectangular) { JarvisLockFactoryWidgetView(entry: entry) }
            }
            JarvisLockPreviewCard(family: .accessoryInline) {
                JarvisLockUpNextWidgetView(entry: entry, familyOverride: .accessoryInline)
            }
            HStack(spacing: 12) {
                JarvisLockPreviewCard(family: .accessoryCircular) { JarvisLockTasksWidgetView(entry: entry) }
                JarvisLockPreviewCard(family: .accessoryCircular) { JarvisLockTalkWidgetView() }
                control
            }
        }
    }

    /// A stand-in for the Control Centre control, which only the system can draw.
    private var control: some View {
        VStack(spacing: 4) {
            JarvisIcon(JarvisWidgetTopic.voice.launcherIcon).font(JarvisWidgetType.text(22, .semibold))
            Text(JarvisWidgetTopic.voice.launcherText).font(JarvisWidgetType.text(12, .medium))
        }
        .foregroundStyle(JarvisWidgetTone.ink)
        .frame(width: 76, height: 76)
        .background(JarvisWidgetTone.raised, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}

/// A Dynamic Island: black, with the dark colour scheme the system gives it.
private struct IslandStandIn<Content: View>: View {
    let width: CGFloat
    let height: CGFloat
    var radius: CGFloat = 40
    var inset: CGFloat = 16
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(.horizontal, inset)
            .frame(width: width, height: height)
            .background(Color.black, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .environment(\.colorScheme, .dark)
            .allowsHitTesting(false)
    }
}

struct JarvisActivitiesPreviewScreen: View {
    private let page = previewPage("activities-page")
    private let startedAt = Date.now.addingTimeInterval(-5 * 60 - 12)
    private let stages: [FactoryFlowStage] = [
        FactoryFlowStage(id: "plan", label: "Plan", state: "complete"),
        FactoryFlowStage(id: "build", label: "Build", state: "current"),
        FactoryFlowStage(id: "test", label: "Test", state: "pending"),
        FactoryFlowStage(id: "review", label: "Review", state: "pending"),
    ]
    private let wave: [Double] = (0..<26).map { 0.25 + 0.6 * abs(sin(Double($0) * 0.7)) }

    var body: some View {
        VStack(spacing: 14) {
            if page == 2 { voicePage } else { factoryPage }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(JarvisWidgetTone.palette.page)
        .ignoresSafeArea()
        .environment(\.dynamicTypeSize, .large)
    }

    // MARK: Factory

    private func factoryCard(
        phase: String, state: String, activity: String?, stages: [FactoryFlowStage]?
    ) -> some View {
        FactoryTaskActivitySurface(
            factoryTitle: "Factory", state: state, activity: activity, startedAt: startedAt, language: .en,
            taskTitle: "Update dependencies", phase: phase, flowStages: stages
        )
        .frame(width: 370)
        .background(JarvisWidgetTone.raised, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .allowsHitTesting(false)
    }

    private func factoryCompact(phase: String, state: String) -> some View {
        IslandStandIn(width: 250, height: 37, radius: 19, inset: 12) {
            HStack {
                FactoryIslandSymbol(phase: phase)
                Spacer(minLength: 20)
                FactoryIslandTrailing(
                    state: state, phase: phase, startedAt: startedAt, stages: stages, language: .en
                )
            }
        }
    }

    private var factoryPage: some View {
        VStack(spacing: 14) {
            factoryCard(phase: "running", state: "Running", activity: "Writing tests", stages: stages)
            factoryCard(phase: "waiting", state: "Needs you", activity: "Merge release PR", stages: stages)
            factoryCard(phase: "done", state: "Done", activity: nil, stages: nil)
            factoryCompact(phase: "running", state: "Running")
            factoryCompact(phase: "waiting", state: "Needs you")
            IslandStandIn(width: 370, height: 150, radius: 44, inset: 18) {
                FactoryTaskActivitySurface(
                    factoryTitle: "Factory", state: "Running", activity: "Writing tests", startedAt: startedAt,
                    language: .en, taskTitle: "Update dependencies", phase: "running", flowStages: stages
                )
            }
        }
    }

    // MARK: Voice

    private func voiceState(
        _ phase: VoiceLiveActivityPhase, muted: Bool = false
    ) -> VoiceActivityAttributes.ContentState {
        VoiceActivityAttributes.ContentState(phase: phase, isMuted: muted, waveform: wave)
    }

    private var voiceAttributes: VoiceActivityAttributes {
        VoiceActivityAttributes(sessionID: UUID(), startedAt: startedAt)
    }

    private func voiceSurface<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .frame(width: 370)
            .background(VoiceActivityTone(.standard).raised, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    private var voicePage: some View {
        let tone = VoiceActivityTone(.standard, island: true)
        return VStack(spacing: 14) {
            voiceSurface { VoiceActivityCard(attributes: voiceAttributes, state: voiceState(.listening)) }
            voiceSurface { VoiceActivityCard(attributes: voiceAttributes, state: voiceState(.muted, muted: true)) }
            voiceSurface {
                VoiceActivitySmall(attributes: voiceAttributes, state: voiceState(.listening))
                    .frame(height: 60, alignment: .leading)
            }
            HStack(spacing: 12) {
                IslandStandIn(width: 250, height: 37, radius: 19, inset: 12) {
                    HStack {
                        JarvisWidgetMark(size: 18)
                        Spacer(minLength: 20)
                        VoiceActivityWave(levels: wave, color: tone.accent, count: 6, height: 14, language: .en)
                            .frame(width: 26, height: 14)
                    }
                }
                IslandStandIn(width: 37, height: 37, radius: 19, inset: 9) { JarvisWidgetMark(size: 18) }
            }
            IslandStandIn(width: 370, height: 170, radius: 44, inset: 18) {
                VoiceActivityIslandOpen(attributes: voiceAttributes, state: voiceState(.speaking))
            }
        }
        .allowsHitTesting(false)
    }
}
#endif
