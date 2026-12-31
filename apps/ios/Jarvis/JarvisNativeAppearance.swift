import JarvisCore
import SwiftUI
import UIKit
import WidgetKit

/// The server refused an appearance save. It was dropped and the server's values are shown again.
struct JarvisAppearanceRefusal: Error, Equatable {
    /// The refused save selected a theme (`theme-id`), most often one deleted on another device.
    let selectedTheme: Bool
    /// The refused save changed the saved themes.
    let savedThemes: Bool
}

@MainActor @Observable final class JarvisNativeAppearance {
    static let shared = JarvisNativeAppearance()
    private static let migrationKey = "jarvis.appearance.migratedDevicePreferences.v1"
    private static let stateKey = "jarvis.appearance.sync.v1"
    /// Survives `resetSession`: the colour or dots only, so the gate keeps the chosen look.
    private static let keptBackdropKey = "jarvis.appearance.keptBackdrop"
    private var state: JarvisAppearanceState
    private var validator: String?
    @ObservationIgnored private var syncing: Task<Void, Error>?
    @ObservationIgnored private var iconReset: Task<Void, Never>?

    private init() {
        state = UserDefaults.standard.data(forKey: Self.stateKey)
            .flatMap { try? JSONDecoder().decode(JarvisAppearanceState.self, from: $0) } ?? .init()
    }

    private func localLegacyFields() -> [String: JarvisSettingsValue] {
        // Registered SwiftUI defaults on a new installation must not preempt another device's actual choices.
        let saved = Bundle.main.bundleIdentifier.flatMap { UserDefaults.standard.persistentDomain(forName: $0) }
        var fields: [String: JarvisSettingsValue] = [:]
        if let value = saved?[JarvisOpening.enabledKey] as? Bool {
            fields["opening-screen"] = .boolean(value)
        }
        if let value = saved?[JarvisNeuralEffects.motionEnabledKey] as? Bool {
            fields["background-motion"] = .boolean(value)
        }
        return fields
    }

    /// The personal backdrop as shared with the Windows app: the dotted page, a colour or a private picture. It is not
    /// part of `themeProfile`, which the widgets and the Watch also read; only the app's own pages draw it. Signed out,
    /// it is what the phone kept.
    var backdrop: JarvisBackdropChoice { gateBackdrop ?? .dots }

    /// Behind the opening and the gate screens: `backdrop`, except that a signed-out phone that had a picture gets the
    /// plain page (nil).
    var gateBackdrop: JarvisBackdropChoice? {
        guard state.server != nil else {
            return .signedOut(kept: UserDefaults.standard.string(forKey: Self.keptBackdropKey))
        }
        return JarvisBackdropChoice(values: state.rendered)
    }

    /// The picture revision the shared Appearance holds, whichever backdrop is chosen.
    var savedBackdropPicture: String? {
        state.rendered["backdrop-image"]?.stringValue.flatMap { JarvisBackdropRules.isRevision($0) ? $0 : nil }
    }

    var themeProfile: JarvisThemeProfile {
        let values = state.rendered
        // The approved design's defaults: Motion 1.1 and Cosy density when the owner has not picked one. Reduced
        // moves nothing, as the iOS Reduce Motion setting does (which always wins); Calm is slower and holds the
        // ambient drift still.
        let motionScale: Double = switch values["motion"] {
        case .string("reduced"): 0
        case .string("calm"): JarvisDesignTokens.Motion.calmScale
        case .integer(let value): Double(value)
        case .number(let value): value
        default: JarvisDesignTokens.Motion.defaultScale
        }
        let radius: Double? = switch values["radius"] {
        case .integer(let value): Double(value)
        case .number(let value): value
        default: nil
        }
        return JarvisThemeProfile(
            density: values["density"]?.stringValue.flatMap { JarvisThemeDensity(rawValue: $0 == "comfortable" ? "cosy" : $0) } ?? .cosy,
            radius: radius,
            motionScale: motionScale
        )
    }

    func editorResponse(_ base: JarvisSettingsResponse?) -> JarvisSettingsResponse? {
        var areas: [String: JarvisSettingsValue] = [:]
        if case .object(let values)? = base?.settings { areas = values }
        var fallback: [String: JarvisSettingsValue] = [:]
        if case .object(let values)? = areas["appearance"] { fallback = values }
        guard !fallback.isEmpty || state.server != nil else { return base }
        var values = state.values(fallback: fallback)
        for (key, value) in localLegacyFields() where values[key] == nil { values[key] = value }
        areas["appearance"] = .object(values)
        var options: [String: JarvisSettingsValue] = [:]
        if case .object(let stored)? = base?.options { options = stored }
        let metadata = state.configuration?.options
        options["themes"] = metadata?["fields"]?["theme"]?["enum"] ?? options["themes"]
            ?? .array(["light", "dark", "system"].map { .string($0) })
        options["orbPresets"] = metadata?["orbPresets"]
        options["appearanceDefaults"] = .object(state.inheritedDefaults)
        options["appearanceRegistry"] = metadata?["registry"]
        return JarvisSettingsResponse(settings: .object(areas), options: .object(options), credentials: base?.credentials ?? [])
    }

    func edit(_ fields: [String: JarvisSettingsValue], themes operations: [JarvisThemeOperation] = [],
              base: JarvisSettingsResponse?) throws {
        guard !fields.isEmpty || !operations.isEmpty else { return }
        if !fields.isEmpty {
            try JarvisSettingsLogic.validateSettingsPatch(
                .init(areas: ["appearance": fields]), appearanceRegistry: state.configuration?.options["registry"]
            )
        }
        if state.server == nil, case .object(let values)? = base?.settings["appearance"] {
            state.receive(values)
        }
        state.edit(fields)
        state.editThemes(operations)
        persist()
        apply()
    }

    /// One in-flight synchronization orders foreground reads and saves, including edits arriving mid-request.
    func sync(_ client: JarvisSettingsClient) async throws {
        if let syncing {
            try await syncing.value
            return
        }
        let task = Task { @MainActor in
            defer { if !Task.isCancelled { syncing = nil } }
            let snapshot = try await client.fetchAppearance(validator: validator)
            try Task.checkCancellation()
            var received = false
            if case .modified(let appearance, let tag) = snapshot {
                received = true
                state.receive(appearance)
                validator = tag
            }
            if let server = state.server, !UserDefaults.standard.bool(forKey: Self.migrationKey) {
                let missing = localLegacyFields().filter { server[$0.key] == nil && state.pending[$0.key] == nil }
                if !missing.isEmpty {
                    let seeded = try await client.initializeAppearance(missing)
                    try Task.checkCancellation()
                    try accept(seeded)
                    received = true
                }
                UserDefaults.standard.set(true, forKey: Self.migrationKey)
            }
            if received {
                persist()
                apply()
            }
            while state.hasUnsavedEdits {
                let operations = state.themeOperations.count
                if operations > 0 {
                    // `themes` replaces the whole list: apply the edits to the latest list, so a theme saved on the
                    // desktop meanwhile is kept.
                    try await refresh(client)
                    try Task.checkCancellation()
                }
                let submitted = state.submission
                do {
                    let saved = try await client.saveSettings(
                        .init(areas: ["appearance": submitted]), appearanceRegistry: state.configuration?.options["registry"]
                    )
                    try Task.checkCancellation()
                    try accept(saved, acknowledging: submitted, themeOperations: operations)
                } catch let failure as JarvisSettingsClientError where failure.isRefusal {
                    // Sending it again cannot succeed: drop it, show the server's values again and say why.
                    state.discard(submitted, themeOperations: operations)
                    try? await refresh(client)
                    persist()
                    apply()
                    throw JarvisAppearanceRefusal(selectedTheme: submitted["theme-id"] != nil,
                                                  savedThemes: submitted["themes"] != nil)
                }
                persist()
                apply()
                await JarvisAppCache.invalidate(.settings)
            }
        }
        syncing = task
        try await task.value
    }

    /// Gives this phone the picture of the saved backdrop when it does not have it yet, and drops one that was
    /// removed or replaced. Apart from `sync`, so a slow download never holds back a save.
    func syncBackdropPicture(_ client: JarvisSettingsClient) async {
        await JarvisBackdropPictures.shared.refresh(client: client, choice: backdrop, saved: savedBackdropPicture)
    }

    func resetSession() {
        syncing?.cancel()
        syncing = nil
        validator = nil
        // Only when there is something to keep: a second reset must not replace it with the default.
        if state.server != nil { UserDefaults.standard.set(backdrop.keptForGate, forKey: Self.keptBackdropKey) }
        state = JarvisAppearanceState()
        if JarvisPalette.shared.setFactoryColors(.standard) { WidgetCenter.shared.reloadAllTimelines() }
        JarvisSharedThemeProfile.clear()
        JarvisBackdropPictures.shared.clear()
        UserDefaults.standard.removeObject(forKey: Self.stateKey)
    }

    private func accept(_ response: JarvisSettingsResponse,
                        acknowledging submitted: [String: JarvisSettingsValue] = [:], themeOperations: Int = 0) throws {
        guard case .object(let fields)? = response.settings["appearance"] else {
            throw JarvisSettingsClientError.invalidResponse
        }
        state.receive(fields, acknowledging: submitted, themeOperations: themeOperations)
        validator = nil
    }

    /// Reads the server's appearance now, without the cached validator.
    private func refresh(_ client: JarvisSettingsClient) async throws {
        if case .modified(let appearance, let tag) = try await client.fetchAppearance(validator: nil) {
            state.receive(appearance)
            validator = tag
        }
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(state) { UserDefaults.standard.set(data, forKey: Self.stateKey) }
    }

    private func apply() {
        let values = state.rendered
        let defaults = UserDefaults.standard
        if let theme = values["theme"]?.stringValue { defaults.set(theme, forKey: "jarvis.appTheme") }
        if let enabled = values["opening-screen"]?.booleanValue { defaults.set(enabled, forKey: JarvisOpening.enabledKey) }
        if let enabled = values["background-motion"]?.booleanValue { defaults.set(enabled, forKey: JarvisNeuralEffects.motionEnabledKey) }
        if state.server != nil {
            let profile = themeProfile
            let profileChanged = JarvisSharedThemeProfile.load() != profile
            if profileChanged { JarvisSharedThemeProfile.save(profile) }
            JarvisSettingsResponse(settings: .object(["appearance": .object(values)]), options: .object([:]),
                                   credentials: []).applyNativePalette(profileChanged: profileChanged)
            if JarvisPalette.shared.setFactoryColors(JarvisFactoryColors(values: values)) {
                WidgetCenter.shared.reloadAllTimelines()
            }
        }
    }

    /// The app has one icon (owner decision, 12 December 2026). A phone that still shows an alternate icon chosen
    /// by an older build goes back to the main one, once; the stored `app-icon` setting is ignored. iOS shows its own
    /// short notice when an icon changes; the app cannot hide it.
    func restorePrimaryIconIfNeeded() {
        let app = UIApplication.shared
        guard iconReset == nil, app.supportsAlternateIcons, app.alternateIconName != nil else { return }
        iconReset = Task { @MainActor in
            defer { iconReset = nil }
            guard app.applicationState == .active, app.alternateIconName != nil else { return }
            try? await app.setAlternateIconName(nil)
        }
    }
}
