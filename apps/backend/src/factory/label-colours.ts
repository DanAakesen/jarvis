import { factoryColorDefaults, type FactoryColorKey } from '@jarvis/contracts';
import type { GitHubIssueClient, LabelColourResult } from '../github/issues.js';
import { errorClassName } from '../logging.js';
import { JARVIS_REPOSITORY } from './project-context.js';

/** The only repository whose label colours follow Jarvis. */
const colouredRepository = 'danaakesen/jarvis';

// factory-done has no entry: a finished issue is closed, not labelled.
const statusLabels: Partial<Record<FactoryColorKey, string>> = {
  'factory-decision': 'needs-decision',
  'factory-test': 'awaiting-test',
  'factory-working': 'status: in progress',
  'factory-queued': 'status: queued',
};

export function changesFactoryLabelColours(appearance: object | undefined): boolean {
  return appearance !== undefined && Object.keys(statusLabels).some(key => Object.hasOwn(appearance, key));
}

export interface FactoryLabelColourReport {
  readonly results?: Readonly<Record<string, LabelColourResult>>;
  readonly failure?: string;
}

/**
 * Copies the saved Factory colours to the status labels, one run at a time. Each run reads the latest saved
 * colours, so changes that arrive during a run end at the newest value. It never rejects: saving Appearance
 * must not depend on GitHub, and the next change of a Factory colour tries again.
 */
export function createFactoryLabelColourProjection({ github, readAppearance, report, repository = JARVIS_REPOSITORY }: {
  github: Pick<GitHubIssueClient, 'recolorLabels'>;
  readAppearance: () => Promise<Partial<Record<FactoryColorKey, string>>>;
  report: (outcome: FactoryLabelColourReport) => void;
  repository?: string;
}): (() => Promise<void>) | undefined {
  if (repository.toLowerCase() !== colouredRepository || !github.recolorLabels) return undefined;
  let pending = false;
  let running: Promise<void> | null = null;
  const drain = async () => {
    try {
      while (pending) {
        pending = false;
        try {
          const saved = await readAppearance();
          const colours = Object.fromEntries(Object.entries(statusLabels).map(([key, label]) =>
            [label, saved[key as FactoryColorKey] ?? factoryColorDefaults[key as FactoryColorKey]]));
          report({ results: await github.recolorLabels!(repository, colours) });
        } catch (error) {
          report({ failure: errorClassName(error) });
        }
      }
    } finally {
      running = null;
    }
  };
  return () => {
    pending = true;
    return running ??= drain();
  };
}
