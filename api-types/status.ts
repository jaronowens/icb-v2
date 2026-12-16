/* Response types for GET /status and errors. */

/* The progress of a background job. */
export interface JobStatus {
    state: 'idle' | 'running' | 'failed';
    done: number;
    total: number;
}

/* GET /status: whether startup sync has finished (routes behind it answer 503 until then), and background job progress. */
export interface ServerStatus {
    database: 'starting' | 'ready' | 'failed';
    perceptualHashing: JobStatus;
    thumbnails: JobStatus;
    hydrusSync: JobStatus;
}

/* The body of every error response. stack is only sent in development. */
export interface ApiError {
    error: string;
    stack?: string;
}
