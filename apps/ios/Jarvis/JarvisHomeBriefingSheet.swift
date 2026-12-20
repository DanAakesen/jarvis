import JarvisCore
import SwiftUI

/// A tapped Lock Screen Home briefing message. `ref` is the message the widget drew; nil opens the current one.
struct JarvisHomeBriefingRequest: Identifiable, Equatable {
    let id = UUID()
    let ref: JarvisHomeBriefingRef?
}

/// The full Home briefing message behind the Lock Screen widget. It reads the briefing again (`GET /home/briefing`,
/// never a new briefing and never a model call) and shows the matching message, says so when the message was updated
/// since the widget drew it, and says plainly when it is gone.
struct JarvisHomeBriefingSheet: View {
    private enum Phase {
        case loading
        case opened(JarvisHomeBriefingOpening)
        case olderServer
        case failed(isOffline: Bool)
    }

    let request: JarvisHomeBriefingRequest
    let client: JarvisClient?
    let onClose: () -> Void
    @State private var phase = Phase.loading
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.medium) {
                    content
                }
                .padding(.horizontal)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .jarvisAmbientBackground()
            .navigationTitle("Home briefing")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    JarvisSheetCloseButton(title: "Close", action: onClose)
                }
            }
        }
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("home.briefing.sheet")
        .task { await load() }
    }

    @ViewBuilder
    private var content: some View {
        switch phase {
        case .loading:
            JarvisLoadingView(title: "Reading the briefing")
                .padding(.top, theme.spacing.large)
        case .opened(let opening):
            opened(opening)
        case .olderServer:
            JarvisEmptyState(
                title: "No Home briefing on this server yet",
                message: "It appears here once the server has one."
            )
            .jarvisDashboardSurface()
        case .failed(let isOffline):
            JarvisFailureNotice(
                title: isOffline ? "You are offline" : "The briefing could not be read",
                message: isOffline ? "Connect and try again." : "Nothing was changed. Try again.",
                actionTitle: "Try again",
                action: { Task { await load() } }
            )
            .jarvisDashboardSurface()
        }
    }

    @ViewBuilder
    private func opened(_ opening: JarvisHomeBriefingOpening) -> some View {
        switch opening {
        case .current(let item):
            itemPanel(item)
        case .revised(let item):
            JarvisStatusBanner(
                systemImage: "arrow.triangle.2.circlepath",
                title: "Updated.",
                message: "This message changed after the Lock Screen showed it."
            )
            itemPanel(item)
        case .gone(let remaining):
            JarvisStatusBanner(
                systemImage: "clock",
                title: "No longer current.",
                message: "The message on the Lock Screen has expired or been replaced. This is what is current now."
            )
            ForEach(remaining, id: \.id) { itemPanel($0) }
        case .nothing(let state):
            JarvisEmptyState(
                title: state == .unavailable ? "The briefing is unavailable" : "No briefing right now",
                message: state == .unavailable ? "Its sources could not be read. It returns when they can." : "A message appears here when there is one."
            )
            .jarvisDashboardSurface()
        }
    }

    private func itemPanel(_ item: JarvisHomeBriefingItem) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            Text(item.headline)
                .jarvisType(.heading)
                .foregroundStyle(JarvisTextTone.primary.style)
                .accessibilityAddTraits(.isHeader)
            Text(item.body)
                .jarvisType(.body)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: theme.spacing.small) {
                ForEach(item.highlights, id: \.self) { JarvisInlineTag(title: $0) }
            }
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisDashboardSurface()
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("home.briefing.item")
    }

    private func load() async {
        phase = .loading
        guard let client else {
            phase = .failed(isOffline: false)
            return
        }
        do {
            switch try await JarvisHomeBriefingClient(client: client).read() {
            case .olderServer:
                phase = .olderServer
            case .briefing(let briefing):
                phase = .opened(JarvisHomeBriefingOpening.resolve(request.ref, in: briefing, now: Date()))
            }
        } catch is CancellationError {
            return
        } catch let error as JarvisClientError {
            phase = .failed(isOffline: error == .networkFailure || error == .timedOut)
        } catch {
            phase = .failed(isOffline: false)
        }
    }
}
