import JarvisCore
import SwiftUI

enum JarvisSettingsMetrics {
    static let rowMinimumHeight: CGFloat = 52
    static let iconSize: CGFloat = 18
}

/// The four app-icon themes. Blue is written as `blue`; a `violet` stored by older builds opens as Blue.
enum JarvisIconTheme: String, CaseIterable {
    case orange = "Orange", red = "Red", teal = "Teal", blue = "Blue"

    var setting: String { rawValue.lowercased() }

    init?(setting: String?) {
        guard let normalized = JarvisThemeLibrary.normalizedIcon(setting),
              let icon = Self.allCases.first(where: { $0.setting == normalized }) else { return nil }
        self = icon
    }
    var iconName: String? { self == .orange ? nil : "Orb" + rawValue }
    /// The design's theme swatch (`project/tokens.json`).
    var primary: String {
        switch self {
        case .orange: "#" + JarvisPalette.defaultPrimaryHex
        case .red: "#FF0000"
        case .teal: "#14CBA5"
        case .blue: "#4C8DF6"
        }
    }

    init?(theme: JarvisThemeID) {
        switch theme {
        case .orange: self = .orange
        case .red: self = .red
        case .teal: self = .teal
        case .blue: self = .blue
        case .custom: return nil
        }
    }
}

func jarvisSettingsOptionTitle(_ value: String, language: JarvisAppLanguage) -> String {
    let key: JarvisSettingsLocalizationKey? = switch value {
    case "light": .light
    case "dark": .dark
    case "system": .system
    case "concise": .concise
    case "balanced": .balanced
    case "detailed": .detailed
    case "quick": .quick
    case "standard": .standard
    case "deep": .thorough
    case "jev": .decisionJev
    case "microsoft": .decisionMicrosoft
    case "codex": .codex
    case "copilot": .copilot
    case "default": .providerDefault
    case "none": .none
    case "low": .low
    case "medium": .medium
    case "high": .high
    case "private": .privateVisibility
    case "public": .publicVisibility
    case "deliver_pr": .deliverPullRequest
    case "complete_without_deployment": .completeWithoutDeployment
    default: nil
    }
    return key.map { JarvisSettingsLocalization.string($0, language: language) } ?? value
}

extension JarvisSettingsValue {
    var objectValues: [String: JarvisSettingsValue] {
        guard case .object(let values) = self else { return [:] }
        return values
    }
}

/// Copy the approved Settings design adds. It is English only for now; the older rows keep their localised keys.
enum JarvisSettingsCopy {
    static let settings = "Settings"
    static let findSetting = "Find a setting"
    static let refresh = "Refresh"
    static let back = "Back"
    static let undo = "Undo"
    static let reset = "Reset"
    static let retry = "Retry"
    static let synced = "Synced"
    static let savedChange = "Saved"
    static let saving = "Saving"
    static let notSaved = "Not saved yet"
    static let offlineNotSaved = "Offline. The change is kept here and not saved yet."
    static let saveFailedRestored = "Not saved. The earlier value is back."
    static let readOnly = "Read only. Only the owner can change settings."
    static let done = "Done"
    static let keepText = "Keep the text"
    static let saveEmpty = "Save empty"
    static let emptyNow = "Empty it now"
    static let dismissNotice = "Dismiss"
    static func keptNotice(_ field: String) -> String { "\(field) was not emptied. The saved text is still there." }
    static let enterNumber = "Enter a number."
    static let notANumber = "Not a number."

    static func emptyTitle(_ field: String) -> String { "Save \(field) empty?" }
    static func message(_ failure: JarvisSettingsSaveModel.Failure) -> String {
        switch failure {
        case .readOnly: readOnly
        case .restored: saveFailedRestored
        }
    }

    /// One message per kind of invalid text, so a wrong branch name is never reported as too long.
    static func message(_ problem: JarvisSettingsInput.Problem) -> String {
        switch problem {
        case .tooLong(let limit): "Too long. The limit is \(limit.formatted()) characters."
        case .empty: "This cannot be empty."
        case .controlCharacters: "Remove the control characters."
        case .outerSpaces: "Remove the spaces at the start and the end."
        case .owner: "Use a GitHub user or organisation name: letters, numbers and single hyphens, up to 39 characters."
        case .repository: "Use owner/repository, for example jarvis-org/templates."
        case .branch: "Not a valid branch name. Use no spaces and none of ~ ^ : ? * [ \\, and do not end with a slash or a dot."
        case .rejected: "Jarvis cannot accept this value."
        }
    }
    static let loading = "Loading settings"
    static let loadFailed = "Settings did not load."
    static let offline = "Offline. Showing the last settings."
    static let noMatch = "No setting matches."
    static let unavailable = "Not available yet"
    static let footnote = "Local agents and the Windows page (devices, tray, dictation) belong to the PC and are set there."
    static let savedOnPhone = "Saved on this iPhone. Appearance will sync when Jarvis is online."
    static let thisIPhone = "This iPhone"

    static let groupJarvis = "Jarvis"
    static let groupJarvisNote = "Instructions, voice, memory, Proactive"
    static let groupModels = "Models"
    static let groupModelsNote = "Chat model, roles, deployments, limits"
    static let groupFactory = "Factory"
    static let groupFactoryNote = "Owner, branch and agent for new projects"
    static let groupHealth = "Health"
    static let groupHealthNote = "Training, nutrition and body targets"
    static let groupPhone = "This iPhone"
    static let groupPhoneNote = "Appearance, notifications, location"
    static let groupAccount = "Account"

    static let instructionsNote = "Soul, About me, standing instruction, daily brief"
    static let minimiseWindows = "Minimise windows for voice"
    static let minimiseWindowsNote = "On the PC, when voice starts"
    static let memory = "Memory"
    static let memoryNote = "What Jarvis keeps and how it looks things up"
    static let captureAutomatically = "Capture automatically"
    static let captureHealthFinance = "Capture health and finance"
    static let searchResults = "Search results"
    static let searchResultsNote = "1 to 8"
    static let similarity = "Similarity"
    static let graphSimilarity = "Graph similarity"
    static let memoryUnavailable = "Memory settings are not in this account's settings yet."
    static let proactive = "Proactive"
    static let savedMemories = "Saved memories"

    static let chatModel = "Chat model"
    static let reasoning = "Reasoning"
    static let reasoningNote = "Follows the model"
    static let decisionProvider = "Decision provider"
    static let codingAgents = "Coding agents"
    static let codexModel = "Codex model"
    static let codexEffort = "Codex effort"
    static let copilotModel = "Copilot model"
    static let alsoInModels = "Also in Models"
    static let roleModels = "Role models"
    static let modelDeployments = "Model deployments"
    static let limits = "Limits"
    static let projectDefaults = "New projects"

    static let signedInAs = "Signed in as the owner"
    static let change = "Change"
    static let changeUnavailable = "Changing the sign-in is not available in the app."
    static let connections = "Connections"
    static let signOutGroup = "Sign out"
    static let signOutPhone = "Sign out of this iPhone"
    static let signOutEverywhere = "Sign out everywhere"
    static let signOutEverywhereAsk = "Sign out everywhere?"
    static let signOutEverywhereBody = "Every device, the PC included, has to sign in again."
    static let cancel = "Cancel"
    static let signOutFootnote = "Signing out removes nothing that is stored in Jarvis."
    static let renew = "Renew"
    static let toRenew = "to renew"

    static let theme = "Theme"
    static let primary = "Primary"
    static let secondary = "Secondary"
    static let mode = "Mode"
    static let cardGlow = "Card glow"
    static let glow = "Glow"
    static let glowNote = "The corner glow on cards"
    static let density = "Density"
    static let corners = "Corners"
    static func cornersNote(_ points: Int) -> String { "Cards are drawn at \(points) pt" }
    static let gradient = "Gradient"
    static let gradientNote = "How strongly accents glow and fade"
    static let glass = "Glass"
    static let glassNote = "How much the floating bar, dock, menus and sheets let the page through"
    static let frost = "Frost"
    static let frostNote = "How much the page behind them is blurred"
    static let motion = "Motion"
    static let motionNote = "Calm is slower and still; Reduced moves nothing"
    static let background = "Background"
    static let backgroundNote = "Living drifts the dot grid; Studio is an even page"
    static let backgroundLiving = "Living"
    static let backgroundStudio = "Studio"
    static let backgroundMotion = "Background motion"
    static let backgroundMotionNote = "The dot grid drifting behind the panels"
    static let openingScreen = "Opening screen"
    static let openingScreenNote = "Shown when the app starts"
    static let appearance = "Appearance"
    static let glowColour = "Glow colour"
    static let dials = "Surfaces"
    static let resetAppearance = "Reset appearance"
    static let editTheme = "Edit theme"
    static let themeName = "Name"
    static let themeNamePlaceholder = "Theme name"
    static let themeSavesLook = "Saving keeps these colours with the current glow, gradient, frost, glass and corners."
    static let themesFull = "24 saved themes is the limit. Delete one first."
    static let resetToOriginal = "Reset to original"
    static let themeGone = "That theme no longer exists. The saved theme is shown again."
    static let themeNotSaved = "The theme could not be saved. The saved themes are shown again."
    static let changeRefused = "Jarvis refused that change. The saved value is shown again."
    static let save = "Save"
    static let delete = "Delete"
    static let notSyncedKept = "Kept on this iPhone, not synced yet."

    static let instructions = "Instructions"
    static let newProjects = "New projects"
    static let trainingTargets = "Training targets"
    static let trainingTargetsNote = "Gym, runs, steps and sleep"
    static let nutritionTargets = "Nutrition targets"
    static let nutritionTargetsNote = "Calories, deficit and protein"
    static let bodyGoals = "Body goals"
    static let bodyGoalsNote = "Weight and body fat"
    static let chartGoals = "Chart goals"
    static let chartGoalsNote = "Sleep, energy, carbohydrates and fat lines"
    static let notifications = "Notifications"
    static let notificationsNote = "Choose what may notify you"
    static let location = "Location"
    static let locationNote = "Background location for Proactive"
    static let appleHealth = "Apple Health"
    static let appleHealthNote = "Upload key for health data"
    static let signedIn = "Signed in"
    static let connectionsCount = "connections"
    static let connectionOne = "connection"
    static let appearanceNote = "Theme, mode and surfaces"
    static let proactiveNote = "Checks, sources and budget"
    static let savedMemoriesNote = "What Jarvis has kept"
    static let modelsNote = "Chat model and coding agents"
    static let roleModelsNote = "A model for each role"
    static let deploymentsNote = "Model deployments"
    static let limitsNote = "Parallel tasks and budgets"
    static let factoryNote = "Owner, branch and agent"
}
