import JarvisCore
import SwiftUI

// Small shared pieces the page screens compose, on top of the part 1 components in `WatchComponents.swift`.

/// The label of a row that opens something: an optional symbol, a title, a detail and a chevron. Put it in a
/// `NavigationLink` or a `Button` with `.buttonStyle(.plain)`.
struct WatchNavRowLabel: View {
    let title: String
    var detail: String?
    var icon: JarvisIconName?
    var tone: Color = WatchColor.ink

    var body: some View {
        WatchRow {
            HStack(spacing: WatchDesignMetrics.gap) {
                if let icon {
                    JarvisIcon(icon).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
                        .accessibilityHidden(true)
                }
                Text(title).watchType(.rowTitle).foregroundStyle(tone).lineLimit(2)
                Spacer(minLength: WatchDesignMetrics.gap)
                if let detail {
                    Text(detail).watchType(.small).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                }
                JarvisIcon(.chevronRight).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.inkFaint)
                    .accessibilityHidden(true)
            }
        }
    }
}

/// A fact in a detail page: a small label above its value.
struct WatchFactRow: View {
    let label: String
    let value: String

    var body: some View {
        WatchRow {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).watchType(.small).foregroundStyle(WatchColor.inkMuted)
                Text(value).watchType(.body).foregroundStyle(WatchColor.ink)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// A number with a minus button and a plus button: the lift weight, reps and sets.
struct WatchStepper: View {
    let title: String
    let value: String
    var canDecrease = true
    var canIncrease = true
    var isEnabled = true
    let decrease: () -> Void
    let increase: () -> Void

    var body: some View {
        WatchCard {
            HStack(spacing: WatchDesignMetrics.gap) {
                WatchRoundButton(icon: .minus, label: "Decrease \(title)", size: WatchDesignMetrics.ringButton,
                                 isEnabled: isEnabled && canDecrease, action: decrease)
                VStack(spacing: 0) {
                    Text(value).watchType(.number).foregroundStyle(WatchColor.ink).lineLimit(1).minimumScaleFactor(0.6)
                    Text(title).watchType(.label).foregroundStyle(WatchColor.inkMuted)
                        .lineLimit(1).minimumScaleFactor(0.7)
                }
                .frame(maxWidth: .infinity)
                .accessibilityElement(children: .combine)
                WatchRoundButton(icon: .plus, label: "Increase \(title)", size: WatchDesignMetrics.ringButton,
                                 isEnabled: isEnabled && canIncrease, action: increase)
            }
        }
    }
}

/// A message under a form or a detail: a symbol and a sentence, for a failure or a note.
struct WatchNote: View {
    enum Kind { case info, caution, critical }

    let text: String
    var kind: Kind = .info

    private var mark: WatchStatusMark.Kind {
        switch kind {
        case .info: .neutral
        case .caution: .caution
        case .critical: .critical
        }
    }

    private var tone: Color {
        kind == .critical ? WatchColor.critical : WatchColor.inkMuted
    }

    /// Beside this week's counts when the iPhone could not read Apple Health or its uploaded rows.
    static var trainingNotUpdated: WatchNote { WatchNote(text: "Not updated. Unlock iPhone if locked.", kind: .caution) }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: WatchDesignMetrics.gap) {
            WatchStatusMark(kind: mark)
            Text(text).watchType(.small).foregroundStyle(tone).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}

/// A row with a circle that is filled when on: "Due date", "Remind at due time". The state is spoken as On or Off.
struct WatchToggleRow: View {
    let title: String
    @Binding var isOn: Bool

    var body: some View {
        Button { isOn.toggle() } label: {
            WatchRow {
                HStack(spacing: WatchDesignMetrics.gap) {
                    Text(title).watchType(.body).foregroundStyle(WatchColor.ink)
                    Spacer(minLength: WatchDesignMetrics.gap)
                    WatchTickCircle(done: isOn)
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(isOn ? "On" : "Off")
    }
}

/// The round "+" at the top right of a list that can add something. Put it in a `Button` with `.buttonStyle(.plain)`.
struct WatchAddButtonLabel: View {
    var body: some View {
        JarvisIcon(.plus)
            .font(WatchFonts.icon(small: true))
            .foregroundStyle(WatchColor.onAccent)
            .frame(width: WatchDesignMetrics.chatButton, height: WatchDesignMetrics.chatButton)
            .background(WatchColor.accent, in: Circle())
            .frame(minWidth: WatchDesignMetrics.chatButton + WatchDesignMetrics.gap,
                   minHeight: WatchDesignMetrics.chatButton + WatchDesignMetrics.gap)
            .contentShape(Rectangle())
    }
}

/// Closes a pushed screen or a sheet when the account signs out, so it does not keep showing what it had read. The
/// screen underneath shows the signed-out state.
private struct WatchDismissOnSignOut: ViewModifier {
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .onChange(of: connection.signOutGeneration) { _, _ in dismiss() }
            .onChange(of: connection.isSignedOut) { _, signedOut in if signedOut { dismiss() } }
    }
}

extension View {
    func watchDismissOnSignOut() -> some View { modifier(WatchDismissOnSignOut()) }
}

/// The label of a row that starts a new entry: "Log lift", "Log session".
struct WatchNewEntryLabel: View {
    let title: String

    var body: some View {
        WatchRow {
            HStack(spacing: WatchDesignMetrics.gap) {
                JarvisIcon(.plus).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.accentInk)
                Text(title).watchType(.rowTitle).foregroundStyle(WatchColor.ink)
            }
        }
    }
}

/// A choice in a short grid that is on or off, such as a muscle group. On shows a check on the accent tint.
struct WatchChoiceChip: View {
    let title: String
    let isOn: Bool
    var isEnabled = true
    var identifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: WatchDesignMetrics.gap / 2) {
                if isOn {
                    JarvisIcon(.checkmark).font(WatchFonts.icon(small: true)).accessibilityHidden(true)
                }
                Text(title).watchType(.label).lineLimit(1).minimumScaleFactor(0.6)
            }
            .foregroundStyle(isOn ? WatchColor.ink : WatchColor.inkMuted)
            .padding(.horizontal, WatchDesignMetrics.gap / 2)
            .frame(maxWidth: .infinity, minHeight: WatchDesignMetrics.pillHeight)
            .background(isOn ? WatchColor.accentSoft : WatchColor.surfaceRaised,
                        in: RoundedRectangle(cornerRadius: WatchDesignMetrics.tileRadius))
            .contentShape(RoundedRectangle(cornerRadius: WatchDesignMetrics.tileRadius))
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .opacity(isEnabled ? 1 : WatchDesignMetrics.disabledOpacity)
        .accessibilityLabel(title)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}
