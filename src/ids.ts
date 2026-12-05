import { randomUUID } from 'node:crypto';

/** Internal identifiers. Generated once, stored, and never derived from file or folder names. */
export const newFileId = (): string => `file_${randomUUID()}`;
export const newCaptureId = (): string => `cap_${randomUUID()}`;
export const newBatchId = (): string => `batch_${randomUUID()}`;
export const newIssueId = (): string => `iss_${randomUUID()}`;

/** Run ids sort by start time. */
export const newRunId = (now: Date = new Date()): string =>
  `run_${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}_${randomUUID().slice(0, 8)}`;
export const newSessionId = (): string => `ses_${randomUUID()}`;
export const newActionId = (): string => `act_${randomUUID()}`;
export const newEventId = (): string => `dev_${randomUUID()}`;
