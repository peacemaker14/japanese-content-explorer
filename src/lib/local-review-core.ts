import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rmdir, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { z } from "zod";
import { applyCuration, validateCuration, type CurationDecision, type CurationStatus } from "./curation";
import type { DailyConfig } from "./daily-config";
import { DAILY_HELPER_MS, superviseDailyWorker } from "./daily-process";
import type { ReviewItem, ReviewPage, ReviewRunSummary } from "./local-review-types";
import { youtubeIdPattern } from "./taxonomy";

const PAGE_SIZE = 20;
const statusSchema = z.enum(["candidate", "published", "hidden"]);
const timestampPattern = /^(\d{4})-(\d{2})-(\d{2}) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?[+-](?:0\d|1[0-5])(?::[0-5]\d(?::[0-5]\d)?)?$/;
function validTimestamp(value: string): boolean {
  const match = timestampPattern.exec(value);
  if (!match) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}
const cursorSchema = z.object({
  enqueuedAt: z.string().max(80).refine(validTimestamp),
  youtubeId: z.string().regex(youtubeIdPattern),
}).strict();
function decodeCursor(cursor: string | null): z.infer<typeof cursorSchema> | null {
  if (cursor === null) return null;
  try {
    if (!cursor || cursor.length > 300 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw 0;
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw 0;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value = cursorSchema.parse(JSON.parse(text));
    if (JSON.stringify(value) !== text) throw 0;
    return value;
  } catch { throw new Error("Invalid review cursor."); }
}
function encodeCursor(item: ReviewItem): string {
  return Buffer.from(JSON.stringify({ enqueuedAt: item.enqueuedAt, youtubeId: item.youtubeId })).toString("base64url");
}

// Match curation's reviewed manual memberships and unreviewed query suggestions.
// Explicit columns keep private paths, credentials and transcript bodies out of queue DTOs.
const itemProjection = `v.youtube_id AS "youtubeId", v.status,
  COALESCE((SELECT json_agg(i.slug ORDER BY i.slug) FROM video_interests vi JOIN interests i ON i.id=vi.interest_id WHERE vi.video_id=v.id AND vi.reviewed=true AND vi.source='manual'), '[]'::json) AS interests,
  COALESCE((SELECT json_agg(i.slug || '/' || s.slug ORDER BY i.slug,s.slug) FROM video_subtopics vs JOIN subtopics s ON s.id=vs.subtopic_id JOIN interests i ON i.id=s.interest_id WHERE vs.video_id=v.id), '[]'::json) AS subtopics,
  v.format, v.difficulty, v.language_status AS "languageStatus", COALESCE(v.review_note,'') AS "reviewNote",
  v.reviewed_at::text AS "reviewedAt", q.enqueued_at::text AS "enqueuedAt", q.asr_state AS "asrState",
  q.error_code AS "errorCode", q.artifact_sha256 AS "artifactSha256", q.model, q.model_revision AS "modelRevision",
  q.license_status AS "licenseStatus", q.license_checked_at::text AS "licenseCheckedAt",
  EXISTS(SELECT 1 FROM transcripts t WHERE t.video_id=v.id AND t.visibility='public' AND t.sharing_permission='granted') AS "hasSharedTranscript",
  json_build_object('title',v.title,'channel',v.channel_title,'watchUrl','https://www.youtube.com/watch?v=' || v.youtube_id,
    'thumbnailUrl',v.thumbnail_url,'durationSeconds',v.duration_seconds,'defaultAudioLanguage',v.default_audio_language,
    'madeForKids',v.made_for_kids,'embeddable',v.embeddable,'metadataUpdatedAt',v.metadata_updated_at::text,
    'querySuggestions',COALESCE((SELECT json_agg(i.slug ORDER BY i.slug) FROM video_interests vi JOIN interests i ON i.id=vi.interest_id WHERE vi.video_id=v.id AND vi.reviewed=false AND vi.source='query'),'[]'::json)) AS context`;

export async function listReviewItems(state: CurationStatus, cursor: string | null, pool: Pool): Promise<ReviewPage> {
  if (!statusSchema.safeParse(state).success) throw new Error("Invalid review state.");
  const after = decodeCursor(cursor);
  const result = await pool.query<ReviewItem>(
    `SELECT ${itemProjection} FROM daily_review_items q JOIN videos v ON v.id=q.video_id
     WHERE v.status=$1 ${after ? "AND (q.enqueued_at,v.youtube_id)>($2::timestamptz,$3::text)" : ""}
     ORDER BY q.enqueued_at,v.youtube_id LIMIT 21`,
    after ? [state, after.enqueuedAt, after.youtubeId] : [state],
  );
  const items = result.rows.slice(0, PAGE_SIZE);
  return { items, nextCursor: result.rows.length > PAGE_SIZE ? encodeCursor(items[PAGE_SIZE - 1]) : null };
}

export async function getReviewItem(youtubeId: string, pool: Pool): Promise<ReviewItem | null> {
  if (!youtubeIdPattern.test(youtubeId)) return null;
  const result = await pool.query<ReviewItem>(
    `SELECT ${itemProjection} FROM daily_review_items q JOIN videos v ON v.id=q.video_id WHERE v.youtube_id=$1`,
    [youtubeId],
  );
  return result.rows[0] ?? null;
}

export async function getLastReviewRun(pool: Pool): Promise<ReviewRunSummary | null> {
  const result = await pool.query<ReviewRunSummary>(
    `SELECT local_date::text AS "localDate", timezone, status, discovery_state AS "discoveryState",
     new_video_count AS "newVideoCount", asr_attempt_count AS "asrAttemptCount", error_code AS "errorCode"
     FROM daily_pipeline_runs ORDER BY local_date DESC,started_at DESC,id DESC LIMIT 1`,
  );
  return result.rows[0] ?? null;
}

/** Deferral is navigation only: no publication, transcript or queue mutation. */
export async function deferReview(youtubeId: string, pool: Pool): Promise<string | null> {
  if (!youtubeIdPattern.test(youtubeId)) throw new Error("Invalid review item.");
  const result = await pool.query<{ youtube_id: string }>(
    `SELECT v.youtube_id FROM daily_review_items q JOIN videos v ON v.id=q.video_id
     WHERE v.status='candidate' AND v.youtube_id<>$1 ORDER BY q.enqueued_at,v.youtube_id LIMIT 1`, [youtubeId],
  );
  return result.rows[0]?.youtube_id ?? null;
}

export async function decideReview(input: {
  decision: CurationDecision; expectedReviewedAt: string | null; observedJapanese: boolean;
}, pool: Pool): Promise<void> {
  const [decision] = validateCuration([input.decision]);
  if (decision.languageStatus === "verified_ja" && input.observedJapanese !== true)
    throw new Error("Confirm your own observation of Japanese speech or text before verifying Japanese.");
  if (input.expectedReviewedAt !== null && typeof input.expectedReviewedAt !== "string")
    throw new Error("Refresh required: the original review timestamp is missing.");
  if (!await getReviewItem(decision.youtubeId, pool)) throw new Error("Refresh required: this review item is no longer available.");
  await applyCuration([decision], pool, { expectedReviewedAt: { [decision.youtubeId]: input.expectedReviewedAt } });
}

interface RetrySnapshot {
  id: number; status: CurationStatus; reviewedAt: string | null; asrState: string; queueSnapshot: string;
}
const retryProjection = `v.id,v.status,v.reviewed_at::text AS "reviewedAt",q.asr_state AS "asrState",to_jsonb(q)::text AS "queueSnapshot"`;
const retryUnavailable = "Refresh required: this item cannot be retried.";

/** Create only this job's private run directory; never chmod or follow owner-provided symlinks. */
async function retryManifest(config: DailyConfig, youtubeId: string, status: CurationStatus): Promise<string> {
  const root = path.resolve(config.repo, ".local/daily/runs");
  let directory = path.parse(root).root;
  for (const part of root.slice(directory.length).split(path.sep)) {
    directory = path.join(directory, part);
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe_retry_directory");
    if (directory === root && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))
      throw new Error("unsafe_retry_directory");
  }
  if (await realpath(root) !== root) throw new Error("unsafe_retry_directory");
  const runDirectory = path.join(root, randomUUID());
  await mkdir(runDirectory, { mode: 0o700 });
  const manifest = path.join(runDirectory, `manifest-${randomUUID()}.json`);
  try {
    const file = await open(manifest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(JSON.stringify([{ youtubeId, status }])); }
    finally { await file.close(); }
    return manifest;
  } catch (error) {
    await unlink(manifest).catch(() => {});
    await rmdir(runDirectory).catch(() => {});
    throw error;
  }
}

/** Explicit retry only queues the next daily run; it never starts inference or changes publication. */
export async function retryReview(youtubeId: string, config: DailyConfig, pool: Pool): Promise<void> {
  if (!youtubeIdPattern.test(youtubeId)) throw new Error(retryUnavailable);
  const { rows: [snapshot] } = await pool.query<RetrySnapshot>(
    `SELECT ${retryProjection} FROM daily_review_items q JOIN videos v ON v.id=q.video_id WHERE v.youtube_id=$1`, [youtubeId],
  );
  if (!snapshot || !["candidate", "published"].includes(snapshot.status) || snapshot.asrState === "running")
    throw new Error(retryUnavailable);
  let manifest: string | undefined;
  try {
    manifest = await retryManifest(config, youtubeId, snapshot.status);
    // Reuse the exact daily.ts supervisor/helper: no executable import, Python direct spawn, or daily accounting.
    const result = await superviseDailyWorker({
      repo: config.repo, entrypoint: path.join(config.repo, "scripts/daily.ts"),
      tsxLoader: pathToFileURL(createRequire(path.join(config.repo, "package.json")).resolve("tsx")).href,
      args: ["--asr-helper", "quarantine-invalid", "--manifest", manifest, "--only", youtubeId],
      limitMs: DAILY_HELPER_MS, loadEnvironment: async () => config.childEnv,
    });
    const component = z.enum([`${youtubeId}.json`, `${youtubeId}.vtt`]);
    const parsed = z.object({
      mode: z.literal("quarantine"), videoId: z.literal(youtubeId),
      status: z.enum(["quarantined", "missing", "valid"]),
      moved: z.array(component).max(2), missing: z.array(component).max(2),
    }).strict().safeParse(result.output);
    if (result.errorCode || result.exitCode !== 0 || !parsed.success)
      throw new Error("Retry could not finish. Check the local worker status and try again; nothing was requeued.");
    const { moved, missing, status } = parsed.data;
    if (new Set([...moved, ...missing]).size !== moved.length + missing.length ||
        (status === "valid" && (moved.length || missing.length)) ||
        (status === "missing" && (moved.length || missing.length !== 2)) ||
        (status === "quarantined" && (moved.length === 0 || moved.length + missing.length !== 2)))
      throw new Error("Retry returned an invalid result; nothing was requeued.");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Retry ")) throw error;
    throw new Error("Retry could not finish. Check local configuration and private directory permissions; nothing was requeued.");
  } finally {
    if (manifest) {
      await unlink(manifest).catch(() => {});
      await rmdir(path.dirname(manifest)).catch(() => {});
    }
  }
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    // Same lock order as curation/daily result writes. No connection is held during Python work.
    const { rows: [video] } = await db.query<{ status: CurationStatus; reviewedAt: string | null }>(
      `SELECT status,reviewed_at::text AS "reviewedAt" FROM videos WHERE id=$1 FOR UPDATE`, [snapshot.id],
    );
    const { rows: [queue] } = await db.query<{ queueSnapshot: string }>(
      `SELECT to_jsonb(q)::text AS "queueSnapshot" FROM daily_review_items q WHERE video_id=$1 FOR UPDATE`, [snapshot.id],
    );
    if (!video || !queue || video.status !== snapshot.status || video.reviewedAt !== snapshot.reviewedAt ||
        queue.queueSnapshot !== snapshot.queueSnapshot) throw new Error(retryUnavailable);
    await db.query(
      `UPDATE daily_review_items SET asr_state='queued',attempt_run_id=NULL,attempt_token=$2,
       attempted_at=NULL,finished_at=NULL,error_code=NULL,artifact_sha256=NULL,model=NULL,model_revision=NULL WHERE video_id=$1`,
      [snapshot.id, randomUUID()],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    if (error instanceof Error && error.message === retryUnavailable) throw error;
    throw new Error("Retry acknowledgment failed. Refresh and retry; completed quarantine can be recovered safely.");
  } finally { db.release(); }
}
