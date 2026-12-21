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

    func latestFrame() -> Data? {
        // The frame file has no owner of its own: it is read only while the marker shows this party's broadcast. With
        // no marker at all the general reader keeps reading a frame that is still fresh, as it always did.
        if let marker {
            guard marker.isVisible(to: viewpoint) else { return nil }
        } else if viewpoint != .general {
            return nil
        }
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
        return data
    }

    /// The newest frame together with the broadcast it belongs to. A new broadcast removes the old frame before it
    /// writes its own id, so a frame read between two reads of the same id is of that broadcast; if the id changed or
    /// is unknown there is no frame, never a frame of an unproven share.
    func latestShareFrame() -> (jpeg: Data, shareID: String)? {
        guard let before = shareID, let jpeg = latestFrame(), shareID == before else { return nil }
        return (jpeg, before)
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
