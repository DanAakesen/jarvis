import JarvisCore
import SwiftUI

enum JarvisSettingsMetrics {
    static let rowMinimumHeight: CGFloat = 52
    static let iconSize: CGFloat = 18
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
    case "minimal": .minimal
    case "low": .low
    case "medium": .medium
    case "high": .high
    case "xhigh": .extraHigh
    case "private": .privateVisibility
    case "public": .publicVisibility
    case "deliver_pr": .deliverPullRequest
    case "complete_without_deployment": .completeWithoutDeployment
    default: nil
    }
    return key.map { JarvisSettingsLocalization.string($0, language: language) } ?? value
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
    static let groupJarvisNote = "Instructions, voice, memory"
    static let groupModels = "Models"
    static let groupModelsNote = "PI, Chat model, roles, deployments, limits"
    static let groupFactory = "Factory"
    static let groupFactoryNote = "Owner, branch and agent for new projects"
    static let groupHealth = "Health"
    static let groupHealthNote = "Training, nutrition and body targets"
    static let groupPhone = "This iPhone"
    static let groupPhoneNote = "Appearance, notifications, voice, Apple Health"
    static let groupAccount = "Account"

    static let instructionsNote = "Soul, About me, standing instruction, daily brief, Home briefing"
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
    static let proactiveSearchTitle = "Proactive settings"
    static let proactiveSearchNote = "Sources, X updates, budget, location and routine in Proactive"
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
    static let backdrop = "Backdrop"
    static let backdropNote = "The page behind every screen, the same on iPhone and Windows. Text stays readable."
    static let backdropServerLacks = "This Jarvis server does not offer a backdrop yet. The dotted page stays."
    static let backdropDots = "Dots"
    static let backdropColourChoice = "Colour"
    static let backdropPicture = "Picture"
    static let backdropColour = "Backdrop colour"
    static func backdropShownAs(_ hex: String) -> String { "Shown as \(hex) so text stays readable." }
    static let colourDefault = "Default"
    static let colourHex = "Hex"
    static let colourOpen = "Opens the colour picker"
    static let colourClose = "Closes the colour picker"
    static let colourAdjusted = "Adjusted to stay readable. Your colour is kept as picked."
    static func colourShows(_ mode: JarvisThemeMode, _ hex: String) -> String {
        "\(mode == .dark ? "Dark" : "Light") shows \(hex)"
    }
    static let backdropPictureNote = "Private to you. Cropped to fill the screen. Only the parts that would make text hard to read are covered."
    static let backdropReading = "Preparing the picture"
    static let backdropUploading = "Uploading the picture"
    static let backdropCandidate = "New picture"
    static let backdropCandidateNote = "Only shown here so far. Use it to upload and save it as your backdrop."
    static let backdropUse = "Use this picture"
    static let backdropCancel = "Cancel"
    static let backdropSample = "Sample"
    static let backdropSampleNote = "Text as it looks on the picture. The page colour covers the picture only where it needs to."
    static let backdropSampleHeading = "Heading"
    static let backdropSampleSecondary = "Secondary text"
    static let backdropSampleQuiet = "Quiet text"
    static let backdropNotLoaded = "The saved picture is not on this iPhone yet. The dotted page shows until it loads."
    static let backdropChoose = "Choose picture"
    static let backdropReplace = "Replace picture"
    static let backdropRemove = "Remove picture"
    static let backdropOffline = "Jarvis is offline. The picture was not uploaded and the saved backdrop is unchanged."
    static let backdropUnreadable = "The picture could not be read. The saved backdrop is unchanged."
    static let backdropFailed = "The picture could not be uploaded. The saved backdrop is unchanged."
    static let factoryColours = "Factory"
    static let factoryColoursServerLacks = "This Jarvis server does not offer Factory colours yet."
    static let factoryColoursReset = "Reset to defaults"
    static func factoryColour(_ role: JarvisFactoryColorRole) -> String {
        switch role {
        case .decision: "Decisions"
        case .test: "Awaiting test"
        case .working: "Working"
        case .queued: "Queued"
        case .done: "Done"
        }
    }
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
    static let voiceModel = "Voice model"
    static let voiceModelNote = "Changes also apply on Windows, from the next call. Apple Watch and CarPlay use Realtime 2.1."
    static let voiceModelLiveNote = "Changes also apply on Windows, from the next call. Apple Watch and CarPlay stay on Realtime 2.1 with your saved settings."
    static let voiceNoiseNote = "This iPhone only"
    static let voiceSharedNote = "Changes also apply on Windows, from the next call."
    static let voiceModelDeviceNote = "For this iPhone, from the next call. Apple Watch and CarPlay use Realtime 2.1."
    static let voiceModelDeviceLiveNote = "For this iPhone, from the next call. Apple Watch and CarPlay stay on Realtime 2.1 with your saved settings."
    static let liveInstruction = "Camera and screen instruction"
    static let liveInstructionNote = "Shared by your devices"
    static let liveInstructionTitle = "Camera and screen"
    static let liveReasoning = "Background reasoning"
    static let liveReasoningNote = "For delegated work, not the speaking voice"
    static let liveVerbosity = "Background verbosity"
    static let liveVerbosityNote = "Length of delegated results, not speaking style"
    static let liveServiceDefault = "Service default"
    static func liveVoiceFixed(_ voice: String) -> String { "Azure only confirms \(voice)" }
    static let liveSettingsUnavailable = "This server does not offer Live 1.2 voice settings yet."
    static let liveNotAvailableNote = "Live 1.2 is not available right now."
    static let voiceModelUnavailableNote = "\(liveNotAvailableNote) Applies on the next call."
    static let voiceModelStoredLiveUnavailableNote = "Live 1.2 is chosen but not available right now, so Voice will not start. Choose Realtime 2.1 to talk."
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
    static let modelsNote = "PI, Chat model, role models, voice model and deployments"
    static let roleModelsNote = "A model for each role"
    static let deploymentsNote = "Model deployments"
    static let limitsNote = "Parallel tasks and budgets"
    static let factoryNote = "Owner, branch and agent"

    static let modelsTabModels = "Models"
    static let modelsTabRoles = "Role models"
    static let modelsTabDeployments = "Deployments"
    static let requestFoundryModel = "Request a Foundry model"
    static let foundryModelName = "Foundry model"
    static let foundryModelPlaceholder = "Model name, e.g. gpt-5.4"
    static let checkOptions = "Check options"
    static let requestModel = "Request model"
    static let detailedOptions = "Detailed options"
    static let hideDetailedOptions = "Hide detailed options"
    static let optionalSettings = "Optional settings"
    static let versionUpgradeOption = "Version upgrade"
    static let contentFilter = "Content filter"
    static let openActivity = "Open Activity"
    static let editDeployment = "Edit"
    static let requestUpdate = "Request update"
    static let optionsUnavailable = "Model discovery is unavailable right now. Use the detailed form below."
    static let configuredAccountNote = "Regional availability is informational. Requests target your configured account."
    static let provisioningNotSelectableNote = "Pending deployments become selectable in Role models after provisioning succeeds and Settings refreshes."
    static let ambiguousModelNote = "Multiple versions or SKUs match this model. Choose exact options below."
    static let removeDeploymentMessage = "Sends a removal request to Activity for approval. Active deployments used by Jarvis or any role are protected until switched away."
    static let noEditableFields = "No editable fields"
}
