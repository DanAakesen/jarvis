import JarvisCore
import SwiftUI

/// The captions under the state line (`.jv-cc`): the current line large and in ink, the earlier ones small and
/// faint. A few lines follow the state line (and a window above it) directly instead of sinking to the bottom of a
/// tall area; once they fill it, the newest stays in view at the bottom and the top fades out over 34 pt. Speaker
/// names stay in the accessibility label only.
struct VoiceCaptionsView: View {
    let model: VoiceScreenModel
    /// When a Voice window is visible, earlier captions recede to at most one short previous line by default while
    /// keeping earlier history expandable on tap. With no window open, full scrollable captions stay visible.
    var isCompactForWindow = false

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var follow = ChatFollowState()
    /// The lines are taller than their area, so it scrolls and fades at the top.
    @State private var overflows = false
    @State private var showsEarlierHistory = false

    private static let latestID = "caption.latest"

    private var entries: [VoiceCaptionEntry] {
        model.captionEntries.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    private var usesRecededLayout: Bool {
        isCompactForWindow && !showsEarlierHistory
    }

    var body: some View {
        Group {
            if usesRecededLayout {
                compactBody.jarvisTypeBoundary()
            } else {
                fullHistoryBody.jarvisTypeBoundary()
            }
        }
        .frame(maxWidth: .infinity)
        .frame(
            minHeight: isCompactForWindow ? VoiceDesign.captionsCompactMinHeight : VoiceDesign.captionsHeight,
            maxHeight: .infinity
        )
        .jarvisMotion(.fast, value: showsEarlierHistory)
        .onAppear { follow = ChatFollowState() }
        .onChange(of: isCompactForWindow) { _, compact in
            if !compact { showsEarlierHistory = false }
        }
    }

    private var compactBody: some View {
        let display = VoiceCaptionDisplay.compact(from: entries)
        return ScrollView {
            VStack(spacing: VoiceDesign.captionLineSpacing) {
                if !model.sentMedia.isEmpty {
                    sentMediaStrip
                }
                if let previous = display.previous {
                    if display.hasEarlierHistory {
                        Button {
                            showsEarlierHistory = true
                        } label: {
                            HStack(spacing: VoiceDesign.captionHistoryGap) {
                                Text(previous.text)
                                    .font(JarvisFont.font(size: VoiceDesign.captionOlderSize, weight: .regular))
                                    .foregroundStyle(design.palette.inkFaint.opacity(VoiceDesign.captionPreviousOpacity))
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                JarvisIcon(.chevronUp)
                                    .font(JarvisFont.font(size: VoiceDesign.captionHistoryIconSize, weight: .semibold))
                                    .foregroundStyle(design.palette.inkFaint)
                            }
                            .frame(maxWidth: .infinity)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(JarvisVoiceLocalization.string(.showEarlierCaptions))
                        .accessibilityValue(previous.text)
                        .accessibilityIdentifier("voice.captions.history")
                    } else {
                        Text(previous.text)
                            .font(JarvisFont.font(size: VoiceDesign.captionOlderSize, weight: .regular))
                            .foregroundStyle(design.palette.inkFaint.opacity(VoiceDesign.captionPreviousOpacity))
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity)
                            .accessibilityIdentifier("voice.captions.previous")
                    }
                }
                if let current = display.current {
                    Text(current.text)
                        .font(JarvisFont.font(size: VoiceDesign.captionCurrentSize, weight: .medium))
                        .foregroundStyle(design.palette.ink)
                        .multilineTextAlignment(.center)
                        .lineSpacing(VoiceDesign.captionTextLineSpacing)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .accessibilityLabel(spokenEntry(current))
                        .accessibilityIdentifier("voice.captions.current")
                }
            }
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private var fullHistoryBody: some View {
        let lastID = entries.last?.id
        let canCollapse = isCompactForWindow && VoiceCaptionDisplay.compact(from: entries).hasEarlierHistory
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: VoiceDesign.captionLineSpacing) {
                    if canCollapse {
                        Button {
                            showsEarlierHistory = false
                        } label: {
                            HStack(spacing: VoiceDesign.captionHistoryGap) {
                                JarvisIcon(.chevronDown)
                                    .font(JarvisFont.font(size: VoiceDesign.captionHistoryIconSize, weight: .semibold))
                                Text(JarvisVoiceLocalization.string(.hideEarlierCaptions))
                                    .font(JarvisFont.font(size: VoiceDesign.captionOlderSize, weight: .medium))
                            }
                            .foregroundStyle(design.palette.inkMuted)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("voice.captions.history")
                    }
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
            // No bottom anchor for alignment: lines shorter than the area sit at its top, under the state line.
            .defaultScrollAnchor(.bottom, for: .initialOffset)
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
            .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height > $0.containerSize.height + 1 } action: {
                _, value in overflows = value
            }
            .onChange(of: model.captionEntries) { _, _ in
                if follow.shouldFollow { proxy.scrollTo(Self.latestID, anchor: .bottom) }
            }
        }
        .mask {
            VStack(spacing: 0) {
                LinearGradient(colors: [overflows ? .clear : .black, .black], startPoint: .top, endPoint: .bottom)
                    .frame(height: VoiceDesign.captionFade)
                Color.black
            }
        }
        .accessibilityElement(children: canCollapse ? .contain : .combine)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private func spokenEntry(_ entry: VoiceCaptionEntry) -> String {
        let language = JarvisAppLanguage.default
        let speaker = JarvisNotesLocalization.string(
            entry.speaker == .dan ? .voiceCaptionYou : .voiceCaptionJarvis, language: language
        )
        return "\(speaker). \(entry.text)"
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
