import JarvisCore
import SwiftUI
import UIKit

/// Keeps which caption words have dropped in while the preview goes between small and full screen. It is a reference,
/// so marking words shown never redraws the screen; `VoiceScreenView` holds it for as long as it is open.
final class VoiceCaptionCascadeStore {
    var cascade = VoiceCaptionCascade()
}

/// The captions while the camera is shown: centred lines with a shadow and no box, the current caption only. A new
/// line drops in after the one above it; words already shown never play again. Earlier captions are a tap away.
struct VoiceCameraCaptions: View {
    let model: VoiceScreenModel
    let cascade: VoiceCaptionCascadeStore
    /// The captions lie on the full screen video rather than on the page.
    var isOnPicture = false

    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .body) private var fontSize = JarvisFont.readable(VoiceDesign.cameraCaptionSize)
    @State private var width: CGFloat = 0
    @State private var showsHistory = false

    private var entries: [VoiceCaptionEntry] {
        model.captionEntries.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// White on the video and on a dark page; a light page needs ink to stay readable.
    private var isLight: Bool { !isOnPicture && colorScheme == .light }
    private var color: Color { isLight ? design.palette.ink : .white }

    var body: some View {
        VStack(spacing: VoiceDesign.captionLineSpacing) {
            if !model.sentMedia.isEmpty {
                VoiceSentMediaStrip(media: model.sentMedia)
            }
            if showsHistory {
                VoiceCameraCaptionScroll(followKey: nil) { history }
            } else if let current = entries.last, width > 0 {
                VoiceCameraCaptionScroll(followKey: current.id) {
                    VoiceCameraCaptionLines(
                        entry: current,
                        lines: lines(of: "\(VoiceCaptionSpeech.speaker(current))  \(current.text)"),
                        cascade: cascade,
                        color: color,
                        hasShadow: !isLight
                    )
                    .id(current.id)
                }
            }
            if entries.count > 1 {
                historyButton
            }
        }
        .padding(.bottom, VoiceDesign.columnGap)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(VoiceCaptionSpeech.transcript(entries))
        .accessibilityAddTraits(.updatesFrequently)
        .accessibilityIdentifier("voice.captions.camera")
    }

    private var history: some View {
        VStack(spacing: VoiceDesign.captionLineSpacing) {
            ForEach(entries) { entry in
                Text("\(VoiceCaptionSpeech.speaker(entry))  \(entry.text)")
                    .font(JarvisFont.font(size: VoiceDesign.captionCurrentSize, weight: .medium))
                    .foregroundStyle(color)
                    .opacity(entry.id == entries.last?.id ? 1 : VoiceDesign.cameraCaptionPreviousOpacity)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity)
                    .jarvisOnVideoShadow(!isLight)
                    .accessibilityLabel(VoiceCaptionSpeech.entry(entry))
            }
        }
    }

    private var historyButton: some View {
        Button {
            showsHistory.toggle()
        } label: {
            JarvisIcon(showsHistory ? .chevronDown : .chevronUp)
                .font(JarvisFont.font(size: VoiceDesign.captionOlderSize, weight: .semibold))
                .foregroundStyle(color)
                .jarvisOnVideoShadow(!isLight)
                .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget,
                       height: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(JarvisVoiceLocalization.string(showsHistory ? .hideEarlierCaptions : .showEarlierCaptions))
        .accessibilityIdentifier("voice.captions.history")
    }

    private func lines(of text: String) -> [VoiceCaptionLines.Line] {
        let font = UIFont(name: JarvisFont.name(.medium), size: fontSize)
            ?? .systemFont(ofSize: fontSize, weight: .medium)
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .kern: VoiceDesign.cameraCaptionTracking]
        return VoiceCaptionLines.wrap(text, maximumWidth: Double(width - VoiceDesign.cameraCaptionWidthSafety)) {
            Double(($0 as NSString).size(withAttributes: attributes).width)
        }
    }
}

/// One caption as its lines. A line not shown before falls and settles after the line above it; Reduce Motion draws
/// every line at once.
private struct VoiceCameraCaptionLines: View {
    let entry: VoiceCaptionEntry
    let lines: [VoiceCaptionLines.Line]
    let cascade: VoiceCaptionCascadeStore
    let color: Color
    let hasShadow: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The drawn lines and how long each waited before it fell.
    @State private var delays: [Int: Double]

    init(
        entry: VoiceCaptionEntry, lines: [VoiceCaptionLines.Line], cascade: VoiceCaptionCascadeStore,
        color: Color, hasShadow: Bool
    ) {
        self.entry = entry
        self.lines = lines
        self.cascade = cascade
        self.color = color
        self.hasShadow = hasShadow
        let shown = lines.indices.filter { cascade.cascade.isShown(entry, line: lines[$0]) }
        _delays = State(initialValue: Dictionary(uniqueKeysWithValues: shown.map { ($0, 0) }))
    }

    var body: some View {
        VStack(spacing: VoiceDesign.cameraCaptionLineSpacing) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                let isDrawn = reduceMotion || delays[index] != nil
                Text(line.text)
                    .font(JarvisFont.font(size: VoiceDesign.cameraCaptionSize, weight: .medium))
                    .tracking(VoiceDesign.cameraCaptionTracking)
                    .foregroundStyle(color)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .jarvisOnVideoShadow(hasShadow)
                    .opacity(isDrawn ? 1 : 0)
                    .scaleEffect(isDrawn ? 1 : VoiceDesign.cameraCaptionStartScale)
                    .offset(y: isDrawn ? 0 : -VoiceDesign.cameraCaptionDrop)
                    .jarvisAnimation(VoiceDesign.cameraCaptionAnimation.delay(delays[index] ?? 0), value: isDrawn)
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(VoiceCaptionSpeech.entry(entry))
        .accessibilityIdentifier("voice.captions.current")
        .onAppear(perform: drop)
        .onChange(of: lines) { _, _ in drop() }
    }

    private func drop() {
        let now = ProcessInfo.processInfo.systemUptime
        var updated = delays
        for (index, line) in lines.enumerated() {
            let delay = cascade.cascade.show(entry, line: line, now: now)
            if updated[index] == nil { updated[index] = delay ?? 0 }
        }
        if updated != delays { delays = updated }
    }
}

/// Keeps the newest words in view when the captions outgrow their room, unless Dan scrolled back. Lines that fit take
/// no touches, so a swipe down on them still reaches the picture.
private struct VoiceCameraCaptionScroll<Content: View>: View {
    /// A new caption follows the newest words again.
    let followKey: String?
    @ViewBuilder let content: Content

    @State private var follow = ChatFollowState()
    @State private var contentHeight: CGFloat = 0
    @State private var overflows = false

    var body: some View {
        ScrollView {
            content
                .frame(maxWidth: .infinity)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }
        .frame(maxHeight: contentHeight > 0 ? contentHeight : nil)
        .scrollBounceBehavior(.basedOnSize)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(follow.shouldFollow ? .bottom : nil, for: .sizeChanges)
        .onScrollPhaseChange { _, new in
            _ = follow.scrollPhaseChanged(.init(new))
        }
        .onScrollGeometryChange(for: ChatFollowState.Viewport.self) { .init($0) } action: { old, new in
            var updated = follow
            _ = updated.viewportChanged(from: old, to: new)
            if updated != follow { follow = updated }
        }
        .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height > $0.containerSize.height + 1 } action: {
            _, value in overflows = value
        }
        .onChange(of: followKey) { _, _ in follow = ChatFollowState() }
        .mask { VoiceCaptionTopFade(fades: overflows) }
        .allowsHitTesting(overflows)
    }
}
