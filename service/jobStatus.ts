/* The progress of a background job, as /status reports it (a wire type, api-types/status.ts). Shared by the perceptual hash, thumbnail and Hydrus sync jobs. */
import type { JobStatus } from '../api-types/status';

type JobState = JobStatus['state'];
const IDLE_STATUS: JobStatus = { state: 'idle', done: 0, total: 0 };

export { IDLE_STATUS, JobState, JobStatus };
