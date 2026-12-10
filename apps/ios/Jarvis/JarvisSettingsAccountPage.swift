import JarvisCore
import SwiftUI

// MARK: - Account

enum JarvisSignOutKind: Equatable {
    case thisPhone, everywhere
}

/// Account: who is signed in, the connections with Renew, and Sign out with its confirmation in place.
/// Sign-out itself is the Settings area's existing code; this page only asks for it.
struct JarvisSettingsAccountPage: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let model: JarvisSettingsSaveModel
    let language: JarvisAppLanguage
    let signingOut: Bool
    let signOutError: String?
    let onSignOut: (Bool) -> Void

    @State private var ownerName: String?
    @State private var confirming: JarvisSignOutKind?
    @State private var renewing: String?
    @State private var renewalFailed = false

    init(model: JarvisSettingsSaveModel, language: JarvisAppLanguage, signingOut: Bool, signOutError: String?,
         startsConfirming: Bool = false, onSignOut: @escaping (Bool) -> Void) {
        self.model = model
        self.language = language
        self.signingOut = signingOut
        self.signOutError = signOutError
        self.onSignOut = onSignOut
        _confirming = State(initialValue: startsConfirming ? .everywhere : nil)
    }

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private var credentials: [JarvisCredential] { model.response?.credentials ?? [] }

    var body: some View {
        let palette = design.palette
        JarvisSettingsPage(title: JarvisSettingsCopy.groupAccount, model: nil) {
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.groupAccount) {
                JarvisSettingsRow(title: JarvisSettingsCopy.signedInAs, note: ownerName, showsDivider: false) {
                    Button(JarvisSettingsCopy.change) {}
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .disabled(true)
                        .accessibilityHint(JarvisSettingsCopy.changeUnavailable)
                }
            }
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.connections) {
                if credentials.isEmpty {
                    Text(copy(.noCredentials))
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .jarvisPadding(.large)
                }
                ForEach(Array(credentials.enumerated()), id: \.element.id) { index, credential in
                    connectionRow(credential, showsDivider: index > 0)
                }
                if renewalFailed {
                    Text(copy(.renewalFailed))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.critical)
                        .jarvisPadding(.large)
                }
            }
            JarvisSettingsGroupPanel(title: JarvisSettingsCopy.signOutGroup) {
                signOutRow(.thisPhone, title: JarvisSettingsCopy.signOutPhone, identifier: "settings.signOut", showsDivider: false)
                signOutRow(.everywhere, title: JarvisSettingsCopy.signOutEverywhere, identifier: "settings.signOutAll")
                if let signOutError {
                    Text(signOutError)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.critical)
                        .jarvisPadding(.large)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            }
            Text(JarvisSettingsCopy.signOutFootnote)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .jarvisPadding(.horizontal, .xSmall)
        }
        .task { await loadOwner() }
        .jarvisMotion(.fast, value: confirming)
    }

    private func connectionRow(_ credential: JarvisCredential, showsDivider: Bool) -> some View {
        let kind: JarvisStatusKind = switch credential.status {
        case "ok": .positive
        case "renew_soon": .caution
        case "failed": .critical
        default: .neutral
        }
        let status: JarvisSettingsLocalizationKey = switch credential.status {
        case "ok": .statusOK
        case "renew_soon": .statusRenewSoon
        case "failed": .statusFailed
        default: .statusUnknown
        }
        return JarvisSettingsRow(title: credentialTitle(credential.name), showsDivider: showsDivider) {
            HStack(spacing: theme.spacing.small) {
                JarvisStatusMark(kind: kind, title: copy(status))
                if credential.name == "codex-login" {
                    Button(renewing == credential.name ? copy(.saving) : JarvisSettingsCopy.renew) {
                        Task { await renew(credential.name) }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .disabled(!model.canEdit || renewing != nil)
                }
            }
        }
    }

    @ViewBuilder private func signOutRow(
        _ kind: JarvisSignOutKind, title: String, identifier: String, showsDivider: Bool = true
    ) -> some View {
        let palette = design.palette
        if confirming == kind {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                Text(kind == .everywhere ? JarvisSettingsCopy.signOutEverywhereAsk : copy(.signOutConfirm))
                    .font(JarvisFont.font(size: 14, weight: .semibold))
                    .foregroundStyle(palette.ink)
                if kind == .everywhere {
                    Text(JarvisSettingsCopy.signOutEverywhereBody)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkMuted)
                }
                HStack(spacing: theme.spacing.small) {
                    Button(JarvisSettingsCopy.cancel) { confirming = nil }
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .accessibilityIdentifier("\(identifier).cancel")
                    Button(title) {
                        confirming = nil
                        onSignOut(kind == .everywhere)
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.danger, isSmall: true))
                    .disabled(signingOut || model.client == nil)
                    .accessibilityIdentifier("\(identifier).confirm")
                }
            }
            .jarvisPadding(.large)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.critical.opacity(0.07))
        } else {
            Button {
                confirming = kind
            } label: {
                JarvisSettingsRow(title: title, showsDivider: showsDivider) {
                    JarvisIcon(.chevronRight)
                        .font(JarvisFont.font(size: 12, weight: .medium))
                        .foregroundStyle(palette.inkFaint)
                        .accessibilityHidden(true)
                }
                .foregroundStyle(palette.critical)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(signingOut || model.client == nil)
            .accessibilityIdentifier(identifier)
        }
    }

    private func credentialTitle(_ name: String) -> String {
        switch name {
        case "codex-login": copy(.codex)
        case "copilot-token": copy(.copilot)
        case "github-app": copy(.githubApp)
        default: name
        }
    }

    private func loadOwner() async {
        guard ownerName == nil, let client = model.client else { return }
        ownerName = try? await client.loadOwnerProfile().name
    }

    private func renew(_ name: String) async {
        guard let client = model.client, model.canEdit, renewing == nil else { return }
        renewing = name
        renewalFailed = false
        do {
            model.replaceCredential(try await client.renewCredential(named: name))
            await JarvisAppCache.invalidate(.settings)
        } catch {
            renewalFailed = true
            model.noteDenied(error)
        }
        renewing = nil
    }
}

// MARK: - Location

/// The device location switch for Proactive. It needs the Location source to be on, which is a Proactive setting.
struct JarvisSettingsLocationPage: View {
    let proactiveClient: JarvisProactiveClient?
    let language: JarvisAppLanguage

    @State private var sourceEnabled: Bool?
    @State private var failed = false

    var body: some View {
        JarvisSettingsPage(title: "Location", model: nil) {
            JarvisSettingsGroupPanel(title: "Location", note: "Used by Proactive checks. The Location source is a Proactive setting.") {
                if let sourceEnabled {
                    JarvisBackgroundLocationControl(language: language, isLocationSourceEnabled: sourceEnabled)
                        .jarvisPadding(.large)
                } else if failed {
                    JarvisSettingsNavRow(title: JarvisSettingsCopy.loadFailed, value: JarvisSettingsCopy.retry,
                                         showsChevron: false, showsDivider: false) {
                        Task { await load() }
                    }
                } else {
                    JarvisLoadingView(title: JarvisSettingsCopy.loading, size: .inline).jarvisPadding(.large)
                }
            }
        }
        .task { await load() }
    }

    private func load() async {
        failed = false
        guard let proactiveClient else {
            failed = true
            return
        }
        do {
            let settings = try await proactiveClient.settings()
            sourceEnabled = settings.sources.first { $0.id == .location }?.enabled ?? false
        } catch {
            failed = true
        }
    }
}
