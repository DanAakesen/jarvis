import { Barbell, Bell, BowlFood, ChartBar, Clock, Desktop, Funnel, GitBranch, HardDrives, Lightning, MagnifyingGlass, MapPin, Microphone, PushPin, SlidersHorizontal, Sparkle, Stack, Sun, UserCircle, type Icon } from "@phosphor-icons/react";
import type { Head } from "./parts";

/** The category list at the left, in the order it is shown. */
export const layout: { group: string; items: string[] }[] = [
  { group: "Jarvis", items: ["Instructions", "Voice", "Research", "Memory", "Proactive", "Saved memories", "Routines"] },
  { group: "Models", items: ["Models", "Role models", "Model deployments", "Limits"] },
  { group: "Factory", items: ["Project defaults"] },
  { group: "Health", items: ["Training targets", "Nutrition targets", "Chart goals"] },
  { group: "This PC", items: ["Windows", "Appearance", "Location", "Account"] },
];

type Category = Omit<Head, "title"> & { icon: Icon };
export const categories: Record<string, Category> = {
  Instructions: { icon: Sparkle, stored: "synced", text: "How Jarvis thinks, talks and what it knows about you. Jarvis can also update About me on its own; every change is kept below." },
  Voice: { icon: Microphone, stored: "synced", text: "How voice mode behaves. Microphone, speaker and camera for this PC are under Windows." },
  Research: { icon: MagnifyingGlass, stored: "synced", text: "How far Jarvis goes when you ask it to research something." },
  Memory: { icon: Stack, stored: "synced", text: "What Jarvis remembers on its own and how it searches what it knows. Saved memories has the list." },
  Proactive: { icon: Bell, stored: "synced", text: "Jarvis checks your sources in the background and tells you when something needs you." },
  "Saved memories": { icon: PushPin, stored: "synced", text: "Everything Jarvis has chosen to remember. Open one to correct it or forget it." },
  Routines: { icon: Clock, stored: "synced", text: "Things you have taught Jarvis to do in a fixed order. You can rename or delete a routine; the steps are changed by telling Jarvis." },
  Models: { icon: Lightning, stored: "synced", text: "Which models Jarvis and the coding agents use. Role models sets a model per job." },
  "Role models": { icon: SlidersHorizontal, stored: "synced", text: "A model for each job Jarvis does. Reasoning is offered only where the chosen model supports it." },
  "Model deployments": { icon: HardDrives, stored: "synced", text: "The models deployed in your Azure Foundry resource. A change here is a request; you approve it in Activity before anything happens in Azure." },
  Limits: { icon: Funnel, stored: "synced", text: "Upper limits that keep cost and waiting time under control." },
  "Project defaults": { icon: GitBranch, stored: "synced", text: "What a new Factory project starts with. Each project can change these for itself." },
  "Training targets": { icon: Barbell, stored: "synced", text: "Health measures your weeks against these. Leave a field empty to have no target." },
  "Nutrition targets": { icon: BowlFood, stored: "synced", text: "Used on the days you log nutrition. Nothing is estimated for you: an empty field means no target." },
  "Chart goals": { icon: ChartBar, stored: "local", text: "Goal lines on Health charts on this PC. The Energy chart for today uses your energy budget and Protein uses your protein target when they are available." },
  Windows: { icon: Desktop, stored: "local", text: "How Jarvis behaves on this PC. Nothing here is shared with your other devices." },
  Appearance: { icon: Sun, stored: "synced", text: "Theme, colours, glass and motion have their own page." },
  Location: { icon: MapPin, stored: "synced", text: "Jarvis uses the city your iPhone shares, for weather and travel. It is changed on the iPhone, not here." },
  Account: { icon: UserCircle, text: "Your sign-in and the connections Jarvis holds on your behalf." },
};

/** How the fields of a category that saves with "Save changes" are split into lists. A field named nowhere goes in a last list. */
export const sections: Record<string, { title?: string; paths: string[] }[]> = {
  Instructions: [
    { paths: ["identity.description", "aboutMe.text", "personality.responseStyle", "presentation.showWork"] },
    { title: "Presence", paths: ["personality.modeInstructions.present", "personality.modeInstructions.away", "personality.modeInstructions.on_the_move"] },
    { title: "Daily brief", paths: ["homeBrief.instruction", "homeBrief.maxVisibleLines"] },
  ],
  Memory: [
    { paths: ["memory.automaticCapture", "memory.captureHealthAndFinance"] },
    { title: "Search", paths: ["memory.searchTopK", "memory.similarityThreshold", "memory.graphTextSimilarityThreshold"] },
  ],
  Models: [
    { title: "Jarvis", paths: ["jarvis.model", "jarvis.reasoning", "decisions.provider"] },
    { title: "Coding agents", paths: ["codex.model", "codex.reasoning", "copilot.model"] },
  ],
  Limits: [
    { title: "Work", paths: ["global.maxParallelTasks", "global.maxCheckAttempts"] },
    { title: "Vision and summaries", paths: ["global.screenShareDailyFrameCap", "global.visionDailyBudgetUsd", "global.conversationSummaryDailyLimit"] },
    { title: "Timeouts", paths: ["timeouts.toolTimeoutSeconds", "timeouts.longToolTimeoutSeconds", "timeouts.backendHttpTimeoutSeconds"] },
  ],
  "Project defaults": [
    { title: "Repository", paths: ["newProjects.owner", "newProjects.templatesRepository", "newProjects.defaultBranch", "newProjects.visibility"] },
    { title: "Work", paths: ["newProjects.defaultAgent", "newProjects.policy", "newProjects.maxParallelTasks"] },
  ],
};

/** The unit shown outside a number field. */
export const units: Record<string, string> = {
  "homeBrief.maxVisibleLines": "lines", "research.maxSources": "sources", "research.timeoutSeconds": "seconds", "memory.searchTopK": "memories",
  "global.maxParallelTasks": "tasks", "global.maxCheckAttempts": "attempts", "global.screenShareDailyFrameCap": "frames", "global.visionDailyBudgetUsd": "USD",
  "global.conversationSummaryDailyLimit": "a day", "timeouts.toolTimeoutSeconds": "seconds", "timeouts.longToolTimeoutSeconds": "seconds",
  "timeouts.backendHttpTimeoutSeconds": "seconds", "newProjects.maxParallelTasks": "tasks",
};

/** One short line under the name of a field. A number field adds its range after it. */
export const help: Record<string, string> = {
  "identity.description": "Personality and rules.",
  "aboutMe.text": "What Jarvis should always know about you.",
  "presentation.showWork": "Show the steps and tools Jarvis used under an answer.",
  "voice.minimizeWindowsOnVoiceStart": "Clears the screen so only Jarvis is in front.",
  "research.depth": "Quick reads a few sources. Deep follows links and compares.",
  "memory.automaticCapture": "Jarvis saves facts worth keeping from conversations.",
  "memory.captureHealthAndFinance": "Off: these stay out of memory unless you ask.",
  "memory.searchTopK": "How many memories are read for an answer.",
  "memory.similarityThreshold": "Higher means only closer matches.",
  "memory.graphTextSimilarityThreshold": "When two notes are linked in the brain.",
  "jarvis.reasoning": "The choices depend on the chat model. It resets when the model changes.",
  "global.maxCheckAttempts": "How often a failed check is retried.",
  "newProjects.owner": "GitHub user or organisation.",
  "newProjects.templatesRepository": "owner/repository",
  "newProjects.defaultAgent": "Who does the work by default.",
};

/** Fields drawn as a slider: the feel matters more than the exact number. */
export const sliders = new Set(["memory.similarityThreshold", "memory.graphTextSimilarityThreshold"]);
/** Text fields that hold a repository or branch name. */
export const monospace = new Set(["newProjects.owner", "newProjects.templatesRepository", "newProjects.defaultBranch"]);
