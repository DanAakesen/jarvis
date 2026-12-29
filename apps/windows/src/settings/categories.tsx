import { Barbell, BowlFood, ChartBar, Desktop, Funnel, GitBranch, HardDrives, Lightning, ListChecks, MapPin, Microphone, PushPin, Sparkle, Stack, Sun, UserCircle, type Icon } from "@phosphor-icons/react";
import type { Head } from "./parts";

/** The category list at the left, in the order it is shown. */
export const layout: { group: string; items: string[] }[] = [
  { group: "Jarvis", items: ["Instructions", "Voice", "Models", "Limits", "Memory", "Saved memories", "Apple Reminders"] },
  { group: "Factory", items: ["Project defaults"] },
  { group: "Health", items: ["Training targets", "Nutrition targets", "Chart goals"] },
  { group: "This PC", items: ["Windows", "Appearance", "Location", "Account"] },
];

type Category = Omit<Head, "title"> & { icon: Icon };
export const categories: Record<string, Category> = {
  "Apple Reminders": { icon: ListChecks, stored: "synced", text: "The grocery list you share in Apple Reminders. Your iPhone holds the connection." },
  Instructions: { icon: Sparkle, stored: "synced", text: "How Jarvis thinks, talks and what it knows about you. Jarvis can also update About me on its own; every change is kept below." },
  Voice: { icon: Microphone, stored: "synced", text: "How Jarvis sounds in Voice calls, plus this PC’s audio, captions, dictation and wake word." },
  Memory: { icon: Stack, stored: "synced", text: "What Jarvis remembers on its own and how it searches what it knows. Saved memories has the list." },
  "Saved memories": { icon: PushPin, stored: "synced", text: "Everything Jarvis has chosen to remember. Open one to correct it or forget it." },
  Models: { icon: Lightning, stored: "synced", text: "One model and reasoning level for each job Jarvis does. PI is primary. Foundry lists the deployments behind them." },
  "Model deployments": { icon: HardDrives, stored: "synced", text: "Foundry deployments: capacity, state and which jobs use them. Approve changes in Activity before Azure applies them." },
  Limits: { icon: Funnel, stored: "synced", text: "Upper limits that keep cost and waiting time under control." },
  "Project defaults": { icon: GitBranch, stored: "synced", text: "What a new Factory project starts with. Each project can change these for itself." },
  "Training targets": { icon: Barbell, stored: "synced", text: "Health measures your weeks against these. Leave a field empty to have no target." },
  "Nutrition targets": { icon: BowlFood, stored: "synced", text: "Used on the days you log nutrition. Nothing is estimated for you: an empty field means no target." },
  "Chart goals": { icon: ChartBar, text: "Goal lines on Health charts. The sleep goal is saved to Jarvis; carbohydrates and fat stay on this PC. Calories and protein follow your Nutrition targets." },
  Windows: { icon: Desktop, stored: "local", text: "How Jarvis behaves on this PC. Nothing here is shared with your other devices." },
  Appearance: { icon: Sun, stored: "synced", text: "Theme, colours, glass and motion have their own page." },
  Location: { icon: MapPin, stored: "synced", text: "Your iPhone rounds saved coordinates to two decimal places. They show the general area." },
  Account: { icon: UserCircle, text: "Your sign-in and the connections Jarvis holds on your behalf." },
};

/** How the fields of a category that saves with "Save changes" are split into lists. A field named nowhere goes in a last list. */
export const sections: Record<string, { title?: string; note?: string; paths: string[] }[]> = {
  Instructions: [
    { paths: ["identity.description", "aboutMe.text", "personality.responseStyle", "presentation.showWork"] },
    { title: "Daily brief", note: "The day summary. The Home briefing has its own instruction.", paths: ["homeBrief.instruction", "homeBrief.maxVisibleLines"] },
    { title: "Home briefing", note: "How Home speaks to you. Jarvis follows it within the fixed rules below. Cleared, only those rules apply.", paths: ["homeBriefing.instruction"] },
    { title: "Camera and screen", paths: ["voice.sharedViewInstruction"] },
  ],
  Voice: [
    { title: "Voice workspace", note: "Applies the next time you start Voice.", paths: ["voice.minimizeWindowsOnVoiceStart"] },
  ],
  Memory: [
    { paths: ["memory.automaticCapture", "memory.captureHealthAndFinance"] },
    { title: "Search", paths: ["memory.searchTopK", "memory.similarityThreshold", "memory.graphTextSimilarityThreshold"] },
  ],
  Limits: [
    { title: "Work", paths: ["global.maxParallelTasks", "global.maxCheckAttempts"] },
    { title: "Vision and summaries", paths: ["global.screenShareDailyFrameCap", "global.visionDailyBudgetUsd", "global.conversationSummaryDailyLimit"] },
    { title: "Legacy Chat timeouts", note: "Only the legacy agent uses these limits. They do not affect ordinary Chat, Voice or proactive checks.", paths: ["timeouts.toolTimeoutSeconds", "timeouts.longToolTimeoutSeconds", "timeouts.backendHttpTimeoutSeconds"] },
  ],
  "Project defaults": [
    { title: "Repository", paths: ["newProjects.owner", "newProjects.templatesRepository", "newProjects.defaultBranch", "newProjects.visibility"] },
    { title: "Work", paths: ["newProjects.defaultAgent", "newProjects.policy", "newProjects.maxParallelTasks"] },
  ],
};

/** The unit shown outside a number field. */
export const units: Record<string, string> = {
  "homeBrief.maxVisibleLines": "lines", "memory.searchTopK": "memories",
  "global.maxParallelTasks": "tasks", "global.maxCheckAttempts": "attempts", "global.screenShareDailyFrameCap": "frames", "global.visionDailyBudgetUsd": "USD",
  "global.conversationSummaryDailyLimit": "a day", "timeouts.toolTimeoutSeconds": "seconds", "timeouts.longToolTimeoutSeconds": "seconds",
  "timeouts.backendHttpTimeoutSeconds": "seconds", "newProjects.maxParallelTasks": "tasks",
};

/** One short line under the name of a field. A number field adds its range after it. */
export const help: Record<string, string> = {
  "identity.description": "Personality and rules.",
  "aboutMe.text": "What Jarvis should always know about you.",
  "presentation.showWork": "Show the steps and tools Jarvis used under an answer.",
  "voice.sharedViewInstruction": "Live reads this while you share a camera or screen, from your next Live call. Empty sends none; Live’s built-in rules and watch tools stay.",
  "voice.minimizeWindowsOnVoiceStart": "Clears the screen so only Jarvis is in front.",
  "memory.automaticCapture": "Jarvis saves facts worth keeping from conversations.",
  "memory.captureHealthAndFinance": "Off: these stay out of memory unless you ask.",
  "memory.searchTopK": "How many memories are read for an answer.",
  "memory.similarityThreshold": "Higher means only closer matches.",
  "memory.graphTextSimilarityThreshold": "When two notes are linked in the brain.",
  "jarvis.model": "Legacy Chat runtime only. Does not change PI.",
  "jarvis.reasoning": "Legacy Chat runtime only. Choices depend on the legacy Chat model and reset when it changes.",
  "global.maxCheckAttempts": "How often a failed check is retried.",
  "newProjects.owner": "GitHub user or organisation.",
  "newProjects.templatesRepository": "owner/repository",
  "newProjects.defaultAgent": "Who does the work by default.",
};

/** Fields drawn as a slider: the feel matters more than the exact number. */
export const sliders = new Set(["memory.similarityThreshold", "memory.graphTextSimilarityThreshold"]);
/** Text fields that hold a repository or branch name. */
export const monospace = new Set(["newProjects.owner", "newProjects.templatesRepository", "newProjects.defaultBranch"]);
