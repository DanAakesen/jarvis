import JarvisCore
import SwiftUI

/// The delivery summary that Home and the Delivery widgets share (#2688): the overview of up to three projects, read
/// through the cache the Factory page uses and merged by `JarvisWidgetBuilder.delivery`. The backend reconciles
/// GitHub itself, so this is one read per project and never a second source.
enum FactoryDeliveryLoader {
    static func load(client: JarvisFactoryClient, now: Date = Date()) async throws -> JarvisDeliveryWidgetData {
        var overviews: [FactoryOverview] = []
        for project in try await client.projects().prefix(3) {
            let projectID = project.id
            let resolved: JarvisResolved<FactoryOverview> = await JarvisAppCache.repository(
                .factory, scope: "overview:\(projectID)"
            ) { try await client.fetchOverview(projectId: projectID, validator: $0) }.resolve()
            guard let overview = resolved.value else { throw resolved.error ?? JarvisClientError.networkFailure }
            overviews.append(overview)
        }
        return JarvisWidgetBuilder.delivery(now: now, overviews: overviews)
    }
}

/// What the Home delivery card shows and whether it exists. Home keeps the order (`JarvisHomeSection.delivery`) and
/// owns the one instance; this owns the data. A failed read keeps the last summary and says so on the card, and no
/// client or no work at all means `isAvailable` is false, so the card is not drawn and does not take a place.
@MainActor
final class FactoryDeliveryHomeModel: ObservableObject {
    @Published private(set) var data: JarvisDeliveryWidgetData?
    @Published private(set) var refreshFailed = false

    var isAvailable: Bool { data.map { !$0.isEmpty } ?? false }

    /// Call when Home appears, when the app returns to the foreground and when the Factory client changes. Pass nil
    /// when signed out or without a Factory client: the summary is dropped so nothing old stays on Home.
    func load(client: JarvisFactoryClient?) async {
        guard let client else {
            data = nil
            refreshFailed = false
            return
        }
        do {
            let loaded = try await FactoryDeliveryLoader.load(client: client)
            guard !Task.isCancelled else { return }
            data = loaded
            refreshFailed = false
        } catch {
            guard !Task.isCancelled else { return }
            refreshFailed = true
        }
    }
}

/// The Home card for the delivery overview: the four counts and the one piece of work that needs Dan, else the first
/// one that is working. It reads only; tapping hands over to the caller, which opens the Factory Floor.
struct FactoryDeliveryHomeCard: View {
    @ObservedObject var model: FactoryDeliveryHomeModel
    let onOpen: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        if let data = model.data, !data.isEmpty {
            Button(action: onOpen) {
                JarvisPanel(title: "Delivery") {
                    VStack(alignment: .leading, spacing: theme.spacing.small) {
                        FactoryDeliveryCounts(
                            needsDan: data.needsDan, working: data.working, queued: data.queued, done: data.done
                        )
                        if let item = data.items.first { attention(item) } else { nothingNeedsYou }
                        if data.isStale || model.refreshFailed { freshness(data) }
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityHint("Opens the delivery overview")
            .accessibilityIdentifier("home.delivery")
        }
    }

    private func attention(_ item: JarvisDeliveryWidgetData.Item) -> some View {
        let palette = design.palette
        let needsDan = item.tone == .needsDan
        return VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            Text("#\(item.id) \(item.title)")
                .font(JarvisFont.font(size: 14, weight: .medium))
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.leading)
                .lineLimit(2)
            Text(item.line)
                .font(JarvisFont.font(size: 12.5, weight: needsDan ? .medium : .regular))
                .foregroundStyle(needsDan ? palette.critical : palette.inkMuted)
                .multilineTextAlignment(.leading)
                .lineLimit(2)
            if item.stepCount > 0 {
                JarvisStatusStrip(
                    segments: (0..<item.stepCount).map { index -> JarvisStatusDot.Tone in
                        index < item.stepsDone ? .ok : .off
                    }
                )
            }
        }
    }

    private var nothingNeedsYou: some View {
        Text("Nothing needs you.")
            .font(JarvisFont.font(size: 13))
            .foregroundStyle(design.palette.inkMuted)
    }

    private func freshness(_ data: JarvisDeliveryWidgetData) -> some View {
        JarvisFreshness(
            state: .stale,
            text: model.refreshFailed
                ? "Last available"
                : "Not rechecked since \(data.generatedAt.formatted(date: .omitted, time: .shortened))"
        )
    }
}
