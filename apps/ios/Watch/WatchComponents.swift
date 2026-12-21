import JarvisCore
import SwiftUI

// The shared Watch components named in the design (`ScreenWatchApp`): buttons with ring buttons, rows, cards,
// status marks, the not-sent mark and the state views. Screens compose these and never style a control themselves.
// Every control is a plain `Button` with its own label, 40 pt or taller, with an accessibility label.

// MARK: - Buttons

/// The look of a ring button without the button: for a control whose touch is handled by something else, such as the
/// Write ring, which the system text field sits over.
struct WatchRingLabel: View {
    let icon: JarvisIconName
    var tone: WatchRingButton.Tone = .accent

    private var color: Color {
        switch tone {
        case .accent: WatchColor.accentInk
        case .critical: WatchColor.critical
        }
    }

    var body: some View {
        JarvisIcon(icon)
            .font(WatchFonts.icon())
            .foregroundStyle(color)
            .frame(width: WatchDesignMetrics.ringButton, height: WatchDesignMetrics.ringButton)
            .overlay { Circle().strokeBorder(color, lineWidth: WatchDesignMetrics.ringLine) }
            .contentShape(Circle())
    }
}

/// A 40 pt circle with a 1.5 pt line and no fill: Talk and Write beside the Dictate pill, Send and Stop in the
/// composer. The accent ring is the usual one; the critical ring is Stop.
struct WatchRingButton: View {
    enum Tone { case accent, critical }

    let icon: JarvisIconName
    let label: String
    var tone: Tone = .accent
    var isEnabled = true
    var identifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            WatchRingLabel(icon: icon, tone: tone)
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : WatchDesignMetrics.disabledOpacity)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }
}

/// A capsule button with a label and an optional symbol. `go` is the accent fill, `plain` the control fill and
/// `stop` the critical tint. `small` is the 32 pt form Voice uses while Jarvis is speaking.
struct WatchPill: View {
    enum Kind { case go, plain, stop }

    let title: String
    var icon: JarvisIconName?
    var kind: Kind = .plain
    var isSmall = false
    var expands = true
    var isEnabled = true
    var identifier = ""
    let action: () -> Void

    private var fill: Color {
        switch kind {
        case .go: WatchColor.accent
        case .plain: WatchColor.fillControl
        case .stop: WatchColor.criticalSoft
        }
    }

    private var foreground: Color {
        kind == .go ? WatchColor.onAccent : WatchColor.ink
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: WatchDesignMetrics.gap) {
                if let icon {
                    JarvisIcon(icon).font(WatchFonts.icon(small: isSmall))
                }
                Text(title).watchType(.pill).lineLimit(1).minimumScaleFactor(0.7)
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, WatchDesignMetrics.gap)
            .frame(maxWidth: expands ? .infinity : nil)
            .frame(height: isSmall ? WatchDesignMetrics.smallPillHeight : WatchDesignMetrics.pillHeight)
            .background(fill, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : WatchDesignMetrics.disabledOpacity)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }
}

/// A 46 pt round button with a symbol: Mute and End in Voice.
struct WatchRoundButton: View {
    enum Kind { case plain, stop }

    let icon: JarvisIconName
    let label: String
    var kind: Kind = .plain
    var size = WatchDesignMetrics.roundButton
    var isEnabled = true
    var identifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisIcon(icon)
                .font(WatchFonts.icon())
                .foregroundStyle(WatchColor.ink)
                .frame(width: size, height: size)
                .background(kind == .stop ? WatchColor.criticalSoft : WatchColor.fillControl, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : WatchDesignMetrics.disabledOpacity)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }
}

/// The 30 pt round accent button at the top left of Home that opens "Start a chat". It is a label: put it in a
/// `NavigationLink` with `.buttonStyle(.plain)`.
struct WatchChatButtonLabel: View {
    var body: some View {
        JarvisIcon(.ellipsisBubble)
            .font(WatchFonts.icon(small: true))
            .foregroundStyle(WatchColor.onAccent)
            .frame(width: WatchDesignMetrics.chatButton, height: WatchDesignMetrics.chatButton)
            .background(WatchColor.accent, in: Circle())
            .frame(minWidth: WatchDesignMetrics.chatButton + WatchDesignMetrics.gap,
                   minHeight: WatchDesignMetrics.chatButton + WatchDesignMetrics.gap)
            .contentShape(Rectangle())
    }
}

// MARK: - Rows, cards and labels

/// A row on the surface colour: at least 38 pt tall, with its content set by the screen. Wrap it in a `Button` or
/// `NavigationLink` with `.buttonStyle(.plain)` when it acts.
struct WatchRow<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(.horizontal, WatchDesignMetrics.rowPaddingHorizontal)
            .padding(.vertical, WatchDesignMetrics.rowPaddingVertical)
            .frame(maxWidth: .infinity, minHeight: WatchDesignMetrics.rowMinHeight, alignment: .leading)
            .background(WatchColor.surfaceRaised, in: RoundedRectangle(cornerRadius: WatchDesignMetrics.rowRadius))
            .contentShape(RoundedRectangle(cornerRadius: WatchDesignMetrics.rowRadius))
    }
}

/// A card: the "Now" card sits on the accent tint, the Training card on the raised surface.
struct WatchCard<Content: View>: View {
    var fill: Color = WatchColor.surfaceRaised
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(.top, WatchDesignMetrics.cardPaddingTop)
            .padding(.horizontal, WatchDesignMetrics.cardPaddingHorizontal)
            .padding(.bottom, WatchDesignMetrics.cardPaddingBottom)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(fill, in: RoundedRectangle(cornerRadius: WatchDesignMetrics.cardRadius))
    }
}

/// A small tile in the "All pages" grid.
struct WatchTile: View {
    let title: String
    let icon: JarvisIconName

    var body: some View {
        HStack(spacing: WatchDesignMetrics.gap) {
            JarvisIcon(icon).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
            Text(title).watchType(.label).foregroundStyle(WatchColor.ink).lineLimit(1).minimumScaleFactor(0.8)
        }
        .padding(.horizontal, WatchDesignMetrics.rowPaddingHorizontal)
        .frame(maxWidth: .infinity, minHeight: WatchDesignMetrics.tileHeight, alignment: .leading)
        .background(WatchColor.fillControl, in: RoundedRectangle(cornerRadius: WatchDesignMetrics.tileRadius))
        .contentShape(RoundedRectangle(cornerRadius: WatchDesignMetrics.tileRadius))
    }
}

/// The label above a group of rows, with an optional count or note on the right.
struct WatchSectionLabel: View {
    let title: String
    var trailing: String?

    var body: some View {
        HStack {
            Text(title).watchType(.label).foregroundStyle(WatchColor.inkMuted)
            Spacer(minLength: WatchDesignMetrics.gap)
            if let trailing {
                Text(trailing).watchType(.label).foregroundStyle(WatchColor.inkMuted)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A meter: a 5 pt track with a filled part, `value` against `goal`.
struct WatchMeter: View {
    let value: Double
    let goal: Double
    let color: Color

    private var share: Double {
        guard goal > 0, value.isFinite else { return 0 }
        return min(1, max(0, value / goal))
    }

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Capsule().fill(WatchColor.track)
                Capsule().fill(color).frame(width: geometry.size.width * share)
            }
        }
        .frame(height: WatchDesignMetrics.meterHeight)
        .accessibilityHidden(true)
    }
}

// MARK: - Status marks

/// A status that is never colour alone: a symbol and a colour together.
struct WatchStatusMark: View {
    enum Kind { case ok, caution, critical, neutral }

    let kind: Kind

    private var icon: JarvisIconName {
        switch kind {
        case .ok: .checkmarkCircleFill
        case .caution: .clock
        case .critical: .exclamationmarkTriangleFill
        case .neutral: .circle
        }
    }

    private var color: Color {
        switch kind {
        case .ok: WatchColor.positive
        case .caution: WatchColor.caution
        case .critical: WatchColor.critical
        case .neutral: WatchColor.inkMuted
        }
    }

    var body: some View {
        JarvisIcon(icon).font(WatchFonts.icon(small: true)).foregroundStyle(color).accessibilityHidden(true)
    }
}

/// The 20 pt circle at the start of a task row.
struct WatchTickCircle: View {
    let done: Bool

    var body: some View {
        ZStack {
            Circle().strokeBorder(done ? WatchColor.accent : WatchColor.inkFaint, lineWidth: WatchDesignMetrics.tickLine)
            if done {
                JarvisIcon(.checkmark).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accent)
            }
        }
        .frame(width: WatchDesignMetrics.tickCircle, height: WatchDesignMetrics.tickCircle)
        .accessibilityHidden(true)
    }
}

/// A count in an accent capsule.
struct WatchCountBadge: View {
    let count: Int

    var body: some View {
        Text("\(count)")
            .watchType(.label)
            .foregroundStyle(WatchColor.onAccent)
            .padding(.horizontal, WatchDesignMetrics.gap)
            .frame(minWidth: WatchDesignMetrics.tickCircle, minHeight: WatchDesignMetrics.tickCircle)
            .background(WatchColor.accent, in: Capsule())
    }
}

/// Under a message that did not go out: a symbol and "Not sent", with Retry when the screen can retry.
struct WatchNotSentMark: View {
    var retry: (() -> Void)?

    var body: some View {
        HStack(spacing: WatchDesignMetrics.gap) {
            JarvisIcon(.exclamationmarkTriangleFill).font(WatchFonts.icon(small: true)).accessibilityHidden(true)
            Text("Not sent").watchType(.label)
            if let retry {
                Button("Retry", action: retry).buttonStyle(.plain).watchType(.label).underline()
            }
        }
        .foregroundStyle(WatchColor.critical)
        // Contain, not combine: a combined element would hide the Retry button from VoiceOver.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("watch.chat.notSent")
    }
}

// MARK: - States

/// A whole-screen state: loading, empty, offline, failed or signed out. A symbol, one headline, a sentence and up
/// to two actions, centred in the page.
struct WatchStateView: View {
    struct Action {
        let title: String
        var icon: JarvisIconName?
        var kind: WatchPill.Kind = .plain
        let run: () -> Void
    }

    var icon: JarvisIconName?
    let title: String
    var message: String?
    var isLoading = false
    var actions: [Action] = []

    var body: some View {
        VStack(spacing: WatchDesignMetrics.gap) {
            if isLoading {
                JarvisProgressIndicator()
            } else if let icon {
                JarvisIcon(icon).font(WatchFonts.icon()).foregroundStyle(WatchColor.inkMuted)
            }
            Text(title).watchType(.state).foregroundStyle(WatchColor.ink).multilineTextAlignment(.center)
            // Retry and the other actions come straight under the title, so they sit on the first screen of a small
            // Watch; the explanation follows below them (#2389: Retry was below the fold on Agenda and Home offline).
            ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                WatchPill(title: action.title, icon: action.icon, kind: action.kind, action: action.run)
            }
            if let message {
                Text(message).watchType(.caption).foregroundStyle(WatchColor.inkMuted).multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(WatchDesignMetrics.pagePadding)
        .accessibilityElement(children: .contain)
    }

    static func loading(_ title: String = "Loading") -> WatchStateView {
        WatchStateView(title: title, isLoading: true)
    }

    static func empty(_ title: String, message: String? = nil, icon: JarvisIconName = .tray) -> WatchStateView {
        WatchStateView(icon: icon, title: title, message: message)
    }

    /// The iPhone cannot be reached. Retry asks again; Dictate still works without it where the screen offers it.
    static func offline(retry: @escaping () -> Void, dictate: (() -> Void)? = nil) -> WatchStateView {
        var actions = [Action(title: "Retry", icon: .arrowClockwise, run: retry)]
        if let dictate { actions.append(Action(title: "Dictate", icon: .micFill, kind: .go, run: dictate)) }
        return WatchStateView(icon: .wifiSlash, title: "iPhone not reachable",
                              message: "Connect to your iPhone and open Jarvis.", actions: actions)
    }

    static func signedOut(retry: @escaping () -> Void) -> WatchStateView {
        WatchStateView(icon: .lock, title: "Signed out", message: "Sign in to Jarvis on your iPhone.",
                       actions: [Action(title: "Retry", icon: .arrowClockwise, run: retry)])
    }

    static func failed(_ message: String, retry: @escaping () -> Void) -> WatchStateView {
        WatchStateView(icon: .exclamationmarkTriangle, title: "Something went wrong", message: message,
                       actions: [Action(title: "Retry", icon: .arrowClockwise, run: retry)])
    }
}
