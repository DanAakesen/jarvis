import JarvisCore
import LivePeerPrototype
import SwiftUI

/// The "+" menu of a Live call, anchored to the button with Chat's popup rows. Each source is started only when Dan
/// chooses it and stops only itself; the call, its audio and anything it is looking up go on. A call whose host did not
/// take video says so: only a new call can share, and nothing starts one. Quick Photo (one still) does not need video.
/// Switching camera is on the preview, and the speaker belongs to the Realtime call's own audio.
struct LiveVoicePlusMenu: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let onClose: () -> Void

    @Environment(\.jarvisWorkspaceRuntime) private var workspaceRuntime
    @State private var showsWindows = false

    var body: some View {
        VStack(spacing: 0) {
            if showsWindows {
                windowRows
            } else {
                sourceRows
                photoRows
                if !windows.isEmpty {
                    row(windowsTitle, systemImage: "macwindow", identifier: "voice.plus.windows", showsChevron: true) {
                        showsWindows = true
                    }
                }
            }
        }
        .padding(JarvisPlusMenuMetrics.inset)
        .frame(width: JarvisPlusMenuMetrics.width)
        .accessibilityElement(children: .contain)
    }

    private var windows: [PresentedWorkspaceView] { workspaceRuntime?.voiceVisuals?.windows ?? [] }

    private var windowsTitle: String {
        JarvisWorkspaceLocalization.string(.voiceWindows, language: language)
    }

    @ViewBuilder
    private var sourceRows: some View {
        if model.liveLacksVideo {
            JarvisNote(title: LiveVoiceCopy.noVideo)
                .accessibilityIdentifier("voice.plus.source")
        } else {
            let screenOn = model.liveShareIsBusy(.screen)
            let cameraOn = model.liveShareIsBusy(.camera)
            row(
                cameraOn ? LiveVoiceCopy.stopVideo : LiveVoiceCopy.shareVideo,
                systemImage: cameraOn ? "video.slash" : "video",
                identifier: "voice.plus.video",
                isDisabled: !cameraOn && !model.liveCanStartShare(.camera)
            ) {
                choose { if cameraOn { model.stopLiveShare(.camera) } else { model.startLiveShare(.camera) } }
            }
            row(
                voice(screenOn ? .stopSharing : .shareScreen),
                systemImage: screenOn ? "stop.circle" : "rectangle.on.rectangle",
                identifier: "voice.plus.share",
                isDisabled: !screenOn && !model.liveCanStartShare(.screen)
            ) {
                choose { if screenOn { model.stopLiveShare(.screen) } else { model.startLiveShare(.screen) } }
            }
        }
    }

    @ViewBuilder
    private var photoRows: some View {
        let accepts = model.liveAcceptsAttachments
        row(
            LiveVoiceCopy.quickPhoto, systemImage: "camera", identifier: "voice.plus.photo",
            isDisabled: !accepts || !model.canUseControls
        ) {
            choose { model.askForLivePhoto() }
        }
        // While the call connects, the host has not answered yet.
        if !accepts && model.voiceState != .connecting && model.voiceState != .idle {
            JarvisNote(title: LiveVoiceCopy.noPhoto)
                .accessibilityIdentifier("voice.plus.photoUnavailable")
        }
    }

    @ViewBuilder
    private var windowRows: some View {
        row(windowsTitle, systemImage: "chevron.left", identifier: "voice.plus.windowsBack") {
            showsWindows = false
        }
        ForEach(windows) { window in
            row(
                window.view.workspaceTitle(language: language),
                systemImage: window.id == workspaceRuntime?.voiceVisuals?.selectedID ? "checkmark" : "macwindow",
                identifier: "voice.plus.window"
            ) {
                choose { workspaceRuntime?.reopenVoiceVisual(window) }
            }
        }
    }

    /// Closes the popup first, as Chat's does, so a system sheet is not asked for while it is still up.
    private func choose(_ action: @escaping @MainActor () -> Void) {
        onClose()
        Task { @MainActor in
            await Task.yield()
            action()
        }
    }

    private func row(
        _ title: String,
        systemImage: String,
        identifier: String,
        showsChevron: Bool = false,
        isDisabled: Bool = false,
        action: @escaping () -> Void
    ) -> JarvisPlusMenuRow {
        JarvisPlusMenuRow(title: title, systemImage: systemImage, identifier: identifier, showsChevron: showsChevron,
                          isDisabled: isDisabled, action: action)
    }

    private func voice(_ key: JarvisVoiceLocalizationKey) -> String {
        JarvisVoiceLocalization.string(key, language: language)
    }
}
