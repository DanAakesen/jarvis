import JarvisCore
import SwiftUI

/// The one composer of Home and Chat, and of a live call once the relay offers typing: the editor and its controls
/// fold into one row between edits, and two lights run on its edge (`JarvisComposerLights`). While a voice call is
/// minimised its bar takes the composer's place on Home and Chat; the two are never shown together and a minimised
/// call takes no typing. The composer comes back when the call ends.
/// Rows above it (`notices`, the stopped-voice notice, the Live usage check) end where the composer field ends while
/// the folded composer shows its accessory, so whatever floats above that accessory (Home's +) never covers them.
struct JarvisComposerBar<Header: View, Leading: View, Actions: View, CompactAccessory: View, Notices: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    let placeholder: String
    @Binding var draft: ComposerDraft
    let isFocused: Binding<Bool>
    let inputIdentifier: String
    let inputHint: String
    let isInputDisabled: Bool
    let collapsesWhenUnfocused: Bool
    let rimState: JarvisRimState
    let isRimAnimated: Bool
    let waveformLevels: [Float]?
    let voice: VoiceScreenModel?
    let announcesVoiceStatus: Bool
    let onRestoreVoice: () -> Void
    /// Counts the screen's real sends; only these give the lights and the ring their send moment.
    let sends: Int
    /// Chat only: takes the picture Dan pastes into the field. Nil keeps the field text-only, as on Home and in a call.
    let onPasteImage: (([NSItemProvider]) -> Void)?
    let onSubmit: () -> Void
    let header: Header
    let leading: Leading
    let actions: Actions
    let compactAccessory: CompactAccessory
    let notices: Notices
    @State private var lights = JarvisComposerLightsDriver()
    /// The folded composer's accessory column, measured so it follows the text size.
    @State private var accessoryWidth: CGFloat = 0

    init(
        placeholder: String,
        draft: Binding<ComposerDraft>,
        isFocused: Binding<Bool>,
        inputIdentifier: String,
        inputHint: String = "",
        isInputDisabled: Bool = false,
        collapsesWhenUnfocused: Bool = false,
        rimState: JarvisRimState,
        isRimAnimated: Bool,
        waveformLevels: [Float]? = nil,
        voice: VoiceScreenModel? = nil,
        announcesVoiceStatus: Bool = false,
        onRestoreVoice: @escaping () -> Void = {},
        sends: Int = 0,
        onPasteImage: (([NSItemProvider]) -> Void)? = nil,
        onSubmit: @escaping () -> Void,
        @ViewBuilder header: () -> Header,
        @ViewBuilder leading: () -> Leading,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder compactAccessory: () -> CompactAccessory = { EmptyView() },
        @ViewBuilder notices: () -> Notices = { EmptyView() }
    ) {
        self.placeholder = placeholder
        _draft = draft
        self.isFocused = isFocused
        self.inputIdentifier = inputIdentifier
        self.inputHint = inputHint
        self.isInputDisabled = isInputDisabled
        self.collapsesWhenUnfocused = collapsesWhenUnfocused
        self.rimState = rimState
        self.isRimAnimated = isRimAnimated
        self.waveformLevels = waveformLevels
        self.voice = voice
        self.announcesVoiceStatus = announcesVoiceStatus
        self.onRestoreVoice = onRestoreVoice
        self.sends = sends
        self.onPasteImage = onPasteImage
        self.onSubmit = onSubmit
        self.header = header()
        self.leading = leading()
        self.actions = actions()
        self.compactAccessory = compactAccessory()
        self.notices = notices()
    }

    var body: some View {
        let inCall = voice?.isMinimized == true
        let compact = collapsesWhenUnfocused && !isFocused.wrappedValue && waveformLevels == nil
        let spacing = JarvisChatScreenMetrics.chatComposerSpacing
        let clearance = compact && !inCall && accessoryWidth > 0 ? accessoryWidth + spacing : 0
        VStack(spacing: spacing) {
            Group {
                notices
                if let voice, !inCall {
                    VoiceStoppedNotice(model: voice, announces: announcesVoiceStatus, onOpen: onRestoreVoice)
                    LiveUsageNotice(model: voice)
                }
            }
            .padding(.trailing, clearance)
            Group {
                if let voice, inCall {
                    VoiceMiniBar(model: voice, announcesStatus: announcesVoiceStatus, onRestore: onRestoreVoice)
                        .transition(.opacity)
                } else {
                    HStack(spacing: spacing) {
                        composer(compact: compact)
                        if compact {
                            compactAccessory
                                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { accessoryWidth = $0 }
                        }
                    }
                    .jarvisAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: compact)
                    .transition(.opacity)
                }
            }
            .jarvisMotion(.base, value: inCall)
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.bottom, .medium)
        .onChange(of: inCall) { _, calling in
            // A minimised call takes no typing: the keyboard goes with the composer.
            if calling { isFocused.wrappedValue = false }
        }
    }

    private func composer(compact: Bool) -> some View {
        // AnyLayout repositions the same native editor, preserving first responder and selection.
        let layout = compact ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        let focused = isFocused.wrappedValue, driver = lights, focus = isFocused
        let lightsStill = reduceMotion || !isRimAnimated || theme.motion.scale <= 0
        return VStack(spacing: 0) {
            header
            layout {
                HStack(spacing: 0) {
                    if compact { leading }
                    JarvisComposerTextInput(
                        draft: $draft,
                        isFocused: isFocused,
                        placeholder: placeholder,
                        identifier: inputIdentifier,
                        hint: inputHint,
                        isDisabled: isInputDisabled,
                        isCompact: compact,
                        onSubmit: onSubmit,
                        onPasteImage: onPasteImage,
                        onCaret: { x, line, typed in
                            driver.caret(windowX: x, line: line, typed: typed, isFocused: focus.wrappedValue)
                        }
                    )
                    .padding(.horizontal, compact ? JarvisChatScreenMetrics.chatComposerSpacing / 2 : JarvisChatScreenMetrics.chatComposerTextInset)
                    .padding(.top, compact ? 0 : JarvisChatScreenMetrics.chatComposerTextInset)
                    .padding(.bottom, compact ? 0 : JarvisChatScreenMetrics.chatComposerSpacing / 2)
                    .frame(maxWidth: .infinity)
                }
                HStack(spacing: 0) {
                    if !compact {
                        leading
                        if let waveformLevels {
                            JarvisWaveform(levels: waveformLevels)
                                .padding(.horizontal, JarvisChatScreenMetrics.chatComposerSpacing)
                                .accessibilityIdentifier("\(inputIdentifier).waveform")
                        } else {
                            Spacer(minLength: 0)
                        }
                    }
                    actions
                }
            }
        }
        .padding(.top, compact ? JarvisChatScreenMetrics.chatComposerSpacing / 2 : 0)
        .padding(.horizontal, JarvisChatScreenMetrics.chatComposerSpacing / 2)
        .padding(.bottom, JarvisChatScreenMetrics.chatComposerSpacing / 2)
        .background {
            Color.clear
                .jarvisComposerGlassSurface(isFocused: focused && lightsStill)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .overlay {
            JarvisComposerLights(mode: rimState.lightsMode(isFocused: focused), isAnimated: isRimAnimated, driver: driver)
        }
        .environment(\.jarvisComposerFocused, focused)
        .environment(\.jarvisComposerSends, driver.sends)
        .environment(\.jarvisComposerAnimated, isRimAnimated)
        .onChange(of: sends) { old, new in
            // Only a real send: a hand-off that consumes the draft (Home's plus menu) is not one.
            if new > old { driver.sent() }
        }
        .jarvisCarryOver(.composer)
    }
}
