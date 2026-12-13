import type { BackendModule } from './modules.js';

export interface ProductionModules {
  readonly core: BackendModule;
  readonly memory?: BackendModule | undefined;
  readonly conversation: BackendModule;
  readonly factory: BackendModule;
  readonly sleep: BackendModule;
  readonly recipes: BackendModule;
  readonly vault: BackendModule | undefined;
  readonly inbox?: BackendModule | undefined;
  readonly pi?: BackendModule | undefined;
  readonly webResearch: BackendModule | undefined;
  readonly webSearch?: BackendModule | undefined;
  readonly htmlResearch: BackendModule | undefined;
  readonly google: BackendModule | undefined;
  readonly googleDrive?: BackendModule | undefined;
  readonly githubWebhook: BackendModule;
  readonly pc: BackendModule;
  readonly phoneCall: BackendModule | undefined;
  readonly phoneStatus: BackendModule;
  readonly browserAgent: BackendModule | undefined;
  readonly imageGeneration: BackendModule | undefined;
  readonly htmlView: BackendModule | undefined;
  readonly weather: BackendModule | undefined;
  readonly workspaces: BackendModule | undefined;
  readonly workspacePins: BackendModule | undefined;
  readonly screenVision: BackendModule | undefined;
  readonly visionWatch: BackendModule | undefined;
  readonly voiceRelay: BackendModule | undefined;
  readonly health: BackendModule | undefined;
  readonly proactive?: BackendModule | undefined;
  readonly backendLogs?: BackendModule | undefined;
  readonly notesFolderOrder?: BackendModule | undefined;
  readonly notesPreferences?: BackendModule | undefined;
}

export function createProductionModules(modules: ProductionModules): BackendModule[] {
  return [
    modules.core,
    ...(modules.memory ? [modules.memory] : []),
    modules.conversation,
    modules.factory,
    modules.sleep,
    modules.recipes,
    ...(modules.vault ? [modules.vault] : []),
    ...(modules.inbox ? [modules.inbox] : []),
    ...(modules.pi ? [modules.pi] : []),
    ...(modules.webResearch ? [modules.webResearch] : []),
    ...(modules.webSearch ? [modules.webSearch] : []),
    ...(modules.htmlResearch ? [modules.htmlResearch] : []),
    ...(modules.google ? [modules.google] : []),
    ...(modules.googleDrive ? [modules.googleDrive] : []),
    modules.githubWebhook,
    modules.pc,
    ...(modules.phoneCall ? [modules.phoneCall] : []),
    modules.phoneStatus,
    ...(modules.browserAgent ? [modules.browserAgent] : []),
    ...(modules.imageGeneration ? [modules.imageGeneration] : []),
    ...(modules.htmlView ? [modules.htmlView] : []),
    ...(modules.weather ? [modules.weather] : []),
    ...(modules.workspaces ? [modules.workspaces] : []),
    ...(modules.workspacePins ? [modules.workspacePins] : []),
    ...(modules.screenVision ? [modules.screenVision] : []),
    ...(modules.visionWatch ? [modules.visionWatch] : []),
    ...(modules.voiceRelay ? [modules.voiceRelay] : []),
    ...(modules.health ? [modules.health] : []),
    ...(modules.proactive ? [modules.proactive] : []),
    ...(modules.backendLogs ? [modules.backendLogs] : []),
    ...(modules.notesFolderOrder ? [modules.notesFolderOrder] : []),
    ...(modules.notesPreferences ? [modules.notesPreferences] : []),
  ];
}
