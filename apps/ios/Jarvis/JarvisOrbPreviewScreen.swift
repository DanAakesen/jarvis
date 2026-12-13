#if DEBUG
import JarvisCore
import SwiftUI

/// Debug builds only: the filament orb alone on the page colour, held in one state, so the simulator captures can
/// compare it with the design (`.agents/skills/jarvis-design/reference/assets/orb2.js`). Real builds contain none of
/// this. Launch arguments:
/// - `--orb-preview` opens it instead of the app.
/// - `--orb-state=<state>` picks the state (`JarvisFilamentOrbState` raw value; default `listening`).
/// - `--orb-cycle` steps through every state, a few seconds each, to watch the blends.
/// - `--orb-muted` mutes the microphone; `--orb-level=<0…1>` fixes the voice level instead of the synthetic voice.
/// - `--orb-size=<points>` sets the orb's side (default 320, the iPhone voice stage).
/// Colours are Orange for the simulator's appearance; Reduce Motion and the saved motion setting apply as in the app.
struct JarvisOrbPreviewScreen: View {
    private static let cycleInterval = 3.0
    private static let phoneVoiceSide = 320.0

    @Environment(\.colorScheme) private var colorScheme
    @State private var state: JarvisFilamentOrbState
    private let cycles: Bool
    private let isMicMuted: Bool
    private let level: Double?
    private let side: Double

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        func value(_ name: String) -> String? {
            arguments.first { $0.hasPrefix("--\(name)=") }.map { String($0.dropFirst(name.count + 3)) }
        }
        _state = State(initialValue: value("orb-state").flatMap(JarvisFilamentOrbState.init(rawValue:)) ?? .listening)
        cycles = arguments.contains("--orb-cycle")
        isMicMuted = arguments.contains("--orb-muted")
        level = value("orb-level").flatMap(Double.init)
        side = value("orb-size").flatMap(Double.init) ?? Self.phoneVoiceSide
    }

    var body: some View {
        // The page and faint-ink tokens of the Orange theme (`project/tokens.json`), until the shared token layer
        // provides them.
        let dark = colorScheme == .dark
        let page = dark ? Color(red: 0x14 / 255, green: 0x12 / 255, blue: 0x11 / 255)
            : Color(red: 0xf7 / 255, green: 0xf5 / 255, blue: 0xf4 / 255)
        let faint = dark ? Color(red: 0x8f / 255, green: 0x8b / 255, blue: 0x87 / 255)
            : Color(red: 0x70 / 255, green: 0x6b / 255, blue: 0x66 / 255)
        JarvisThemeVStack(spacing: .medium) {
            JarvisFilamentOrb(state: state, audioLevel: level, isMicMuted: isMicMuted)
                .frame(width: side, height: side)
            Text(verbatim: isMicMuted ? "\(state.rawValue) · muted" : state.rawValue)
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(faint)
                .accessibilityIdentifier("orb-preview-state")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(page)
        .ignoresSafeArea()
        .task {
            guard cycles else { return }
            let states = JarvisFilamentOrbState.allCases
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(Self.cycleInterval))
                let next = states[((states.firstIndex(of: state) ?? 0) + 1) % states.count]
                state = next
            }
        }
    }
}
#endif
