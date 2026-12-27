import JarvisCore
import SwiftUI

/// What a choice in the composer plus menu asks for. Chat performs it directly; Home hands it to Chat.
enum JarvisComposerPlusAction: Equatable {
    case shareScreen
    case video
    case files
    case photos
    case camera
}

/// The plus menu's measures, shared with the quick actions on Home (#2523).
enum JarvisPlusMenuMetrics {
    static let width: CGFloat = 228
    static let rowHeight: CGFloat = 44
    static let leadingIcon: CGFloat = 20
    static let trailingIcon: CGFloat = 14
    static let rowGap: CGFloat = 12
    static let rowInset: CGFloat = 10
    static let inset: CGFloat = 6
    static let font: CGFloat = 15
    static let disabledOpacity = 0.4
}

/// The one composer plus menu, shared by Chat and Home so both open exactly the same choices (`ScreenPhoneChatExtras`):
/// attach (files, photo library), camera, share screen and video, in a small popover from the plus button. The plus
/// turns into a cross while it is open. The screens differ only in what they do with the chosen action and which
/// entries are disabled; Chat also adds Activity, which adds nothing to the message and so stays available while
/// `isDisabled` holds the rest. Identifiers are `identifier`, `identifier.attach`, `identifier.camera`,
/// `identifier.screenShare`, `identifier.video` and `identifier.activity`; the attach choices are `identifier.files`
/// and `identifier.photos`.
struct JarvisComposerPlusMenu: View {
    let title: String
    var hint = ""
    let identifier: String
    var isDisabled = false
    let copy: (JarvisChatLocalizationKey) -> String
    var isScreenSharing = false
    var isVideoEnabled = false
    var screenShareDisabled = false
    var videoDisabled = false
    var attachDisabled = false
    var cameraDisabled = false
    let onAction: (JarvisComposerPlusAction) -> Void
    var onOpenActivity: (() -> Void)?

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var isOpen = false
    @State private var showsAttachChoices = false

    var body: some View {
        JarvisComposerIconButton(
            title: title,
            systemImage: isOpen ? "xmark" : "plus",
            identifier: identifier,
            hint: hint,
            isDisabled: isDisabled && onOpenActivity == nil
        ) {
            showsAttachChoices = false
            isOpen.toggle()
        }
        .popover(isPresented: $isOpen, attachmentAnchor: .point(.top), arrowEdge: .bottom) {
            menu
                .presentationCompactAdaptation(.popover)
                .jarvisMenuSurface()
        }
    }

    private var menu: some View {
        VStack(spacing: 0) {
            if showsAttachChoices {
                row(copy(.attach), systemImage: "chevron.left", identifier: identifier + ".attachBack") {
                    showsAttachChoices = false
                }
                row(copy(.chooseFiles), systemImage: "doc", identifier: identifier + ".files",
                    isDisabled: isDisabled || attachDisabled) {
                    choose(.files)
                }
                row(copy(.photoLibrary), systemImage: "photo.on.rectangle", identifier: identifier + ".photos",
                    isDisabled: isDisabled || attachDisabled) {
                    choose(.photos)
                }
            } else {
                row(copy(.attach), systemImage: "paperclip", identifier: identifier + ".attach", showsChevron: true,
                    isDisabled: isDisabled || attachDisabled) {
                    showsAttachChoices = true
                }
                row(copy(.camera), systemImage: "camera", identifier: identifier + ".camera",
                    isDisabled: isDisabled || cameraDisabled) {
                    choose(.camera)
                }
                row(isScreenSharing ? copy(.stopSharingScreen) : copy(.shareScreen),
                    systemImage: isScreenSharing ? "stop.circle" : "rectangle.on.rectangle",
                    identifier: identifier + ".screenShare", isDisabled: isDisabled || screenShareDisabled) {
                    choose(.shareScreen)
                }
                row(isVideoEnabled ? copy(.disableVideo) : copy(.enableVideo),
                    systemImage: isVideoEnabled ? "video.slash" : "video",
                    identifier: identifier + ".video", isDisabled: isDisabled || videoDisabled) {
                    choose(.video)
                }
                if let onOpenActivity {
                    row(copy(.plusActivity), systemImage: "bell", identifier: identifier + ".activity") {
                        isOpen = false
                        onOpenActivity()
                    }
                }
            }
        }
        .padding(JarvisPlusMenuMetrics.inset)
        .frame(width: JarvisPlusMenuMetrics.width)
        .accessibilityElement(children: .contain)
    }

    private func choose(_ action: JarvisComposerPlusAction) {
        isOpen = false
        showsAttachChoices = false
        onAction(action)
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
                          isDisabled: isDisabled, hint: isDisabled && self.isDisabled ? copy(.chatBusyHint) : "",
                          action: action)
    }
}

/// One row of the plus menu, its own view so the menu's type stays small (#2454).
struct JarvisPlusMenuRow: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let systemImage: String
    let identifier: String
    let showsChevron: Bool
    let isDisabled: Bool
    var hint = ""
    let action: () -> Void

    var body: some View {
        let palette = design.palette
        Button(action: action) {
            HStack(spacing: JarvisPlusMenuMetrics.rowGap) {
                JarvisIcon(systemName: systemImage)
                    .font(JarvisFont.font(size: JarvisPlusMenuMetrics.font, weight: .regular))
                    .foregroundStyle(palette.inkMuted)
                    .frame(width: JarvisPlusMenuMetrics.leadingIcon)
                    .accessibilityHidden(true)
                Text(title)
                    .font(JarvisFont.font(size: JarvisPlusMenuMetrics.font))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if showsChevron {
                    JarvisIcon(systemName: "chevron.right")
                        .font(JarvisFont.font(size: JarvisPlusMenuMetrics.trailingIcon, weight: .medium))
                        .foregroundStyle(palette.inkFaint)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, JarvisPlusMenuMetrics.rowInset)
            .frame(maxWidth: .infinity, minHeight: JarvisPlusMenuMetrics.rowHeight, alignment: .leading)
            .contentShape(RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous))
        }
        .buttonStyle(.plain)
        .opacity(isDisabled ? JarvisPlusMenuMetrics.disabledOpacity : 1)
        .disabled(isDisabled)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}
