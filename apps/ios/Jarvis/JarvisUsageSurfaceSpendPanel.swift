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

    var body: some View {
        if let owner {
            content(owner).task { await owner.loadSpending() }
        }
    }

    @ViewBuilder
    private func content(_ owner: JarvisOwnerControlsModel) -> some View {
        if let breakdown = owner.spending.value {
            JarvisPanel(title: "PI spend by surface") {
                VStack(alignment: .leading, spacing: 0) {
                    if let failure = owner.spending.failure {
                        JarvisOwnerStaleLine(
                            failure: failure, loadedAt: owner.spending.loadedAt, language: language,
                            identifier: "usage.surfaces.stale"
                        ) { Task { await owner.loadSpending() } }
                    }
                    ForEach(Array(breakdown.orderedSurfaces.enumerated()), id: \.element.key) { index, entry in
                        JarvisKeyValueRow(
                            label: Self.title(entry.key), value: Self.value(entry.surface),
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
