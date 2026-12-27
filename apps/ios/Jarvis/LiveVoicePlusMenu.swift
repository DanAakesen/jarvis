import JarvisCore
import LivePeerPrototype
import SwiftUI

/// The "+" menu of a Live call, anchored to the button with Chat's popup rows. Each source is started only when Dan
/// chooses it and stops only itself; the call, its audio and anything it is looking up go on. A call whose host did not
/// take video says so: only a new call can share, and nothing starts one. Switching camera is on the preview; Photo
/// and the speaker belong to the Realtime call's own camera and audio, so they are not here.
struct LiveVoicePlusMenu: View {
    let model: VoiceScreenModel
    let language: JarvisAppLanguage
    let onType: () -> Void
    var onAttach: ((JarvisComposerPlusAction) -> Void)?
    let onClose: () -> Void

    @Environment(\.jarvisWorkspaceRuntime) private var workspaceRuntime
    @State private var showsWindows = false

    var body: some View {
        VStack(spacing: 0) {
            if showsWindows {
                windowRows
            } else {
                sourceRows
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
        if model.offersTyping {
            row("Type in call", systemImage: "keyboard", identifier: "voice.plus.type") { choose(onType) }
        }
        if let onAttach {
            row("Attach files in Chat", systemImage: "paperclip", identifier: "voice.plus.files") {
                choose { onAttach(.files) }
            }
            row("Attach photos in Chat", systemImage: "photo", identifier: "voice.plus.photos") {
                choose { onAttach(.photos) }
            }
        }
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
