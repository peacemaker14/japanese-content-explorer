import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PoolClient } from "pg";
import { checkDailyDatabase, privateDirectory } from "./daily-config";
import { discoverDaily, isDailyEligible } from "./daily-discovery";
import type { DailyOptions, DailyResult, PythonOutcome } from "./daily-types";
import { YouTubeApiError } from "./youtube/client";
import { normalizeVideo } from "./youtube/normalize";

export type { DailyOptions, DailyResult } from "./daily-types";

const MODEL = "mlx-community/whisper-large-v3-turbo";
const REVISION = "a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb";
const INCOMPLETE = "Daily collection interrupted; request counters may be incomplete.";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const JOB_FILE = /^(?:manifest|report)-[a-f0-9-]{36}\.json$/;
const HELPER_LIMIT = 60_000;
const INFERENCE_LIMIT = 30 * 60_000;

interface Run {
  id: string;
  local_date: string;
  timezone: string;
  status: "running" | "completed" | "partial" | "failed";
  discovery_state: string;
  ingestion_run_id: string | null;
  new_video_count: number;
  asr_attempt_count: number;
  lease_token: string | null;
  error_code: string | null;
}
interface Item { video_id: number; youtube_id: string; status: "candidate" | "published" | "hidden" }
interface Proof { artifactSha256: string; model: string; modelRevision: string; noSpeech: boolean }
class OwnershipLost extends Error {}
class StageFailure extends Error {
  constructor(readonly code: string) { super(code); }
}
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function proof(value: unknown): Proof | null {
  const entry = object(value);
  return entry && typeof entry.artifactSha256 === "string" && /^[a-f0-9]{64}$/.test(entry.artifactSha256) &&
    entry.model === MODEL && entry.modelRevision === REVISION && typeof entry.noSpeech === "boolean"
    ? entry as unknown as Proof : null;
}
function reportProof(report: Record<string, unknown> | null, id: string): Proof | null {
  const results = object(report?.results);
  const entry = object(results?.[id]);
  const evidence = proof(entry);
  const counts = object(report?.counts);
  if (!report || !results || !entry || !evidence || !counts ||
      report.total !== 1 || report.machineGenerated !== true || report.model !== MODEL || report.modelRevision !== REVISION ||
      report.stopReason !== undefined || Object.keys(results).length !== 1 || Object.keys(counts).length !== 1 ||
      typeof report.startedAt !== "string" || typeof report.finishedAt !== "string" ||
      !Number.isFinite(Date.parse(report.startedAt)) || !Number.isFinite(Date.parse(report.finishedAt)) ||
      Date.parse(report.finishedAt) < Date.parse(report.startedAt)) return null;
  const status = evidence.noSpeech ? "no_speech_detected" : "completed";
  return entry.status === status && counts[status] === 1 ? evidence : null;
}
function pythonFailure(outcome: PythonOutcome, fallback: string): string {
  if (outcome.errorCode && ["python_timeout", "python_start_failed", "python_invalid_json", "python_output_limit"].includes(outcome.errorCode)) return outcome.errorCode;
  if (outcome.code === 130) return "interrupted";
  if (outcome.code === 6) return "asr_locked";
  if (outcome.code === 4) return "youtube_challenge";
  if (outcome.code === 3) return "runtime_or_cache_missing";
  // Do not persist child/library messages or unrecognized adapter errors.
  return fallback;
}
function apiFailure(error: unknown): string {
  return error instanceof YouTubeApiError && ["quotaExceeded", "dailyLimitExceeded", "dailyLimitExceededUnreg"].includes(error.reason)
    ? "youtube_quota" : "asr_metadata_failed";
}
function previousDate(date: string): string {
  const previous = new Date(`${date}T12:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

/** Only these exact job-owned names are eligible for retention; ASR artifacts are never touched. */
async function expireJobFiles(root: string, cutoff: number) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!UUID.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
    const directory = path.join(root, entry.name);
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (!JOB_FILE.test(file.name) || !file.isFile() || file.isSymbolicLink()) continue;
      const target = path.join(directory, file.name);
      const stat = await lstat(target);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.mtimeMs < cutoff) await unlink(target);
    }
  }
}
async function readReport(file: string): Promise<Record<string, unknown> | null> {
  // A missing/incomplete report is never equivalent to a successful empty batch.
  try {
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || stat.size > 20 * 1024 * 1024) return null;
      const bytes = await fd.readFile();
      if (bytes.length > 20 * 1024 * 1024) return null;
      return object(JSON.parse(bytes.toString("utf8")));
    } finally { await fd.close(); }
  } catch { return null; }
}

/** No external IO occurs with a transaction/connection held. PostgreSQL owns every lease clock. */
export async function runDaily(options: DailyOptions): Promise<DailyResult> {
  const { pool, client, config } = options;
  const now = options.now ?? (() => new Date());
  const captured = now();
  const timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const localDate = formatter.format(captured);
  const localHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "2-digit", hourCycle: "h23" }).format(captured));
  const leaseToken = randomUUID();
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  let run: Run | undefined;
  let lost = false;
  let phaseError: string | null = null;
  let reconciled = 0;
  let heartbeat: NodeJS.Timeout | undefined;
  let heartbeatWork: Promise<void> | undefined;
  const loseOwnership = () => {
    if (lost) return;
    lost = true;
    controller.abort();
    try { options.onOwnershipLost?.(); } catch { /* Ownership is already irreversibly lost. */ }
  };
  const sameDay = () => formatter.format(now()) === localDate;
  const runnable = () => {
    if (lost) throw new OwnershipLost();
    if (controller.signal.aborted) throw new StageFailure("interrupted");
  };
  const fence = async (db: PoolClient) => {
    const result = await db.query(
      `UPDATE daily_pipeline_runs SET updated_at=now() WHERE id=$1 AND lease_token=$2
       AND lease_until>now() AND lease_until>clock_timestamp()`, [run!.id, leaseToken],
    );
    if (result.rowCount !== 1) { loseOwnership(); throw new OwnershipLost(); }
  };
  const transaction = async <T>(work: (db: PoolClient) => Promise<T>, releaseLease = false): Promise<T> => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const owner = await db.query(
        `SELECT id FROM daily_pipeline_runs WHERE id=$1 AND lease_token=$2
         AND lease_until>now() AND lease_until>clock_timestamp() FOR UPDATE`, [run!.id, leaseToken],
      );
      if (owner.rowCount !== 1) { loseOwnership(); throw new OwnershipLost(); }
      const value = await work(db);
      if (releaseLease) {
        const released = await db.query(
          `UPDATE daily_pipeline_runs SET lease_token=NULL,lease_until=NULL,updated_at=now()
           WHERE id=$1 AND lease_token=$2 AND lease_until>now() AND lease_until>clock_timestamp()`, [run!.id, leaseToken],
        );
        if (released.rowCount !== 1) { loseOwnership(); throw new OwnershipLost(); }
      } else await fence(db); // Recheck after all lock waits; now() alone is transaction-stable.
      await db.query("COMMIT");
      return value;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally { db.release(); }
  };
  const applyQueued = async (item: Item, state: string, error: string | null, evidence?: Proof) => transaction(async (db) => {
    await db.query("SELECT id FROM videos WHERE id=$1 FOR UPDATE", [item.video_id]);
    const result = await db.query(
      `UPDATE daily_review_items q SET asr_state=CASE WHEN v.status IN ('candidate','published') THEN $2 ELSE 'skipped' END,
       error_code=CASE WHEN v.status IN ('candidate','published') THEN $3 ELSE 'video_ineligible' END,
       finished_at=CASE WHEN $2='queued' THEN NULL ELSE now() END,
       artifact_sha256=CASE WHEN v.status IN ('candidate','published') THEN $4 ELSE NULL END,
       model=CASE WHEN v.status IN ('candidate','published') THEN $5 ELSE NULL END,
       model_revision=CASE WHEN v.status IN ('candidate','published') THEN $6 ELSE NULL END
       FROM videos v WHERE q.video_id=$1 AND v.id=q.video_id AND q.asr_state='queued'`,
      [item.video_id, state, error, evidence?.artifactSha256 ?? null, evidence?.model ?? null, evidence?.modelRevision ?? null],
    );
    return result.rowCount === 1;
  });
  const applyAttempt = async (item: Item, state: string, error: string | null, evidence?: Proof) => transaction(async (db) => {
    await db.query("SELECT id FROM videos WHERE id=$1 FOR UPDATE", [item.video_id]);
    await db.query(
      `UPDATE daily_review_items q SET asr_state=CASE WHEN v.status IN ('candidate','published') THEN $4 ELSE 'skipped' END,
       error_code=CASE WHEN v.status IN ('candidate','published') THEN $5 ELSE 'video_ineligible' END,
       finished_at=CASE WHEN $4='queued' THEN NULL ELSE now() END,
       artifact_sha256=CASE WHEN v.status IN ('candidate','published') THEN $6 ELSE NULL END,
       model=CASE WHEN v.status IN ('candidate','published') THEN $7 ELSE NULL END,
       model_revision=CASE WHEN v.status IN ('candidate','published') THEN $8 ELSE NULL END
       FROM videos v WHERE q.video_id=$1 AND v.id=q.video_id AND q.asr_state='running'
       AND q.attempt_run_id=$2 AND q.attempt_token=$3`,
      [item.video_id, run!.id, leaseToken, state, error, evidence?.artifactSha256 ?? null, evidence?.model ?? null, evidence?.modelRevision ?? null],
    );
  });

  try {
    if (controller.signal.aborted) return { skipped: false, status: "failed", errorCode: "interrupted" };
    try { await checkDailyDatabase(pool); }
    catch { return { skipped: false, status: "failed", errorCode: "daily_database_unavailable" }; }
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(72654322)");
      const active = await db.query<Run>(
        "SELECT *,local_date::text FROM daily_pipeline_runs WHERE lease_token IS NOT NULL AND lease_until>clock_timestamp() LIMIT 1",
      );
      if (active.rowCount) {
        const { rows: [queue] } = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM daily_review_items WHERE asr_state='queued'");
        await db.query("COMMIT");
        return { skipped: true, runId: active.rows[0].id, newVideoCount: active.rows[0].new_video_count,
          asrAttemptCount: active.rows[0].asr_attempt_count, queuedCount: queue.count, errorCode: "active_lease" };
      }
      // Recover only reservations owned by each expired lease, never an unrelated retry.
      const expired = await db.query<Run>(
        `SELECT *,local_date::text FROM daily_pipeline_runs WHERE lease_token IS NOT NULL
         AND (lease_until IS NULL OR lease_until<=clock_timestamp()) FOR UPDATE`,
      );
      for (const old of expired.rows) {
        await db.query(
          `UPDATE daily_review_items SET asr_state='queued',finished_at=NULL,error_code='attempt_interrupted'
           WHERE asr_state='running' AND attempt_run_id=$1 AND attempt_token=$2`, [old.id, old.lease_token],
        );
        if (["running", "interrupted"].includes(old.discovery_state) && old.ingestion_run_id) await db.query(
          `UPDATE ingestion_runs SET status='failed',completed_at=now(),error_message=$2
           WHERE id=$1 AND status='running'`, [old.ingestion_run_id, INCOMPLETE],
        );
        await db.query(
          `UPDATE daily_pipeline_runs SET status='partial',
           discovery_state=CASE WHEN discovery_state='running' THEN 'interrupted' ELSE discovery_state END,
           error_code=COALESCE(error_code,'worker_interrupted'),lease_token=NULL,lease_until=NULL,
           updated_at=now(),finished_at=now() WHERE id=$1`, [old.id],
        );
      }
      const { rows: [existing] } = await db.query<Run>("SELECT *,local_date::text FROM daily_pipeline_runs WHERE local_date=$1::date FOR UPDATE", [localDate]);
      if (options.scheduled && localHour < 9) {
        const { rows: [history] } = await db.query<{ history: boolean; previous: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM daily_pipeline_runs WHERE local_date<$1::date) AS history,
           EXISTS(SELECT 1 FROM daily_pipeline_runs WHERE local_date=$2::date) AS previous`, [localDate, previousDate(localDate)],
        );
        if (!history.history || history.previous) {
          await db.query("COMMIT");
          return { skipped: true, errorCode: "not_due" };
        }
      }
      if (existing) {
        const { rows: [pending] } = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM daily_review_items WHERE asr_state='queued'");
        if ((options.scheduled && existing.status === "completed") ||
            (existing.discovery_state !== "pending" && (existing.asr_attempt_count >= 10 || !pending.count))) {
          await db.query("COMMIT");
          return { skipped: true, runId: existing.id, status: existing.status === "running" ? "partial" : existing.status,
            newVideoCount: existing.new_video_count, asrAttemptCount: existing.asr_attempt_count, queuedCount: pending.count, errorCode: existing.error_code };
        }
        run = existing;
        // A same-date invocation always keeps the original captured zone, including after a TZ change.
        if (existing.timezone !== timezone) throw new StageFailure("timezone_changed");
        await db.query(
          `UPDATE daily_pipeline_runs SET status='running',lease_token=$2,lease_until=clock_timestamp()+interval '120 seconds',
           updated_at=now(),finished_at=NULL WHERE id=$1`, [run.id, leaseToken],
        );
      } else {
        const { rows: [created] } = await db.query<Run>(
          `INSERT INTO daily_pipeline_runs(id,local_date,timezone,lease_token,lease_until)
           VALUES($1,$2::date,$3,$4,clock_timestamp()+interval '120 seconds') RETURNING *,local_date::text`,
          [randomUUID(), localDate, timezone, leaseToken],
        );
        run = created;
      }
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      run = undefined;
      throw error;
    } finally { db.release(); }

    heartbeat = setInterval(() => {
      if (heartbeatWork || lost) return;
      heartbeatWork = pool.query(
        `UPDATE daily_pipeline_runs SET lease_until=clock_timestamp()+interval '120 seconds',updated_at=now()
         WHERE id=$1 AND lease_token=$2 AND lease_until>now() AND lease_until>clock_timestamp()`, [run!.id, leaseToken],
      ).then((result) => { if (result.rowCount !== 1) loseOwnership(); }, () => loseOwnership())
        .finally(() => { heartbeatWork = undefined; });
    }, 30_000);
    heartbeat.unref();

    runnable();
    // Stage preflight comes after claim so failures are visible in durable daily accounting.
    let directory = config.repo;
    for (const part of [".local", "daily", "runs"]) {
      directory = path.join(directory, part);
      await privateDirectory(directory);
    }
    await expireJobFiles(directory, captured.getTime() - 29 * 86_400_000);
    const runDirectory = path.join(directory, run.id);
    await privateDirectory(runDirectory);
    await transaction(async (connection) => {
      await connection.query(
        `UPDATE daily_review_items SET license_status=NULL,license_checked_at=NULL
         WHERE license_checked_at<now()-interval '29 days'`,
      );
    });
    const manifest = async (items: Item[]) => {
      const file = path.join(runDirectory, `manifest-${randomUUID()}.json`);
      await writeFile(file, JSON.stringify(items.map((item) => ({ youtubeId: item.youtube_id, status: item.status }))), { mode: 0o600, flag: "wx" });
      return file;
    };
    if (run.discovery_state === "pending") {
      runnable();
      if (!sameDay()) throw new StageFailure("local_date_changed");
      try {
        const discovery = await discoverDaily({ pool, client, runId: run.id, leaseToken, localDate, timezone, now, signal: controller.signal });
        if (discovery.errorCode === "lease_lost") { loseOwnership(); throw new OwnershipLost(); }
        phaseError = discovery.errorCode;
      } catch (error) {
        if (error instanceof OwnershipLost) throw error;
        phaseError = "discovery_failed";
        // A failed final transaction leaves running discovery; close it without inventing HTTP counts.
        await transaction(async (connection) => {
          await connection.query(
            `UPDATE ingestion_runs i SET status='failed',completed_at=now(),error_message=$2
             FROM daily_pipeline_runs r WHERE r.id=$1 AND r.discovery_state='running'
             AND i.id=r.ingestion_run_id AND i.status='running'`, [run!.id, INCOMPLETE],
          );
          await connection.query(
            `UPDATE daily_pipeline_runs SET discovery_state=CASE WHEN discovery_state='running' THEN 'interrupted'
             WHEN discovery_state='pending' THEN 'failed' ELSE discovery_state END,error_code=COALESCE(error_code,'discovery_failed') WHERE id=$1`, [run!.id],
          );
        });
      }
    }

    let checkedRuntime = false;
    let runtimeBlocked = false;
    let stopAsr = false;
    const seen = new Set<number>();
    while (!stopAsr) {
      runnable();
      if (!sameDay()) { phaseError ??= "local_date_changed"; break; }
      // The seen set permits cache inspection beyond the inference cap without selecting blocked items repeatedly.
      const { rows: batch } = await pool.query<Item>(
        `SELECT q.video_id,v.youtube_id,v.status FROM daily_review_items q JOIN videos v ON v.id=q.video_id
         WHERE q.asr_state='queued' AND NOT(q.video_id=ANY($1::int[])) ORDER BY q.enqueued_at,v.youtube_id LIMIT 10`, [[...seen]],
      );
      if (!batch.length) break;
      for (const item of batch) seen.add(item.video_id);
      const visible = batch.filter((item) => item.status === "candidate" || item.status === "published");
      for (const item of batch) if (item.status === "hidden") await applyQueued(item, "skipped", "video_ineligible");
      if (!visible.length) continue;
      let eligible: Item[];
      try {
        const raw = await client.videos(visible.map((item) => item.youtube_id), { deadline: now().getTime() + HELPER_LIMIT, signal: controller.signal });
        runnable();
        const allowed = new Set(raw.map(normalizeVideo).filter((video) => video !== null && isDailyEligible(video)).map((video) => video!.youtubeId));
        eligible = [];
        await transaction(async (connection) => {
          for (const item of visible) {
            await connection.query("SELECT id FROM videos WHERE id=$1 FOR UPDATE", [item.video_id]);
            const result = await connection.query<{ status: string }>(
              `UPDATE daily_review_items q SET license_status=CASE WHEN $2 THEN 'creativeCommon' ELSE NULL END,
               license_checked_at=now(),asr_state=CASE WHEN $2 AND v.status IN ('candidate','published') THEN 'queued' ELSE 'skipped' END,
               error_code=CASE WHEN $2 AND v.status IN ('candidate','published') THEN NULL ELSE 'video_ineligible' END,
               finished_at=CASE WHEN $2 AND v.status IN ('candidate','published') THEN NULL ELSE now() END
               FROM videos v WHERE q.video_id=$1 AND v.id=q.video_id AND q.asr_state='queued' RETURNING v.status`,
              [item.video_id, allowed.has(item.youtube_id)],
            );
            if (allowed.has(item.youtube_id) && result.rows[0] && ["candidate", "published"].includes(result.rows[0].status))
              eligible.push({ ...item, status: result.rows[0].status as Item["status"] });
          }
        });
      } catch (error) {
        if (error instanceof OwnershipLost || error instanceof StageFailure) throw error;
        phaseError ??= apiFailure(error);
        break; // Do not infer eligibility from old snapshots after an API failure.
      }
      if (!eligible.length) continue;
      runnable();
      const selection = await manifest(eligible);
      runnable();
      const inspected = await options.process.invoke(["--inspect", "--manifest", selection, "--allow-candidates"], HELPER_LIMIT, controller.signal);
      if (inspected.errorCode || ![0, 2].includes(inspected.code ?? -1)) {
        phaseError = pythonFailure(inspected, "inspection_failed");
        break;
      }
      runnable();
      const data = object(inspected.data);
      const results = data?.mode === "inspect" ? object(data.results) : null;
      if (!results || Object.keys(results).length !== eligible.length || eligible.some((item) => !Object.hasOwn(results, item.youtube_id))) {
        phaseError = "inspection_failed";
        break;
      }
      const unfinished: Item[] = [];
      for (const item of eligible) {
        const entry = object(results[item.youtube_id]);
        const evidence = proof(entry);
        if (entry?.status === "valid" && evidence) {
          if (await applyQueued(item, evidence.noSpeech ? "no_speech" : "ready", null, evidence)) reconciled++;
        } else if (entry?.status === "missing") unfinished.push(item);
        else if (entry?.status === "invalid" || entry?.status === "valid") {
          await applyQueued(item, "failed", "invalid_artifact");
          phaseError ??= "invalid_artifact";
        } else {
          phaseError = entry?.status === "locked" ? "asr_locked" : "inspection_failed";
          stopAsr = true;
          break;
        }
      }
      for (const item of unfinished) {
        if (stopAsr) break;
        runnable();
        if (!sameDay()) { phaseError ??= "local_date_changed"; stopAsr = true; break; }
        const { rows: [budget] } = await pool.query<{ asr_attempt_count: number }>("SELECT asr_attempt_count FROM daily_pipeline_runs WHERE id=$1", [run.id]);
        if (!budget || budget.asr_attempt_count >= 10) continue;
        if (!checkedRuntime) {
          runnable();
          const check = await options.process.invoke(["--check"], HELPER_LIMIT, controller.signal);
          const checked = object(check.data);
          checkedRuntime = true;
          runtimeBlocked = check.code !== 0 || check.errorCode !== null || checked?.mode !== "check" || checked.ok !== true || checked.model !== MODEL || checked.modelRevision !== REVISION;
          if (runtimeBlocked) {
            phaseError ??= pythonFailure(check, "runtime_or_cache_missing");
            if (check.errorCode === "python_timeout" || controller.signal.aborted || [4, 6, 130].includes(check.code ?? -1)) stopAsr = true;
          }
        }
        if (runtimeBlocked) {
          if (!stopAsr) await applyQueued(item, "queued", "runtime_or_cache_missing");
          continue;
        }
        runnable();
        // File creation precedes reservation: filesystem failure never spends an inference slot.
        const input = await manifest([item]);
        const reportFile = path.join(runDirectory, `report-${randomUUID()}.json`);
        const reserved = await transaction(async (connection) => {
          if (!sameDay() || controller.signal.aborted) return false;
          await connection.query("SELECT id FROM videos WHERE id=$1 FOR UPDATE", [item.video_id]);
          const itemLock = await connection.query(
            `SELECT q.video_id FROM daily_review_items q JOIN videos v ON v.id=q.video_id
             WHERE q.video_id=$1 AND q.asr_state='queued' AND v.status IN ('candidate','published') FOR UPDATE OF q`, [item.video_id],
          );
          if (!itemLock.rowCount || !sameDay() || controller.signal.aborted) return false;
          const counter = await connection.query(
            `UPDATE daily_pipeline_runs SET asr_attempt_count=asr_attempt_count+1
             WHERE id=$1 AND asr_attempt_count<10 AND lease_token=$2 AND lease_until>clock_timestamp() RETURNING id`, [run!.id, leaseToken],
          );
          if (!counter.rowCount) return false;
          await connection.query(
            `UPDATE daily_review_items SET asr_state='running',attempt_run_id=$2,attempt_token=$3,
             attempted_at=now(),finished_at=NULL,error_code=NULL,artifact_sha256=NULL,model=NULL,model_revision=NULL WHERE video_id=$1`,
            [item.video_id, run!.id, leaseToken],
          );
          if (!sameDay() || controller.signal.aborted) throw new StageFailure(controller.signal.aborted ? "interrupted" : "local_date_changed");
          return true;
        });
        if (!reserved) continue;
        runnable();
        let outcome: PythonOutcome;
        try {
          outcome = await options.process.invoke(["--manifest", input, "--allow-candidates", "--only", item.youtube_id, "--report", reportFile], INFERENCE_LIMIT, controller.signal);
        } catch { outcome = { code: null, data: null, errorCode: "python_start_failed" }; }
        const report = await readReport(reportFile);
        const evidence = reportProof(report, item.youtube_id);
        if (outcome.code === 0 && outcome.errorCode === null && evidence) {
          await applyAttempt(item, evidence.noSpeech ? "no_speech" : "ready", null, evidence);
        } else {
          const reportedError = object(object(report?.results)?.[item.youtube_id])?.errorCode;
          const error = pythonFailure(outcome, outcome.code === 0 ? "invalid_report" :
            outcome.code === 2 && reportedError === "invalid_artifact" ? "invalid_artifact" : "transcription_failed");
          const interrupted = error === "interrupted" || (controller.signal.aborted && error !== "python_timeout");
          await applyAttempt(item, interrupted || error === "asr_locked" ? "queued" : "failed", interrupted ? "attempt_interrupted" : error);
          phaseError = error;
          if (interrupted || ["python_timeout", "youtube_challenge", "asr_locked", "runtime_or_cache_missing"].includes(error)) stopAsr = true;
        }
      }
    }
  } catch (error) {
    if (error instanceof OwnershipLost) phaseError = "lease_lost";
    else if (error instanceof StageFailure) phaseError = error.code;
    else phaseError ??= run ? "daily_stage_failed" : "daily_database_unavailable";
  } finally {
    clearInterval(heartbeat);
    if (heartbeatWork) await heartbeatWork;
    options.signal?.removeEventListener("abort", abort);
  }
  if (!run) return { skipped: false, status: "failed", errorCode: phaseError ?? "daily_database_unavailable" };
  if (lost) return { skipped: false, runId: run.id, status: "partial", errorCode: "lease_lost" };
  if (controller.signal.aborted && phaseError !== "python_timeout") phaseError ??= "interrupted";
  try {
    return await transaction(async (db) => {
      // Abort/crash accounting is flushed under the still-current lease, never under a successor's token.
      await db.query(
        `UPDATE daily_review_items SET asr_state='queued',finished_at=NULL,error_code='attempt_interrupted'
         WHERE asr_state='running' AND attempt_run_id=$1 AND attempt_token=$2`, [run!.id, leaseToken],
      );
      await db.query(
        `UPDATE ingestion_runs i SET status='failed',completed_at=now(),error_message=$2
         FROM daily_pipeline_runs r WHERE r.id=$1 AND r.discovery_state='running'
         AND i.id=r.ingestion_run_id AND i.status='running'`, [run!.id, INCOMPLETE],
      );
      const { rows: [state] } = await db.query<Run>("SELECT *,local_date::text FROM daily_pipeline_runs WHERE id=$1", [run!.id]);
      const discoveryBad = !["completed"].includes(state.discovery_state);
      const { rows: [counts] } = await db.query<{ queued: number; failed: number }>(
        `SELECT count(*) FILTER(WHERE asr_state='queued')::int AS queued,
         count(*) FILTER(WHERE attempt_run_id=$1 AND asr_state='failed')::int AS failed FROM daily_review_items`, [run!.id],
      );
      const error = discoveryBad ? state.error_code ?? phaseError ?? "discovery_interrupted" : phaseError ?? (counts.failed ? "transcription_failed" : null);
      const status = error || discoveryBad ?
        ((state.discovery_state === "failed" || state.discovery_state === "pending") && !state.new_video_count && !state.asr_attempt_count && !reconciled ? "failed" : "partial") : "completed";
      await db.query(
        `UPDATE daily_pipeline_runs SET status=$3,error_code=$4,
         discovery_state=CASE WHEN discovery_state='running' THEN 'interrupted' ELSE discovery_state END,
         finished_at=now(),updated_at=now() WHERE id=$1 AND lease_token=$2`,
        [run!.id, leaseToken, status, error],
      );
      return { skipped: false, runId: run!.id, status, newVideoCount: state.new_video_count,
        asrAttemptCount: state.asr_attempt_count, queuedCount: counts.queued, errorCode: error } satisfies DailyResult;
    }, true);
  } catch (error) {
    return { skipped: false, runId: run.id, status: "partial", errorCode: error instanceof OwnershipLost ? "lease_lost" : "daily_finalize_failed" };
  }
}
