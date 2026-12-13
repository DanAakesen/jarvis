import JarvisCore
import SwiftUI

/// The captions under the state line (`.jv-cc`): the current line large and in ink, the earlier ones small and
/// faint, bottom aligned, fading out over 34 pt at the top. Speaker names stay in the accessibility label only.
struct VoiceCaptionsView: View {
    let model: VoiceScreenModel

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var follow = ChatFollowState()

    private static let latestID = "caption.latest"

    private var entries: [VoiceCaptionEntry] {
        model.captionEntries.filter { !$0.text.isEmpty }
    }

    var body: some View {
        let lastID = entries.last?.id
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: VoiceDesign.captionLineSpacing) {
                    if !model.sentMedia.isEmpty {
                        sentMediaStrip
                    }
                    ForEach(entries) { entry in
                        let isCurrent = entry.id == lastID
                        Text(entry.text)
                            .font(JarvisFont.font(
                                size: isCurrent ? VoiceDesign.captionCurrentSize : VoiceDesign.captionOlderSize,
                                weight: isCurrent ? .medium : .regular
                            ))
                            .foregroundStyle(isCurrent ? design.palette.ink : design.palette.inkFaint)
                            .multilineTextAlignment(.center)
                            .lineSpacing(VoiceDesign.captionTextLineSpacing)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(
                                maxWidth: .infinity,
                                minHeight: isCurrent ? VoiceDesign.captionCurrentMinimumHeight : nil,
                                alignment: isCurrent ? .bottom : .center
                            )
                    }
                    Color.clear.frame(height: VoiceDesign.controlRingWidth).id(Self.latestID)
                }
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.bottom, for: .alignment)
            .defaultScrollAnchor(follow.shouldFollow ? .bottom : nil, for: .sizeChanges)
            .onScrollPhaseChange { _, new in
                if follow.scrollPhaseChanged(.init(new)) {
                    proxy.scrollTo(Self.latestID, anchor: .bottom)
                }
            }
            .onScrollGeometryChange(for: ChatFollowState.Viewport.self) { .init($0) } action: { old, new in
                var updated = follow
                _ = updated.viewportChanged(from: old, to: new)
                if updated != follow { follow = updated }
            }
            .onChange(of: model.captionEntries) { _, _ in
                if follow.shouldFollow { proxy.scrollTo(Self.latestID, anchor: .bottom) }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(minHeight: VoiceDesign.captionsHeight, maxHeight: .infinity)
        .mask {
            VStack(spacing: 0) {
                LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                    .frame(height: VoiceDesign.captionFade)
                Color.black
            }
        }
        .onAppear { follow = ChatFollowState() }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private var accessibilityLabel: String {
        let language = JarvisAppLanguage.default
        let spoken = entries.map { entry in
            let speaker = JarvisNotesLocalization.string(
                entry.speaker == .dan ? .voiceCaptionYou : .voiceCaptionJarvis, language: language
            )
            return "\(speaker). \(entry.text)"
        }
        return ([JarvisNotesLocalization.string(.voiceCaptionsLabel, language: language)] + spoken)
            .filter { !$0.isEmpty }
            .joined(separator: ". ")
    }

    private func mediaLabel(_ kind: VoiceSentMedia.Kind) -> String {
        switch kind {
        case .photo: JarvisVoiceLocalization.string(.sentPhoto)
        case .video: JarvisVoiceLocalization.string(.sentVideo)
        case .screen: JarvisVoiceLocalization.string(.sentScreen)
        }
    }

    private var sentMediaStrip: some View {
        HStack(spacing: VoiceDesign.pagerGap) {
            ForEach(model.sentMedia) { media in
                if let image = UIImage(data: media.jpeg) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget,
                               height: JarvisSwiftUITheme.baseline.size.touchTarget)
                        .clipShape(RoundedRectangle(cornerRadius: theme.radius.surface / 2, style: .continuous))
                        .overlay(alignment: .bottomTrailing) {
                            if media.kind != .photo {
                                JarvisIcon(media.kind == .video ? .videoFill : .rectangleOnRectangle)
                                    .font(JarvisFont.font(.micro))
                                    .foregroundStyle(.white)
                                    .jarvisPadding(.xxSmall)
                            }
                        }
                        .accessibilityLabel(mediaLabel(media.kind))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .center)
    }
}
