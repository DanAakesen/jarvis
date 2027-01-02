import Foundation
import JarvisCore

/// The app's side of the files it shares with the broadcast extension. A bridge sees one party's broadcast: the general
/// one (Chat, Voice, Control Center) by default, or the one made for a single Live request. A broadcast that belongs to
/// the other party is not sharing, has no id and no frame, so one party never adopts, reads or ends the other's.
struct VoiceScreenShareBridge {
    private let fileManager = FileManager.default
    let viewpoint: ScreenShareHandoff.Owner

    init(viewpoint: ScreenShareHandoff.Owner = .general) {
        self.viewpoint = viewpoint
    }

    private var containerURL: URL? {
        VoiceScreenShareContract.containerURL()
    }

    private func fileURL(_ name: String) -> URL? {
        containerURL?.appendingPathComponent(name)
    }

    private var marker: ScreenShareHandoff.Marker? {
        guard let url = fileURL(VoiceScreenShareContract.activeFileName) else { return nil }
        return ScreenShareHandoff.readMarker(at: url, freshFor: VoiceScreenShareContract.markerFreshness)
    }

    /// Whose broadcast is running, whoever's it is. Nil when none is.
    var runningOwner: ScreenShareHandoff.Owner? { marker?.owner }

    @concurrent
    func hasRunningBroadcast() async -> Bool { runningOwner != nil }

    static let privateReview: ScreenShareHandoff.PrivateReview? = {
        guard let container = VoiceScreenShareContract.containerURL() else { return nil }
        let review = ScreenShareHandoff.PrivateReview(container: container)
        review.reset()
        return review
    }()

    /// The broadcast's own id and whether it is live, read together so a screen never pairs one with the other's state.
    @concurrent
    func readHeartbeat() async -> (isSharing: Bool, shareID: String?) {
        let sharing = isSharing
        return (sharing, sharing ? shareID : nil)
    }

    var isSharing: Bool {
        marker?.isVisible(to: viewpoint) == true
    }

    /// The unique id the broadcast extension minted when this broadcast began, kept in its live marker. Nil when the
    /// marker is absent, stale, empty, not a plain id or the other party's: the frame of such a share is never matched
    /// to another.
    var shareID: String? {
        guard let marker, marker.isVisible(to: viewpoint) else { return nil }
        return marker.token
    }

    /// Both reads must name the same broadcast. A fresh file alone cannot identify its owner.
    func latestShareFrame(matching expected: String? = nil) -> (jpeg: Data, shareID: String)? {
        guard Self.privateReview?.active != true,
              let before = shareID, expected == nil || before == expected else { return nil }
        guard let frameURL = fileURL(VoiceScreenShareContract.frameFileName),
              let attributes = try? fileManager.attributesOfItem(atPath: frameURL.path),
              let modifiedAt = attributes[.modificationDate] as? Date,
              Date().timeIntervalSince(modifiedAt) <= VoiceScreenShareContract.markerFreshness,
              let data = try? Data(contentsOf: frameURL),
              data.count >= VoiceScreenShareContract.minimumJPEGBytes,
              data.count <= VoiceScreenShareContract.maximumFrameBytes,
              data.starts(with: VoiceScreenShareContract.jpegStartMarker),
              data.suffix(2).elementsEqual(VoiceScreenShareContract.jpegEndMarker) else {
            return nil
        }
        guard shareID == before, Self.privateReview?.active != true else { return nil }
        return (data, before)
    }

    /// Chat's and Voice's stop. A Live broadcast does not answer it: only the Live request that made it can end it.
    func requestStop() {
        guard let containerURL else { return }
        try? Data().write(
            to: containerURL.appendingPathComponent(VoiceScreenShareContract.stopFileName),
            options: .atomic
        )
    }

    // MARK: A Live request (a bridge with a Live viewpoint)

    private var liveRequest: (id: String, url: URL)? {
        guard case let .live(id) = viewpoint, let url = fileURL(VoiceScreenShareContract.requestFileName) else { return nil }
        return (id, url)
    }

    /// Claims the next broadcast for this request, before the system's sheet is shown.
    func openRequest() {
        guard let liveRequest else { return }
        ScreenShareHandoff.writeRequest(id: liveRequest.id, state: .requested, at: liveRequest.url)
    }

    /// Tells the extension the app is still here, while it waits for the sheet and while the broadcast runs.
    func renewRequest() {
        guard let liveRequest else { return }
        ScreenShareHandoff.renewRequest(id: liveRequest.id, at: liveRequest.url)
    }

    /// Ends this request's broadcast, or the one that is about to start, even before it has begun. Written at once and
    /// read by the extension when it starts and on every heartbeat, so it holds while the app is suspended.
    func cancelRequest() {
        guard let liveRequest else { return }
        ScreenShareHandoff.cancelRequest(id: liveRequest.id, at: liveRequest.url, runningBroadcast: runningOwner)
    }
}
