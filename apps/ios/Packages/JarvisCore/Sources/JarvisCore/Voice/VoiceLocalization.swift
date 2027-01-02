import Foundation

public enum JarvisVoiceLocalizationKey: String, CaseIterable, Sendable {
    case connecting, reconnecting, offline, muted, listening, thinking, speaking, ended
    case openSettings, signInRequired, reconnect, mute, unmute, speaker, outputUnavailable, end, minimize, restore, orb
    case enableVideo
    case camera, stopCamera, cameraSettings, viewfinder, add, photoReady, takePhoto, close
    case shareScreen, stopSharing, sharingScreen, stop, broadcastPicker
    case unavailable, visualUnavailable, cameraUnavailable, frameUnavailable, playbackUnavailable, microphoneUnavailable
    case signInError, tryLater, imageLimit, imageRateLimit, imageUnavailable
    case preview
    case screenShareUnavailable
    case sentPhoto, sentVideo, sentScreen
    case openingMicrophone, connectingJarvis, reconnectingTry, microphoneMuted
    case connectionDropped, voiceStopped, startVoiceAgain, disableVideo, acting, accessEndedUnconfirmed
    case cameraStarting, cameraNotAllowed, cameraNotAllowedBody, cameraUnavailableTitle, cameraTryAgain, cameraShotFailed
    case cameraRetake, cameraUsePhoto, cameraCancel, cameraSwitch, cameraLight, cameraFocus
    case cameraFlash, cameraFlashAuto, cameraFlashOn, cameraFlashOff, cameraZoom, cameraLensZoom, cameraCropZoom
    case cameraZoomUnavailable, cameraZoomUnavailablePhoto, cameraSwitchFailedBack, cameraSwitchFailedFront
    case cameraZoomStalled, cameraZoomStalledPhoto
    case videoLive, videoOn, videoPaused, videoSmaller, videoExpand, videoStop, videoPreview
    case videoMoveTopLeft, videoMoveTopRight, videoMoveBottomLeft, videoMoveBottomRight
    case videoNotAllowedBody, videoUnavailableBody
    case photoSending, photoSent, photoInterrupted, photoQuestion
    case showEarlierCaptions, hideEarlierCaptions
    case typedPlaceholder, typedSend, typedBusy, typedNotReady, typedUnavailable, typedConflict, typedInvalid
    case typedConfirming, typedUnconfirmed, typedMayBeSent, typedUnanswered, typedTooLong, typedReconnecting
    case hideKeyboard
    case workLookup, workStop, workStopping, workStopped, workNotRunning, workNotReady, workUnconfirmed
    case attachTitle, attachSend, attachSending, attachNotAdded, attachChoose
    case attachNotConfirmed, attachNotConfirmedBody
    case attachTooMany, attachTooLarge, attachImageTooLarge, attachUnsupported, attachUnreadable
    case attachNoCamera, attachNoFiles, attachNotStopped, attachTryAgain
}

public enum JarvisVoiceLocalization {
    /// A sentence about one zoom, with its × filled in.
    public static func string(
        _ key: JarvisVoiceLocalizationKey, zoom: Double, language: JarvisAppLanguage? = nil
    ) -> String {
        String(format: string(key, language: language), CameraZoom.label(zoom))
    }

    public static func string(
        _ key: JarvisVoiceLocalizationKey,
        language: JarvisAppLanguage? = nil
    ) -> String {
        let language = language ?? JarvisAppLanguage.default
        guard let url = Bundle.module.url(forResource: language.rawValue, withExtension: "lproj"),
              let bundle = Bundle(url: url) else {
            return "voice.\(key.rawValue)"
        }
        return bundle.localizedString(
            forKey: "voice.\(key.rawValue)", value: nil, table: "JarvisNotes"
        )
    }
}
