import type { JobGroup } from '../jobs/jobs-core';

/** A job asked for while its group was busy: `start` runs it once the group is free. */
export interface WaitingJob {
  group: JobGroup;
  what: string;
  /** The label of the job it waits for. */
  behind: string;
  start: () => void;
}

/** The line the page shows for a waiting job: a user action is never dropped without a word. */
export const waitingText = (job: Pick<WaitingJob, 'what' | 'behind'>): string =>
  `Waiting for ${job.behind} to finish… (${job.what} next)`;
