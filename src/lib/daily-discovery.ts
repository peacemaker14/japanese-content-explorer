import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  upsertVideoWithSources,
  type IngestionClient,
  type IngestionSource,
} from "./ingestion";
import { taxonomy, youtubeIdPattern } from "./taxonomy";
import { YouTubeApiError } from "./youtube/client";
import { normalizeVideo, type NormalizedVideo } from "./youtube/normalize";

interface DiscoveryOptions {
  pool: Pool;
  client: IngestionClient;
  runId: string;
  leaseToken: string;
  localDate: string;
  timezone: string;
  now?: () => Date;
  signal?: AbortSignal;
}
interface DiscoveryResult {
  state: string;
  inserted: number;
  errorCode: string | null;
}

/** Normalization establishes public/embeddable/duration; daily needs explicit rights and audio evidence too. */
export function isDailyEligible(video: NormalizedVideo): boolean {
  return video.madeForKids === false &&
    video.license === "creativeCommon" &&
    video.defaultAudioLanguage !== null &&
    /^ja(?:-|$)/i.test(video.defaultAudioLanguage);
}

/** One discovery lifecycle per date. No API request runs while holding a database connection. */
export async function discoverDaily(options: DiscoveryOptions): Promise<DiscoveryResult> {
  const { pool, client, runId, leaseToken, localDate, timezone, signal } = options;
  const now = options.now ?? (() => new Date());
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  const deadline = now().getTime() + 5 * 60_000;
  const interestIds = new Map<string, number>();
  const ingestionRunId = randomUUID();
  const start = await pool.connect();
  try {
    await start.query("BEGIN");
    const { rows: [run] } = await start.query<{
      discovery_state: string; error_code: string | null;
    }>(
      `SELECT discovery_state,error_code FROM daily_pipeline_runs
       WHERE id=$1 AND lease_token=$2 AND lease_until>now()
         AND local_date=$3::date AND timezone=$4 FOR UPDATE`,
      [runId, leaseToken, localDate, timezone],
    );
    if (!run || run.discovery_state !== "pending") {
      await start.query("COMMIT");
      return { state: run?.discovery_state ?? "interrupted", inserted: 0,
        errorCode: run ? run.error_code : "lease_lost" };
    }
    const { rows } = await start.query<{ id: number; slug: string }>(
      "SELECT id,slug FROM interests WHERE slug=ANY($1::text[])",
      [taxonomy.map((item) => item.slug)],
    );
    for (const row of rows) interestIds.set(row.slug, row.id);
    await start.query("INSERT INTO ingestion_runs(id,kind) VALUES($1,'collect')", [ingestionRunId]);
    const claimed = await start.query(
      `UPDATE daily_pipeline_runs SET discovery_state='running',ingestion_run_id=$3,updated_at=now()
       WHERE id=$1 AND lease_token=$2 AND lease_until>now() AND lease_until>clock_timestamp()`,
      [runId, leaseToken, ingestionRunId],
    );
    if (claimed.rowCount !== 1) {
      await start.query("ROLLBACK");
      return { state: "interrupted", inserted: 0, errorCode: "lease_lost" };
    }
    await start.query("COMMIT");
  } catch (error) {
    await start.query("ROLLBACK");
    throw error;
  } finally {
    start.release();
  }

  const candidates = new Map<string, Map<string, IngestionSource>>();
  const eligible = new Map<string, NormalizedVideo>();
  let queryCount = 0;
  let candidatesCount = 0;
  let duplicateCount = 0;
  let rejectedCount = 0;
  let inspectedCount = 0;
  let errorCode: string | null = null;
  const initialRequests = client.requestCount;
  try {
    if (interestIds.size !== taxonomy.length) throw new YouTubeApiError("taxonomyUnavailable");
    for (const item of taxonomy) {
      for (const query of item.queries) {
        if (signal?.aborted) throw new YouTubeApiError("interrupted");
        if (now().getTime() >= deadline) throw new YouTubeApiError("deadlineExceeded");
        if (formatter.format(now()) !== localDate) throw new YouTubeApiError("localDateChanged");
        queryCount++;
        const result = await client.search({ query, order: "date", videoLicense: "creativeCommon", deadline, signal });
        for (const id of result.ids) {
          if (!youtubeIdPattern.test(id)) throw new YouTubeApiError("invalidSearchResponse");
          candidatesCount++;
          let sources = candidates.get(id);
          if (sources) duplicateCount++;
          else {
            sources = new Map();
            candidates.set(id, sources);
          }
          const key = `${item.slug}:${query}`;
          sources.set(key, { kind: "youtube_query", key, query, interestId: interestIds.get(item.slug)! });
        }
      }
    }
    const ids = [...candidates.keys()];
    const { rows: existing } = await pool.query<{ youtube_id: string }>(
      "SELECT youtube_id FROM videos WHERE youtube_id=ANY($1::text[])", [ids],
    );
    const known = new Set(existing.map((row) => row.youtube_id));
    duplicateCount += known.size;
    const unseen = ids.filter((id) => !known.has(id));
    for (let offset = 0; offset < unseen.length; offset += 50) {
      if (signal?.aborted) throw new YouTubeApiError("interrupted");
      if (now().getTime() >= deadline) throw new YouTubeApiError("deadlineExceeded");
      if (formatter.format(now()) !== localDate) throw new YouTubeApiError("localDateChanged");
      const batch = unseen.slice(offset, offset + 50);
      const raw = await client.videos(batch, { deadline, signal });
      const requested = new Set(batch);
      const accepted = new Map<string, NormalizedVideo>();
      for (const item of raw) {
        const video = normalizeVideo(item);
        if (video && requested.has(video.youtubeId) && isDailyEligible(video)) accepted.set(video.youtubeId, video);
      }
      for (const [id, video] of accepted) eligible.set(id, video);
      inspectedCount += batch.length;
      rejectedCount += batch.length - accepted.size;
    }
  } catch (error) {
    // Only allowlisted codes are persisted. Remote messages and arbitrary client errors stay private.
    const reasons: Record<string, string> = {
      interrupted: "discovery_interrupted", localDateChanged: "local_date_changed",
      deadlineExceeded: "discovery_deadline", taxonomyUnavailable: "taxonomy_unavailable",
      quotaExceeded: "youtube_quota", dailyLimitExceeded: "youtube_quota",
      dailyLimitExceededUnreg: "youtube_quota",
    };
    errorCode = error instanceof YouTubeApiError
      ? reasons[error.reason] ?? "discovery_api_failed" : "discovery_failed";
  }

  const sorted = [...eligible.values()].sort((a, b) =>
    Date.parse(b.publishedAt) - Date.parse(a.publishedAt) ||
    (a.youtubeId < b.youtubeId ? -1 : a.youtubeId > b.youtubeId ? 1 : 0),
  );
  const ordered: NormalizedVideo[] = [];
  const selected = new Set<string>();
  for (let pass = 0; pass < 2; pass++) {
    for (const item of taxonomy) {
      const interestId = interestIds.get(item.slug);
      const video = sorted.find((video) => {
        if (selected.has(video.youtubeId)) return false;
        for (const source of candidates.get(video.youtubeId)!.values())
          if (source.interestId === interestId) return true;
        return false;
      });
      if (video) {
        selected.add(video.youtubeId);
        ordered.push(video);
      }
    }
  }
  for (const video of sorted) if (!selected.has(video.youtubeId)) ordered.push(video);

  const finish = await pool.connect();
  try {
    await finish.query("BEGIN");
    const { rows: [run] } = await finish.query<{ new_video_count: number }>(
      `SELECT new_video_count FROM daily_pipeline_runs
       WHERE id=$1 AND lease_token=$2 AND lease_until>now() AND local_date=$3::date
         AND timezone=$4 AND discovery_state='running' AND ingestion_run_id=$5 FOR UPDATE`,
      [runId, leaseToken, localDate, timezone, ingestionRunId],
    );
    if (!run) {
      await finish.query("COMMIT");
      return { state: "interrupted", inserted: 0, errorCode: "lease_lost" };
    }
    const rolledOver = formatter.format(now()) !== localDate;
    let interrupted = rolledOver || signal?.aborted || errorCode === "discovery_interrupted" || errorCode === "local_date_changed";
    if (rolledOver) errorCode = "local_date_changed";
    else if (signal?.aborted) errorCode = "discovery_interrupted";
    let inserted = 0;
    await finish.query("SAVEPOINT discovery_inserts");
    if (!interrupted) {
      for (const video of ordered) {
        if (inserted >= 10 - run.new_video_count) break;
        const result = await upsertVideoWithSources(finish, ingestionRunId, video,
          [...candidates.get(video.youtubeId)!.values()], "insert_only");
        if (!result) { duplicateCount++; continue; }
        await finish.query(
          `INSERT INTO daily_review_items(video_id,first_run_id,license_status,license_checked_at)
           VALUES($1,$2,'creativeCommon',now())`, [result.videoId, runId],
        );
        inserted++;
      }
    }
    // A conflict wait or insert trigger can cross midnight after the first check.
    if (formatter.format(now()) !== localDate || signal?.aborted) {
      await finish.query("ROLLBACK TO SAVEPOINT discovery_inserts");
      inserted = 0;
      interrupted = true;
      errorCode = formatter.format(now()) !== localDate ? "local_date_changed" : "discovery_interrupted";
    }
    const state = interrupted ? "interrupted" : errorCode ? (inspectedCount > 0 ? "partial" : "failed") : "completed";
    const ingestionStatus = state === "completed" ? "succeeded" : state === "partial" ? "partial" : "failed";
    await finish.query(
      `UPDATE ingestion_runs SET completed_at=now(),status=$2,query_count=$3,request_count=$4,
       candidates_count=$5,inserted_count=$6,duplicate_count=$7,rejected_count=$8,error_message=$9 WHERE id=$1`,
      [ingestionRunId, ingestionStatus, queryCount, client.requestCount - initialRequests,
        candidatesCount, inserted, duplicateCount, rejectedCount,
        interrupted ? "Daily collection interrupted; request counters may be incomplete." :
          errorCode ? `Daily collection failed: ${errorCode}.` : null],
    );
    const fenced = await finish.query(
      `UPDATE daily_pipeline_runs SET discovery_state=$3,new_video_count=new_video_count+$4,
       error_code=$5,updated_at=now() WHERE id=$1 AND lease_token=$2 AND lease_until>now()
       AND lease_until>clock_timestamp()`,
      [runId, leaseToken, state, inserted, errorCode],
    );
    // now() is transaction-stable: also fence expiry reached during a lock wait.
    if (fenced.rowCount !== 1) {
      await finish.query("ROLLBACK");
      return { state: "interrupted", inserted: 0, errorCode: "lease_lost" };
    }
    await finish.query("COMMIT");
    return { state, inserted, errorCode };
  } catch (error) {
    await finish.query("ROLLBACK");
    throw error;
  } finally {
    finish.release();
  }
}
