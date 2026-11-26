import type { Pool } from "pg";
import type { DailyConfig } from "./daily-config";
import type { IngestionClient } from "./ingestion";

export interface PythonOutcome {
  code: number | null;
  /** Parsed single JSON stdout document, when present; never transcript text. */
  data: unknown;
  errorCode: string | null;
}
export interface DailyProcess {
  /** Every invocation stays in the isolated worker group. Limit includes cleanup. */
  invoke(args: readonly string[], limitMs: number, signal?: AbortSignal): Promise<PythonOutcome>;
}
export interface DailyOptions {
  pool: Pool;
  client: IngestionClient;
  config: DailyConfig;
  process: DailyProcess;
  scheduled?: boolean;
  now?: () => Date;
  signal?: AbortSignal;
  /** Loss of fencing requires the supervisor to terminate this worker group. */
  onOwnershipLost?: () => void;
}
export interface DailyResult {
  skipped: boolean;
  runId?: string;
  status?: "completed" | "partial" | "failed";
  newVideoCount?: number;
  asrAttemptCount?: number;
  queuedCount?: number;
  errorCode?: string | null;
}
