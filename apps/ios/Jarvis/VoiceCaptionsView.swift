import JarvisCore
import SwiftUI

/// The captions under the state line (`.jv-cc`): the current line large and in ink, the earlier ones small and
/// faint. A few lines follow the state line (and a window above it) directly instead of sinking to the bottom of a
/// tall area; once they fill it, the newest stays in view at the bottom and the top fades out over 34 pt. Speaker
/// names identify each line. Over full-screen video, `VoiceCameraCaptions` draws them instead.
struct VoiceCaptionsView: View {
    let model: VoiceScreenModel
    /// When a Voice window is visible, earlier captions recede to at most one short previous line by default while
    /// keeping earlier history expandable on tap. With no window open, full scrollable captions stay visible.
    var isCompactForWindow = false
    /// Dynamic Type–scaled minimum height reserved for compact captions beneath a Voice window.
    var compactMinHeight: CGFloat = VoiceDesign.captionsCompactMinHeight

    var isCameraPreview = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var follow = ChatFollowState()
    @State private var compactFollow = VoiceCaptionCompactFollow()
    @State private var compactPosition = ScrollPosition()
    @State private var historyPosition = ScrollPosition()
    @State private var latestCompactViewport: ChatFollowState.Viewport?
    @State private var latestHistoryViewport: ChatFollowState.Viewport?
    @State private var compactAlignmentTask: Task<Void, Never>?
    @State private var historyAlignmentTask: Task<Void, Never>?
    @State private var compactAreaHeight: CGFloat = 0
    @State private var compactHeaderHeight: CGFloat = 0
    @State private var compactContentHeight: CGFloat = 0
    /// The lines are taller than their area, so it scrolls and fades at the top.
    @State private var overflows = false
    @State private var compactOverflows = false
    @State private var showsEarlierHistory = false

    private static let latestID = "caption.latest"
    private static let compactLatestID = "caption.compact.latest"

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
        // Keep the bottom separation from the floating Voice control row inside the reserved caption height budget
        // so large-text compact mode stays within `compactMinHeight`.
        .padding(.bottom, VoiceDesign.columnGap)
        .frame(maxWidth: .infinity)
        .frame(
            minHeight: isCameraPreview ? SynapseDesign.cameraCaptionHeight : isCompactForWindow
                ? max(VoiceDesign.captionsCompactMinHeight, compactMinHeight)
                : VoiceDesign.captionsHeight,
            maxHeight: .infinity
        )
        .jarvisMotion(.fast, value: showsEarlierHistory)
        .onAppear {
            follow = ChatFollowState()
            compactFollow = VoiceCaptionCompactFollow()
        }
        .onDisappear {
            compactAlignmentTask?.cancel()
            compactAlignmentTask = nil
            historyAlignmentTask?.cancel()
            historyAlignmentTask = nil
        }
        .onChange(of: usesRecededLayout) { _, receded in
            if receded {
                historyAlignmentTask?.cancel()
                historyAlignmentTask = nil
            } else {
                compactAlignmentTask?.cancel()
                compactAlignmentTask = nil
            }
        }
        .onChange(of: isCompactForWindow) { _, compact in
            if !compact { showsEarlierHistory = false }
            else { compactFollow.resumedCompactMode() }
        }
        .onChange(of: showsEarlierHistory) { wasExpanded, isExpanded in
            if wasExpanded && !isExpanded {
                compactFollow.resumedCompactMode()
            } else if !wasExpanded && isExpanded {
                follow = ChatFollowState()
            }
        }
    }

    private func speakerLabel(_ entry: VoiceCaptionEntry) -> some View {
        Text(VoiceCaptionSpeech.speaker(entry))
            .font(JarvisFont.font(.caption))
            .foregroundStyle(design.palette.inkMuted)
            .accessibilityHidden(true)
    }

    private var compactBody: some View {
        let display = VoiceCaptionDisplay.compact(from: entries)
        let topPadding = CGFloat(VoiceCaptionLayout.shortCaptionTopPadding(
            availableHeight: Double(compactAreaHeight),
            headerHeight: display.previous != nil ? Double(compactHeaderHeight) : 0,
            contentHeight: Double(compactContentHeight),
            lineSpacing: Double(VoiceDesign.captionLineSpacing)
        ))
        return VStack(spacing: VoiceDesign.captionLineSpacing) {
            if let previous = display.previous {
                Group {
                    if display.hasEarlierHistory {
                        Button {
                            showsEarlierHistory = true
                        } label: {
                            HStack(spacing: VoiceDesign.captionHistoryGap) {
                                Text("\(VoiceCaptionSpeech.speaker(previous))  \(previous.text)")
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
                        Text("\(VoiceCaptionSpeech.speaker(previous))  \(previous.text)")
                            .font(JarvisFont.font(size: VoiceDesign.captionOlderSize, weight: .regular))
                            .foregroundStyle(design.palette.inkFaint.opacity(VoiceDesign.captionPreviousOpacity))
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity)
                            .accessibilityIdentifier("voice.captions.previous")
                    }
                }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { compactHeaderHeight = $0 }
            }
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: VoiceDesign.captionLineSpacing) {
                        if !model.sentMedia.isEmpty {
                            sentMediaStrip
                        }
                        if let current = display.current {
                            speakerLabel(current)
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
                    .id(Self.compactLatestID)
                    .frame(maxWidth: .infinity)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { compactContentHeight = $0 }
                }
                .scrollPosition($compactPosition)
                .clipped()
                .accessibilityIdentifier("voice.captions.compact")
                .scrollBounceBehavior(.basedOnSize)
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(compactFollow.shouldFollow ? .bottom : nil, for: .sizeChanges)
                .onScrollPhaseChange { _, new in
                    let shouldAlign = compactFollow.scrollPhaseChanged(.init(new))
                    if !compactFollow.shouldFollow {
                        compactAlignmentTask?.cancel()
                        compactAlignmentTask = nil
                    } else if shouldAlign {
                        scheduleCompactBottomAlignment(proxy: proxy)
                    }
                }
                .onScrollGeometryChange(for: ChatFollowState.Viewport.self) { .init($0) } action: { old, new in
                    latestCompactViewport = new
                    var updated = compactFollow
                    let needsAlign = updated.viewportChanged(from: old, to: new)
                    if updated != compactFollow { compactFollow = updated }
                    if needsAlign {
                        scheduleCompactBottomAlignment(proxy: proxy)
                    }
                }
                .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height > $0.containerSize.height + 1 } action: {
                    _, value in compactOverflows = value
                }
                .onAppear {
                    if compactFollow.captionChanged(to: display.current) || compactFollow.shouldFollow {
                        scheduleCompactBottomAlignment(proxy: proxy)
                    }
                }
                .onChange(of: display.current) { _, current in
                    if compactFollow.captionChanged(to: current) {
                        scheduleCompactBottomAlignment(proxy: proxy)
                    }
                }
            }
            .mask { VoiceCaptionTopFade(fades: compactOverflows) }
        }
        .padding(.top, topPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { compactAreaHeight = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private var fullHistoryBody: some View {
        let lastID = entries.last?.id
        let canCollapse = isCompactForWindow && VoiceCaptionDisplay.compact(from: entries).hasEarlierHistory
        return VStack(spacing: VoiceDesign.captionLineSpacing) {
            // Keep Hide earlier captions pinned outside the ScrollView so overflowing history never scrolls it off
            // screen behind the Voice window (#2531).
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
                    .frame(maxWidth: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("voice.captions.history")
            }
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: VoiceDesign.captionLineSpacing) {
                        if !model.sentMedia.isEmpty {
                            sentMediaStrip
                        }
                        ForEach(entries) { entry in
                            let isCurrent = entry.id == lastID
                            if isCurrent { speakerLabel(entry) }
                            Text(isCurrent ? entry.text : "\(VoiceCaptionSpeech.speaker(entry))  \(entry.text)")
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
                .scrollPosition($historyPosition)
                .clipped()
                // No bottom anchor for alignment: lines shorter than the area sit at its top, under the state line.
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(follow.shouldFollow ? .bottom : nil, for: .sizeChanges)
                .onScrollPhaseChange { _, new in
                    let shouldAlign = follow.scrollPhaseChanged(.init(new))
                    if !follow.shouldFollow {
                        historyAlignmentTask?.cancel()
                        historyAlignmentTask = nil
                    } else if shouldAlign {
                        scheduleHistoryBottomAlignment(proxy: proxy)
                    }
                }
                .onScrollGeometryChange(for: ChatFollowState.Viewport.self) { .init($0) } action: { old, new in
                    latestHistoryViewport = new
                    var updated = follow
                    let needsAlign = updated.viewportChanged(from: old, to: new)
                    if updated != follow { follow = updated }
                    if needsAlign {
                        scheduleHistoryBottomAlignment(proxy: proxy)
                    }
                }
                .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height > $0.containerSize.height + 1 } action: {
                    _, value in overflows = value
                }
                .onAppear {
                    if follow.shouldFollow {
                        scheduleHistoryBottomAlignment(proxy: proxy)
                    }
                }
                .onChange(of: model.captionEntries) { _, _ in
                    if follow.shouldFollow {
                        scheduleHistoryBottomAlignment(proxy: proxy)
                    }
                }
            }
            .mask { VoiceCaptionTopFade(fades: overflows) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .accessibilityElement(children: canCollapse ? .contain : .combine)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private func scheduleCompactBottomAlignment(proxy: ScrollViewProxy) {
        compactAlignmentTask?.cancel()
        compactAlignmentTask = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled, compactFollow.shouldFollow else { return }
            alignCompactToBottom(proxy: proxy)
            await Task.yield()
            guard !Task.isCancelled, compactFollow.shouldFollow else { return }
            alignCompactToBottom(proxy: proxy)
        }
    }

    private func alignCompactToBottom(proxy: ScrollViewProxy) {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            proxy.scrollTo(Self.compactLatestID, anchor: .bottom)
            if let viewport = latestCompactViewport, viewport.bottom > viewport.top {
                compactPosition.scrollTo(y: CGFloat(viewport.bottom))
            } else {
                compactPosition.scrollTo(edge: .bottom)
            }
        }
    }

    private func scheduleHistoryBottomAlignment(proxy: ScrollViewProxy) {
        historyAlignmentTask?.cancel()
        historyAlignmentTask = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled, follow.shouldFollow else { return }
            alignHistoryToBottom(proxy: proxy)
            await Task.yield()
            guard !Task.isCancelled, follow.shouldFollow else { return }
            alignHistoryToBottom(proxy: proxy)
        }
    }

    private func alignHistoryToBottom(proxy: ScrollViewProxy) {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            proxy.scrollTo(Self.latestID, anchor: .bottom)
            if let viewport = latestHistoryViewport, viewport.bottom > viewport.top {
                historyPosition.scrollTo(y: CGFloat(viewport.bottom))
            } else {
                historyPosition.scrollTo(edge: .bottom)
            }
        }
    }

    private func spokenEntry(_ entry: VoiceCaptionEntry) -> String {
        VoiceCaptionSpeech.entry(entry)
    }

    private var accessibilityLabel: String {
        VoiceCaptionSpeech.transcript(entries)
    }

    private var sentMediaStrip: some View {
        VoiceSentMediaStrip(media: model.sentMedia)
    }
}

/// Fades older words out at the top once the captions scroll.
struct VoiceCaptionTopFade: View {
    let fades: Bool

    var body: some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [fades ? .clear : .black, .black], startPoint: .top, endPoint: .bottom)
                .frame(height: VoiceDesign.captionFade)
            Color.black
        }
    }
}

/// What a caption says to VoiceOver: who spoke and the words.
enum VoiceCaptionSpeech {
    static func speaker(_ entry: VoiceCaptionEntry) -> String {
        JarvisNotesLocalization.string(
            entry.speaker == .dan ? .voiceCaptionYou : .voiceCaptionJarvis, language: .default
        )
    }

    static func entry(_ entry: VoiceCaptionEntry) -> String {
        "\(speaker(entry)). \(entry.text)"
    }

    static func transcript(_ entries: [VoiceCaptionEntry]) -> String {
        ([JarvisNotesLocalization.string(.voiceCaptionsLabel, language: .default)] + entries.map(Self.entry))
            .filter { !$0.isEmpty }
            .joined(separator: ". ")
    }
}

/// The pictures sent in this call, above the captions.
struct VoiceSentMediaStrip: View {
    let media: [VoiceSentMedia]

    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(spacing: VoiceDesign.pagerGap) {
            ForEach(media) { media in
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
                        .accessibilityLabel(label(media.kind))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .center)
    }

    private func label(_ kind: VoiceSentMedia.Kind) -> String {
        switch kind {
        case .photo: JarvisVoiceLocalization.string(.sentPhoto)
        case .video: JarvisVoiceLocalization.string(.sentVideo)
        case .screen: JarvisVoiceLocalization.string(.sentScreen)
        }
    }
}
