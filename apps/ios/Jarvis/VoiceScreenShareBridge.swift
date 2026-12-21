import Foundation

struct VoiceScreenShareBridge {
    private let fileManager = FileManager.default

    private var containerURL: URL? {
        VoiceScreenShareContract.containerURL()
    }

    /// The broadcast's own id and whether it is live, read together so a screen never pairs one with the other's state.
    @concurrent
    func readHeartbeat() async -> (isSharing: Bool, shareID: String?) {
        let sharing = isSharing
        return (sharing, sharing ? shareID : nil)
    }

    var isSharing: Bool {
        guard let containerURL else { return false }
        let activeURL = containerURL.appendingPathComponent(VoiceScreenShareContract.activeFileName)
        guard let attributes = try? fileManager.attributesOfItem(atPath: activeURL.path),
              let modifiedAt = attributes[.modificationDate] as? Date else {
            return false
        }
        return Date().timeIntervalSince(modifiedAt) <= VoiceScreenShareContract.markerFreshness
    }

    /// The unique id the broadcast extension minted when this broadcast began, kept in its live marker. Nil when the
    /// marker is absent, stale, empty or not a short plain id: the frame of such a share is never matched to another.
    var shareID: String? {
        guard isSharing, let containerURL,
              let data = try? Data(contentsOf: containerURL.appendingPathComponent(VoiceScreenShareContract.activeFileName)),
              data.count <= 64,
              let text = String(data: data, encoding: .utf8) else {
            return nil
        }
        let id = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return id.isEmpty ? nil : id
    }

    func latestFrame() -> Data? {
        guard let containerURL else { return nil }
        let frameURL = containerURL.appendingPathComponent(VoiceScreenShareContract.frameFileName)
        guard let attributes = try? fileManager.attributesOfItem(atPath: frameURL.path),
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

    func requestStop() {
        guard let containerURL else { return }
        try? Data().write(
            to: containerURL.appendingPathComponent(VoiceScreenShareContract.stopFileName),
            options: .atomic
        )
    }
}
