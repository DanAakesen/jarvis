/** What Dan is told from a finished background job read when the model wrote no answer. See `JarvisTool.readout`. */
import { listReadout, readoutText, type ReadoutLanguage } from './list-readout.js';
import type { JarvisTool } from './tool-registry.js';

const states: Readonly<Record<string, Readonly<Record<ReadoutLanguage, string>>>> = {
  running: { en: 'running', da: 'i gang' },
  done: { en: 'done', da: 'færdigt' },
  failed: { en: 'failed', da: 'fejlet' },
  cancelled: { en: 'cancelled', da: 'annulleret' },
};
const verbs: Readonly<Record<string, Readonly<Record<ReadoutLanguage, string>>>> = {
  running: { en: 'is running', da: 'er i gang' },
  done: { en: 'is done', da: 'er færdigt' },
  failed: { en: 'failed', da: 'fejlede' },
  cancelled: { en: 'was cancelled', da: 'blev annulleret' },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const runningJobs = listReadout({
  items: 'running',
  noun: { en: { one: 'running job', many: 'running jobs' }, da: { one: 'job i gang', many: 'job i gang' } },
  describe: job => [job.title],
});

const finishedJobs = listReadout({
  items: 'finished',
  noun: { en: { one: 'finished job', many: 'finished jobs' }, da: { one: 'afsluttet job', many: 'afsluttede job' } },
  describe: (job, language) => [job.title, typeof job.status === 'string' ? states[job.status]?.[language] : undefined],
});

export const jobsReadout: NonNullable<JarvisTool['readout']> = (result, input, language) => {
  const running = runningJobs(result, input, language);
  const finished = finishedJobs(result, input, language);
  return running && finished ? `${running} ${finished}` : undefined;
};

/** The job's title and state. Its detail and failure text come from the job itself and are not said. */
export const jobReadout: NonNullable<JarvisTool['readout']> = (result, _input, language = 'en') => {
  const job = isRecord(result) && isRecord(result.job) ? result.job : undefined;
  const title = readoutText(job?.title);
  const state = typeof job?.status === 'string' && Object.hasOwn(verbs, job.status) ? verbs[job.status]![language] : undefined;
  if (!job || !title || !state) return undefined;
  const { step, steps } = job;
  const progress = job.status === 'running' && Number.isSafeInteger(step) && Number.isSafeInteger(steps) && (steps as number) > 0
    ? `, ${language === 'da' ? 'trin' : 'step'} ${step} ${language === 'da' ? 'af' : 'of'} ${steps}` : '';
  return language === 'da' ? `Jobbet "${title}" ${state}${progress}.` : `The job "${title}" ${state}${progress}.`;
};
