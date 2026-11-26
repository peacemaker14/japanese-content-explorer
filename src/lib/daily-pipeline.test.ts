import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { hasTestDatabase, withTestDatabase } from "../../tests/database";
import type { DailyConfig } from "./daily-config";
import { runDaily } from "./daily-pipeline";
import type { DailyOptions, DailyProcess, PythonOutcome } from "./daily-types";
import type { IngestionClient } from "./ingestion";
import { YouTubeApiError } from "./youtube/client";

const MODEL = "mlx-community/whisper-large-v3-turbo";
const REVISION = "a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb";
const today = () => new Date(2026, 10, 4, 12);
const timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const evidence = { artifactSha256: "a".repeat(64), model: MODEL, modelRevision: REVISION, noSpeech: false };
function raw(id: string) {
  return {
    id,
    snippet: { title: "Source title", description: "Official metadata", channelId: "UCtest", channelTitle: "Creator",
      publishedAt: "2026-10-01T00:00:00Z", defaultAudioLanguage: "ja-JP" },
    status: { privacyStatus: "public", embeddable: true, madeForKids: false, license: "creativeCommon" },
    contentDetails: { duration: "PT10M" },
  };
}
function officialClient(discovery: string[] = []): IngestionClient {
  return {
    requestCount: 0,
    async search() { this.requestCount++; return { ids: discovery }; },
    async videos(ids) { this.requestCount++; return ids.map(raw); },
  };
}
interface Invocation { args: readonly string[]; limit: number; ids: string[]; signal?: AbortSignal }
interface ChildControls {
  cache?: Record<string, "valid" | "no_speech" | "invalid">;
  check?: () => Promise<PythonOutcome>;
  infer?: (invocation: Invocation) => Promise<PythonOutcome>;
  inspect?: (invocation: Invocation) => Promise<PythonOutcome>;
}
async function successfulReport(invocation: Invocation, noSpeech = false) {
  const reportFile = invocation.args[invocation.args.indexOf("--report") + 1];
  const status = noSpeech ? "no_speech_detected" : "completed";
  await writeFile(reportFile, JSON.stringify({
    startedAt: "2026-11-04T00:00:00Z", finishedAt: "2026-11-04T00:01:00Z", total: 1,
    model: MODEL, modelRevision: REVISION, machineGenerated: true,
    results: { [invocation.ids[0]]: { ...evidence, noSpeech, status } }, counts: { [status]: 1 },
  }), { mode: 0o600 });
  return { code: 0, data: { mode: "transcribe", counts: { [status]: 1 } }, errorCode: null };
}
function controlledPython(controls: ChildControls = {}) {
  const calls: Invocation[] = [];
  const process: DailyProcess = {
    async invoke(args, limit, signal) {
      const input = args.includes("--manifest") ? JSON.parse(await readFile(args[args.indexOf("--manifest") + 1], "utf8")) as { youtubeId: string; status: string }[] : [];
      const invocation = { args, limit, ids: input.map((item) => item.youtubeId), signal };
      calls.push(invocation);
      if (args.includes("--inspect")) {
        if (controls.inspect) return controls.inspect(invocation);
        const results = Object.fromEntries(invocation.ids.map((id) => {
          const cached = controls.cache?.[id];
          return [id, cached === "invalid" ? { status: "invalid", errorCode: "invalid_artifact" } :
            cached ? { ...evidence, status: "valid", noSpeech: cached === "no_speech" } : { status: "missing" }];
        }));
        return { code: Object.values(results).some((item) => item.status === "invalid") ? 2 : 0,
          data: { mode: "inspect", results }, errorCode: null };
      }
      if (args.includes("--check")) return controls.check ? controls.check() :
        { code: 0, data: { mode: "check", ok: true, model: MODEL, modelRevision: REVISION }, errorCode: null };
      return controls.infer ? controls.infer(invocation) : successfulReport(invocation);
    },
  };
  return { process, calls };
}
async function seedRun(pool: Pool, date = "2026-11-04", state = "completed", attempts = 0) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO daily_pipeline_runs(id,local_date,timezone,status,discovery_state,asr_attempt_count,finished_at)
     VALUES($1,$2,$3,$4,$5,$6,now())`, [id, date, timezone, state === "pending" ? "failed" : "completed", state, attempts],
  );
  return id;
}
async function enqueue(pool: Pool, runId: string, index: number, status = "candidate", state = "queued") {
  const youtubeId = `q${String(index).padStart(10, "0")}`;
  const { rows: [video] } = await pool.query<{ id: number }>(
    `INSERT INTO videos(youtube_id,title,description,channel_id,channel_title,published_at,duration_seconds,embeddable,status)
     VALUES($1,'Owner title','Original metadata','UCtest','Creator',now(),600,true,$2) RETURNING id`, [youtubeId, status],
  );
  await pool.query("INSERT INTO daily_review_items(video_id,first_run_id,asr_state) VALUES($1,$2,$3)", [video.id, runId, state]);
  return { id: video.id, youtubeId };
}
async function harness(pool: Pool, work: (options: DailyOptions, root: string) => Promise<void>, controls: ChildControls = {}, client = officialClient()) {
  const root = await mkdtemp(path.join(os.tmpdir(), "yorimichi-daily-test-"));
  const config: DailyConfig = {
    repo: root, configFile: path.join(root, "daily.env"), databaseEnv: path.join(root, "database.env"),
    databaseUrl: "postgresql://test.invalid/test", youtubeApiKey: "isolated-test", siteUrl: "http://127.0.0.1:4318",
    python: "/not-launched/python", outputDir: path.join(root, "artifacts"), environment: "test", childEnv: { NODE_ENV: "test" },
  };
  try { await work({ pool, client, config, process: controlledPython(controls).process, now: today }, root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

// Real migrated, randomly isolated PostgreSQL; only clocks, official responses and child boundaries are controlled.
describe.skipIf(!hasTestDatabase)("daily pipeline isolated orchestration", () => {
  it("discovers and transcribes no more than ten, preserves private publication, and never repeats today's batch", async () => {
    await withTestDatabase(async (pool) => {
      const ids = Array.from({ length: 17 }, (_, index) => `v${String(index).padStart(10, "0")}`);
      const client = officialClient(ids);
      const search = vi.spyOn(client, "search");
      const child = controlledPython();
      await harness(pool, async (options) => {
        options.process = child.process;
        const first = await runDaily(options);
        expect(first).toMatchObject({ skipped: false, status: "completed", newVideoCount: 10, asrAttemptCount: 10, queuedCount: 0, errorCode: null });
        expect(await runDaily(options)).toMatchObject({ skipped: true, runId: first.runId, newVideoCount: 10, asrAttemptCount: 10 });
        expect(search).toHaveBeenCalledTimes(10);
        expect((await pool.query("SELECT count(*)::int AS n FROM daily_review_items WHERE asr_state='ready'")).rows[0].n).toBe(10);
        expect((await pool.query("SELECT DISTINCT status,difficulty,language_status FROM videos")).rows).toEqual([
          { status: "candidate", difficulty: "unassessed", language_status: "likely_ja" },
        ]);
        expect((await pool.query("SELECT count(*)::int AS n FROM transcripts")).rows[0].n).toBe(0);
        expect((await pool.query("SELECT count(*)::int AS n FROM videos WHERE status='published'")).rows[0].n).toBe(0);
        const inference = child.calls.filter((call) => call.args.includes("--report"));
        expect(inference).toHaveLength(10);
        const reports = inference.map((call) => call.args[call.args.indexOf("--report") + 1]);
        expect(new Set(reports).size).toBe(10);
        for (const call of child.calls) {
          expect(call.limit).toBe(call.args.includes("--report") ? 30 * 60_000 : 60_000);
          if (call.args.includes("--manifest")) {
            const manifest = call.args[call.args.indexOf("--manifest") + 1];
            expect((await lstat(manifest)).mode & 0o777).toBe(0o600);
            expect((await lstat(path.dirname(manifest))).mode & 0o777).toBe(0o700);
            expect(JSON.parse(await readFile(manifest, "utf8")).every((item: { status: string }) => item.status === "candidate")).toBe(true);
          }
        }
        expect((await pool.query("SELECT lease_token,lease_until,status FROM daily_pipeline_runs")).rows[0]).toEqual({ lease_token: null, lease_until: null, status: "completed" });
      }, {}, client);
    });
  });

  it("respects remaining slots while inspecting oldest backlog in chunks of at most ten", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool, "2026-11-04", "completed", 9);
      for (let i = 13; i >= 0; i--) {
        const item = await enqueue(pool, run, i);
        await pool.query("UPDATE daily_review_items SET enqueued_at='2026-11-01'::timestamptz WHERE video_id=$1", [item.id]);
      }
      const child = controlledPython();
      await harness(pool, async (options) => {
        const result = await runDaily({ ...options, process: child.process });
        expect(result).toMatchObject({ status: "completed", asrAttemptCount: 10, queuedCount: 13 });
        expect(child.calls.filter((call) => call.args.includes("--inspect")).map((call) => call.ids.length)).toEqual([10, 4]);
        expect(child.calls.find((call) => call.args.includes("--report"))?.ids).toEqual(["q0000000000"]);
        expect((await pool.query("SELECT count(*)::int AS n FROM daily_review_items WHERE asr_state='ready'")).rows[0].n).toBe(1);
      });
    });
  });

  it("excludes concurrent invocations and cross-date active leases before any new discovery", async () => {
    await withTestDatabase(async (pool) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const client = officialClient();
      client.search = async () => { client.requestCount++; entered.resolve(); await release.promise; return { ids: [] }; };
      await harness(pool, async (options) => {
        const first = runDaily(options);
        await entered.promise;
        expect(await runDaily(options)).toMatchObject({ skipped: true, errorCode: "active_lease" });
        release.resolve();
        expect(await first).toMatchObject({ status: "completed", newVideoCount: 0 });
        expect((await pool.query("SELECT count(*)::int AS n FROM daily_pipeline_runs")).rows[0].n).toBe(1);
        await pool.query("UPDATE daily_pipeline_runs SET local_date='2026-11-03',lease_token=$1,lease_until=now()+interval '120 seconds'", [randomUUID()]);
        const before = client.requestCount;
        expect(await runDaily(options)).toMatchObject({ skipped: true, errorCode: "active_lease" });
        expect(client.requestCount).toBe(before);
        expect((await pool.query("SELECT local_date::text FROM daily_pipeline_runs")).rows).toEqual([{ local_date: "2026-11-03" }]);
      }, {}, client);
    });
  });

  it.each([
    { hour: 8, history: null, due: false },
    { hour: 8, history: "2026-11-03", due: false },
    { hour: 8, history: "2026-11-02", due: true },
    { hour: 9, history: null, due: true },
    { hour: 12, history: "2026-11-03", due: true },
  ])("applies local 09:00 history/catch-up gating: $hour, $history", async ({ hour, history, due }) => {
    await withTestDatabase(async (pool) => {
      if (history) await seedRun(pool, history);
      await harness(pool, async (options) => {
        const result = await runDaily({ ...options, scheduled: true, now: () => new Date(2026, 10, 4, hour) });
        expect(result.skipped).toBe(!due);
        const rows = (await pool.query("SELECT local_date::text,timezone FROM daily_pipeline_runs ORDER BY local_date")).rows;
        expect(rows.some((row) => row.local_date === "2026-11-04")).toBe(due);
        if (due) expect(rows.at(-1).timezone).toBe(timezone);
      });
    });
  });

  it("skips a completed scheduled date but permits manual queued work without resetting discovery/counters", async () => {
    await withTestDatabase(async (pool) => {
      const id = await seedRun(pool, "2026-11-04", "completed", 3);
      await enqueue(pool, id, 0);
      await pool.query("UPDATE daily_pipeline_runs SET new_video_count=7 WHERE id=$1", [id]);
      const client = officialClient();
      const search = vi.spyOn(client, "search");
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, scheduled: true })).toMatchObject({ skipped: true, asrAttemptCount: 3, newVideoCount: 7 });
        expect(await runDaily(options)).toMatchObject({ skipped: false, status: "completed", asrAttemptCount: 4, newVideoCount: 7 });
        expect(search).not.toHaveBeenCalled();
      }, {}, client);
    });
  });

  it("recovers only expired-owner running reservations and incomplete discovery, preserving durable counters", async () => {
    await withTestDatabase(async (pool) => {
      const old = await seedRun(pool, "2026-11-03", "running", 2);
      const token = randomUUID();
      const ingestion = randomUUID();
      await pool.query("INSERT INTO ingestion_runs(id,kind,query_count,request_count) VALUES($1,'collect',3,4)", [ingestion]);
      await pool.query("UPDATE daily_pipeline_runs SET lease_token=$2,lease_until=now()-interval '1 second',ingestion_run_id=$3 WHERE id=$1", [old, token, ingestion]);
      const recover = await enqueue(pool, old, 0, "candidate", "running");
      const newerRetry = await enqueue(pool, old, 1, "candidate", "running");
      const terminal = await enqueue(pool, old, 2, "candidate", "failed");
      await pool.query("UPDATE daily_review_items SET attempt_run_id=$1,attempt_token=$2 WHERE video_id=ANY($3::int[])", [old, token, [recover.id, terminal.id]]);
      const nextToken = randomUUID();
      await pool.query("UPDATE daily_review_items SET attempt_run_id=$1,attempt_token=$2 WHERE video_id=$3", [old, nextToken, newerRetry.id]);
      await harness(pool, async (options) => {
        expect(await runDaily(options)).toMatchObject({ status: "completed", asrAttemptCount: 0 });
        expect((await pool.query("SELECT asr_state,artifact_sha256 FROM daily_review_items WHERE video_id=$1", [recover.id])).rows[0]).toEqual({ asr_state: "ready", artifact_sha256: evidence.artifactSha256 });
        expect((await pool.query("SELECT asr_state,attempt_token FROM daily_review_items WHERE video_id=$1", [newerRetry.id])).rows[0]).toEqual({ asr_state: "running", attempt_token: nextToken });
        expect((await pool.query("SELECT asr_state FROM daily_review_items WHERE video_id=$1", [terminal.id])).rows[0].asr_state).toBe("failed");
        expect((await pool.query("SELECT discovery_state,asr_attempt_count,lease_token FROM daily_pipeline_runs WHERE id=$1", [old])).rows[0]).toEqual({ discovery_state: "interrupted", asr_attempt_count: 2, lease_token: null });
        expect((await pool.query("SELECT status,query_count,request_count,error_message FROM ingestion_runs WHERE id=$1", [ingestion])).rows[0]).toEqual({
          status: "failed", query_count: 3, request_count: 4, error_message: "Daily collection interrupted; request counters may be incomplete.",
        });
      }, { cache: { [recover.youtubeId]: "valid" } });
    });
  });

  it("never rewrites a committed discovery summary during expired-owner recovery", async () => {
    await withTestDatabase(async (pool) => {
      const old = await seedRun(pool, "2026-11-03", "partial", 10);
      const ingestion = randomUUID();
      await pool.query("INSERT INTO ingestion_runs(id,kind,status,query_count,request_count,inserted_count,completed_at,error_message) VALUES($1,'collect','partial',10,12,6,now(),'Committed partial')", [ingestion]);
      await pool.query("UPDATE daily_pipeline_runs SET status='running',lease_token=$2,lease_until=now()-interval '1 second',ingestion_run_id=$3,error_code='youtube_quota',new_video_count=6 WHERE id=$1", [old, randomUUID(), ingestion]);
      const before = (await pool.query("SELECT * FROM ingestion_runs WHERE id=$1", [ingestion])).rows[0];
      await harness(pool, async (options) => {
        expect(await runDaily(options)).toMatchObject({ status: "completed" });
        expect((await pool.query("SELECT * FROM ingestion_runs WHERE id=$1", [ingestion])).rows[0]).toEqual(before);
        expect((await pool.query("SELECT discovery_state,error_code,asr_attempt_count FROM daily_pipeline_runs WHERE id=$1", [old])).rows[0]).toEqual({ discovery_state: "partial", error_code: "youtube_quota", asr_attempt_count: 10 });
      });
    });
  });

  it("rolls back a crashed atomic discovery commit, finalizes its incomplete ingestion, and still handles backlog", async () => {
    await withTestDatabase(async (pool) => {
      const old = await seedRun(pool, "2026-11-03");
      const backlog = await enqueue(pool, old, 0);
      await pool.query(`CREATE FUNCTION reject_new_daily_queue() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'simulated commit crash'; END $$`);
      await pool.query("CREATE TRIGGER reject_new_daily_queue BEFORE INSERT ON daily_review_items FOR EACH ROW EXECUTE FUNCTION reject_new_daily_queue()");
      await harness(pool, async (options) => {
        const result = await runDaily(options);
        expect(result).toMatchObject({ status: "partial", newVideoCount: 0, asrAttemptCount: 0, errorCode: "discovery_failed" });
        expect((await pool.query("SELECT youtube_id FROM videos")).rows).toEqual([{ youtube_id: backlog.youtubeId }]);
        expect((await pool.query("SELECT asr_state FROM daily_review_items")).rows[0].asr_state).toBe("ready");
        expect((await pool.query("SELECT status,error_message,request_count FROM ingestion_runs")).rows).toEqual([{
          status: "failed", error_message: "Daily collection interrupted; request counters may be incomplete.", request_count: 0,
        }]);
        expect((await pool.query("SELECT discovery_state FROM daily_pipeline_runs WHERE id=$1", [result.runId])).rows[0].discovery_state).toBe("interrupted");
      }, { cache: { [backlog.youtubeId]: "valid" } }, officialClient(["newvideo001"]));
    });
  });

  it("retains discovery failure despite successful backlog inference and never retries that discovery", async () => {
    await withTestDatabase(async (pool) => {
      const old = await seedRun(pool, "2026-11-03");
      await enqueue(pool, old, 0);
      const client = officialClient();
      const search = vi.spyOn(client, "search").mockRejectedValue(new YouTubeApiError("quotaExceeded"));
      await harness(pool, async (options) => {
        const result = await runDaily(options);
        expect(result).toMatchObject({ status: "partial", asrAttemptCount: 1, newVideoCount: 0, errorCode: "youtube_quota" });
        expect((await pool.query("SELECT asr_state FROM daily_review_items")).rows[0].asr_state).toBe("ready");
        expect(await runDaily(options)).toMatchObject({ skipped: true, errorCode: "youtube_quota" });
        expect(search).toHaveBeenCalledTimes(1);
      }, {}, client);
    });
  });

  it("reconciles valid speech/no-speech cache without checking runtime or consuming an attempt", async () => {
    await withTestDatabase(async (pool) => {
      const id = await seedRun(pool);
      const speech = await enqueue(pool, id, 0, "published");
      const silence = await enqueue(pool, id, 1);
      const before = (await pool.query("SELECT * FROM videos ORDER BY id")).rows;
      const check = vi.fn(async (): Promise<PythonOutcome> => { throw new Error("MLX is unavailable and must not be touched"); });
      const child = controlledPython({ cache: { [speech.youtubeId]: "valid", [silence.youtubeId]: "no_speech" }, check });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ status: "completed", asrAttemptCount: 0, queuedCount: 0 });
        expect(check).not.toHaveBeenCalled();
        expect((await pool.query("SELECT asr_state,model,model_revision FROM daily_review_items ORDER BY video_id")).rows).toEqual([
          { asr_state: "ready", model: MODEL, model_revision: REVISION }, { asr_state: "no_speech", model: MODEL, model_revision: REVISION },
        ]);
        expect((await pool.query("SELECT * FROM videos ORDER BY id")).rows).toEqual(before);
        expect((await pool.query("SELECT count(*)::int AS n FROM transcripts")).rows[0].n).toBe(0);
      });
    });
  });

  it("fails invalid cache terminally and requires explicit owner Retry rather than hidden daily retries", async () => {
    await withTestDatabase(async (pool) => {
      const id = await seedRun(pool);
      const item = await enqueue(pool, id, 0);
      const child = controlledPython({ cache: { [item.youtubeId]: "invalid" } });
      await harness(pool, async (options) => {
        options.process = child.process;
        expect(await runDaily(options)).toMatchObject({ status: "partial", asrAttemptCount: 0, errorCode: "invalid_artifact" });
        expect((await pool.query("SELECT asr_state,error_code FROM daily_review_items")).rows[0]).toEqual({ asr_state: "failed", error_code: "invalid_artifact" });
        expect(await runDaily(options)).toMatchObject({ skipped: true });
        expect(child.calls).toHaveLength(1);
      });
    });
  });

  it("blocks only unfinished inference prerequisites while continuing cache reconciliation, then resumes without rediscovery", async () => {
    await withTestDatabase(async (pool) => {
      const id = await seedRun(pool);
      const queued = await enqueue(pool, id, 0);
      for (let i = 1; i < 11; i++) await enqueue(pool, id, i);
      const cache = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`q${String(i + 1).padStart(10, "0")}`, "valid" as const]));
      let available = false;
      const child = controlledPython({ cache, check: async () => available ?
        { code: 0, data: { mode: "check", ok: true, model: MODEL, modelRevision: REVISION }, errorCode: null } :
        { code: 3, data: { mode: "check", ok: false, errorCode: "runtime_or_cache_missing" }, errorCode: null } });
      const client = officialClient();
      const search = vi.spyOn(client, "search");
      await harness(pool, async (options) => {
        options.process = child.process;
        expect(await runDaily(options)).toMatchObject({ status: "partial", asrAttemptCount: 0, queuedCount: 1, errorCode: "runtime_or_cache_missing" });
        expect((await pool.query("SELECT asr_state,error_code FROM daily_review_items WHERE video_id=$1", [queued.id])).rows[0]).toEqual({ asr_state: "queued", error_code: "runtime_or_cache_missing" });
        expect((await pool.query("SELECT count(*)::int AS n FROM daily_review_items WHERE asr_state='ready'")).rows[0].n).toBe(10);
        available = true;
        expect(await runDaily(options)).toMatchObject({ status: "completed", asrAttemptCount: 1, queuedCount: 0, errorCode: null });
        expect(search).not.toHaveBeenCalled();
      }, {}, client);
    });
  });

  it("revalidates official eligibility and skips hidden/deleted/ineligible entries without inference or resurrection", async () => {
    await withTestDatabase(async (pool) => {
      const id = await seedRun(pool);
      const hidden = await enqueue(pool, id, 0, "hidden");
      const changed = await enqueue(pool, id, 1);
      const deleted = await enqueue(pool, id, 2);
      const child = controlledPython();
      const client = officialClient();
      const videos = vi.spyOn(client, "videos").mockImplementation(async (ids) => {
        await pool.query("DELETE FROM videos WHERE id=$1", [deleted.id]);
        return ids.map((value) => ({ ...raw(value), status: { ...raw(value).status, license: "youtube" } }));
      });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ status: "completed", asrAttemptCount: 0 });
        expect(videos.mock.calls[0][0]).toEqual([changed.youtubeId, deleted.youtubeId]);
        expect(child.calls).toHaveLength(0);
        expect((await pool.query("SELECT video_id,asr_state,license_status FROM daily_review_items ORDER BY video_id")).rows).toEqual([
          { video_id: hidden.id, asr_state: "skipped", license_status: null }, { video_id: changed.id, asr_state: "skipped", license_status: null },
        ]);
      }, {}, client);
    });
  });

  it("leaves old license snapshots untrusted after API failure, without downloading or false completion", async () => {
    await withTestDatabase(async (pool) => {
      const id = await seedRun(pool);
      await enqueue(pool, id, 0);
      await pool.query("UPDATE daily_review_items SET license_status='creativeCommon',license_checked_at=now()");
      const client = officialClient();
      client.videos = async () => { throw new Error("https://private.invalid/?key=not-for-logs"); };
      const child = controlledPython();
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ status: "partial", asrAttemptCount: 0, queuedCount: 1, errorCode: "asr_metadata_failed" });
        expect(child.calls).toHaveLength(0);
        expect((await pool.query("SELECT asr_state FROM daily_review_items")).rows[0].asr_state).toBe("queued");
      }, {}, client);
    });
  });

  it("treats inspection lock contention as a visible block without spending an attempt", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      const child = controlledPython({ inspect: async () => ({ code: 6, data: { status: "locked" }, errorCode: null }) });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ status: "partial", asrAttemptCount: 0, queuedCount: 1, errorCode: "asr_locked" });
        expect(child.calls).toHaveLength(1);
        expect((await pool.query("SELECT asr_state FROM daily_review_items")).rows[0].asr_state).toBe("queued");
      });
    });
  });

  it("persists successful inference no-speech separately with exact provenance and no public text", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      const child = controlledPython({ infer: async (invocation) => successfulReport(invocation, true) });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ status: "completed", asrAttemptCount: 1, queuedCount: 0 });
        expect((await pool.query("SELECT asr_state,artifact_sha256,model,model_revision,error_code FROM daily_review_items")).rows[0]).toEqual({
          asr_state: "no_speech", artifact_sha256: evidence.artifactSha256, model: MODEL, model_revision: REVISION, error_code: null,
        });
        expect((await pool.query("SELECT count(*)::int AS n FROM transcripts")).rows[0].n).toBe(0);
      });
    });
  });

  it.each([
    { code: 4, errorCode: null, state: "failed", error: "youtube_challenge" },
    { code: 6, errorCode: null, state: "queued", error: "asr_locked" },
    { code: 1, errorCode: "python_timeout", state: "failed", error: "python_timeout" },
    { code: 130, errorCode: null, state: "queued", error: "attempt_interrupted" },
  ])("stops ASR after challenge/busy/timeout/interruption ($code, $errorCode) with consumed reservations", async ({ code, errorCode, state, error }) => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      await enqueue(pool, run, 1);
      const controller = new AbortController();
      const child = controlledPython({ infer: async () => {
        if (errorCode === "python_timeout") controller.abort();
        return { code, data: null, errorCode };
      } });
      await harness(pool, async (options) => {
        const result = await runDaily({ ...options, process: child.process, signal: controller.signal });
        expect(result).toMatchObject({ status: "partial", asrAttemptCount: 1 });
        expect((await pool.query("SELECT asr_state,error_code FROM daily_review_items ORDER BY video_id")).rows).toEqual([
          { asr_state: state, error_code: error }, { asr_state: "queued", error_code: null },
        ]);
        expect(child.calls.filter((call) => call.args.includes("--report"))).toHaveLength(1);
      });
    });
  });

  it("makes ordinary failures terminal without hiding later eligible work or erasing the failed run outcome", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      const first = await enqueue(pool, run, 0);
      await enqueue(pool, run, 1);
      const child = controlledPython({ infer: async (invocation) => invocation.ids[0] === first.youtubeId ?
        { code: 1, data: null, errorCode: null } : successfulReport(invocation) });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ status: "partial", asrAttemptCount: 2, errorCode: "transcription_failed" });
        expect((await pool.query("SELECT asr_state FROM daily_review_items ORDER BY video_id")).rows).toEqual([{ asr_state: "failed" }, { asr_state: "ready" }]);
      });
    });
  });

  it.each(["missing", "unfinished", "wrong_model", "wrong_count", "symlink"])("requires a full unique successful report rather than exit-zero/stdout (%s)", async (kind) => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      const child = controlledPython({ infer: async (invocation) => {
        const report = invocation.args[invocation.args.indexOf("--report") + 1];
        if (kind !== "missing") {
          await successfulReport(invocation);
          const data = JSON.parse(await readFile(report, "utf8"));
          if (kind === "unfinished") delete data.finishedAt;
          if (kind === "wrong_model") data.results[invocation.ids[0]].modelRevision = "not-pinned";
          if (kind === "wrong_count") data.counts = { pending: 1 };
          if (kind === "symlink") {
            const target = path.join(path.dirname(report), "owner-report.json");
            await writeFile(target, JSON.stringify(data));
            await rm(report);
            await symlink(target, report);
          } else await writeFile(report, JSON.stringify(data));
        }
        return { code: 0, data: { mode: "transcribe", counts: { completed: 1 } }, errorCode: null };
      } });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ status: "partial", asrAttemptCount: 1, errorCode: "invalid_report" });
        expect((await pool.query("SELECT asr_state,error_code,artifact_sha256 FROM daily_review_items")).rows[0]).toEqual({ asr_state: "failed", error_code: "invalid_report", artifact_sha256: null });
      });
    });
  });

  it("records startup errors as consumed failures, not zero-work success", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      await harness(pool, async (options) => {
        expect(await runDaily(options)).toMatchObject({ status: "partial", asrAttemptCount: 1, errorCode: "python_start_failed" });
        expect((await pool.query("SELECT asr_state,error_code FROM daily_review_items")).rows[0]).toEqual({ asr_state: "failed", error_code: "python_start_failed" });
      }, { infer: async () => { throw new Error("child startup failed privately"); } });
    });
  });

  it("fences expired metadata results and late inference results, notifying ownership loss exactly once", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      const onOwnershipLost = vi.fn();
      const client = officialClient();
      client.videos = async (ids) => {
        await pool.query("UPDATE daily_pipeline_runs SET lease_until=now()-interval '1 second' WHERE id=$1", [run]);
        return ids.map(raw);
      };
      const child = controlledPython();
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process, onOwnershipLost })).toMatchObject({ status: "partial", errorCode: "lease_lost" });
        expect(onOwnershipLost).toHaveBeenCalledTimes(1);
        expect(child.calls).toHaveLength(0);
        expect((await pool.query("SELECT asr_attempt_count FROM daily_pipeline_runs WHERE id=$1", [run])).rows[0].asr_attempt_count).toBe(0);
      }, {}, client);
    });
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      const item = await enqueue(pool, run, 0);
      const nextToken = randomUUID();
      const onOwnershipLost = vi.fn();
      const child = controlledPython({ infer: async (invocation) => {
        await pool.query("UPDATE daily_pipeline_runs SET lease_token=$2,lease_until=now()+interval '120 seconds' WHERE id=$1", [run, nextToken]);
        await pool.query("UPDATE daily_review_items SET asr_state='queued',attempt_token=$2,error_code='owner_retry' WHERE video_id=$1", [item.id, nextToken]);
        return successfulReport(invocation);
      } });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process, onOwnershipLost })).toMatchObject({ errorCode: "lease_lost" });
        expect(onOwnershipLost).toHaveBeenCalledTimes(1);
        expect((await pool.query("SELECT asr_state,attempt_token,error_code,artifact_sha256 FROM daily_review_items")).rows[0]).toEqual({
          asr_state: "queued", attempt_token: nextToken, error_code: "owner_retry", artifact_sha256: null,
        });
      });
    });
  });

  it("rolls back reservation and counter if lease validity changes inside the reservation transaction", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      await pool.query(`CREATE FUNCTION expire_attempt_owner() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.asr_state='running' THEN UPDATE daily_pipeline_runs SET lease_until=now()-interval '1 second' WHERE id=NEW.attempt_run_id; END IF;
        RETURN NEW; END $$`);
      await pool.query("CREATE TRIGGER expire_attempt_owner BEFORE UPDATE ON daily_review_items FOR EACH ROW EXECUTE FUNCTION expire_attempt_owner()");
      const child = controlledPython();
      const onOwnershipLost = vi.fn();
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process, onOwnershipLost })).toMatchObject({ errorCode: "lease_lost" });
        expect(onOwnershipLost).toHaveBeenCalledTimes(1);
        expect(child.calls.filter((call) => call.args.includes("--report"))).toHaveLength(0);
        expect((await pool.query("SELECT asr_attempt_count FROM daily_pipeline_runs WHERE id=$1", [run])).rows[0].asr_attempt_count).toBe(0);
        expect((await pool.query("SELECT asr_state FROM daily_review_items")).rows[0].asr_state).toBe("queued");
      });
    });
  });

  it("ignores deleted queue items and owner rejection when an already-started inference returns", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      const rejected = await enqueue(pool, run, 0);
      const deleted = await enqueue(pool, run, 1);
      const child = controlledPython({ infer: async (invocation) => {
        if (invocation.ids[0] === rejected.youtubeId) await pool.query("UPDATE videos SET status='hidden',review_note='Owner rejection' WHERE id=$1", [rejected.id]);
        else await pool.query("DELETE FROM daily_review_items WHERE video_id=$1", [deleted.id]);
        return successfulReport(invocation);
      } });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toMatchObject({ asrAttemptCount: 2 });
        expect((await pool.query("SELECT video_id,asr_state,artifact_sha256 FROM daily_review_items")).rows).toEqual([{ video_id: rejected.id, asr_state: "skipped", artifact_sha256: null }]);
        expect((await pool.query("SELECT status,review_note FROM videos WHERE id=$1", [rejected.id])).rows[0]).toEqual({ status: "hidden", review_note: "Owner rejection" });
        expect((await pool.query("SELECT count(*)::int AS n FROM transcripts")).rows[0].n).toBe(0);
      });
    });
  });

  it("stops reservations at the captured local date boundary but charges already-started work to its original date", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      await enqueue(pool, run, 1);
      let clock = today();
      const child = controlledPython({ infer: async (invocation) => {
        clock = new Date(2026, 10, 5, 0, 1);
        return successfulReport(invocation);
      } });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, now: () => clock, process: child.process })).toMatchObject({ status: "partial", asrAttemptCount: 1, queuedCount: 1, errorCode: "local_date_changed" });
        expect((await pool.query("SELECT local_date::text,asr_attempt_count FROM daily_pipeline_runs")).rows).toEqual([{ local_date: "2026-11-04", asr_attempt_count: 1 }]);
        expect((await pool.query("SELECT asr_state FROM daily_review_items ORDER BY video_id")).rows).toEqual([{ asr_state: "ready" }, { asr_state: "queued" }]);
      });
    });
  });

  it("does not reserve after midnight passes during prerequisite checking", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      let clock = today();
      const child = controlledPython({ check: async () => {
        clock = new Date(2026, 10, 5, 0, 1);
        return { code: 0, data: { mode: "check", ok: true, model: MODEL, modelRevision: REVISION }, errorCode: null };
      } });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, now: () => clock, process: child.process })).toMatchObject({ status: "partial", asrAttemptCount: 0, errorCode: "local_date_changed" });
        expect(child.calls.filter((call) => call.args.includes("--report"))).toHaveLength(0);
      });
    });
  });

  it("flushes consumed reservations on caller abort and cannot claim abort as completed", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      await enqueue(pool, run, 1);
      const controller = new AbortController();
      const child = controlledPython({ infer: async () => { controller.abort(); return { code: 130, data: null, errorCode: null }; } });
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, signal: controller.signal, process: child.process })).toMatchObject({ status: "partial", asrAttemptCount: 1, queuedCount: 2 });
        expect((await pool.query("SELECT lease_token,lease_until,status FROM daily_pipeline_runs")).rows[0]).toEqual({ lease_token: null, lease_until: null, status: "partial" });
        expect((await pool.query("SELECT asr_state,error_code FROM daily_review_items ORDER BY video_id")).rows[0]).toEqual({ asr_state: "queued", error_code: "attempt_interrupted" });
      });
    });
  });

  it("renews the 120-second PostgreSQL lease at 30 seconds while holding no database connection during ASR", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const child = controlledPython({ infer: async (invocation) => {
        entered.resolve();
        await release.promise;
        return successfulReport(invocation);
      } });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await harness(pool, async (options) => {
          const running = runDaily({ ...options, process: child.process });
          await entered.promise;
          expect(pool.idleCount).toBe(pool.totalCount);
          await pool.query("UPDATE daily_pipeline_runs SET lease_until=now()+interval '40 seconds' WHERE id=$1", [run]);
          const renewed = Promise.withResolvers<void>();
          pool.once("release", () => renewed.resolve());
          await vi.advanceTimersByTimeAsync(30_000);
          await renewed.promise;
          const { rows: [lease] } = await pool.query<{ valid: boolean }>(
            "SELECT lease_until>now()+interval '100 seconds' AND lease_until<=now()+interval '121 seconds' AS valid FROM daily_pipeline_runs WHERE id=$1", [run],
          );
          expect(lease.valid).toBe(true);
          release.resolve();
          expect(await running).toMatchObject({ status: "completed", asrAttemptCount: 1 });
        });
      } finally { release.resolve(); vi.useRealTimers(); }
    });
  });

  it("heartbeat loss aborts the child boundary and notifies before another start, without overwriting its successor", async () => {
    await withTestDatabase(async (pool) => {
      const run = await seedRun(pool);
      await enqueue(pool, run, 0);
      await enqueue(pool, run, 1);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const onOwnershipLost = vi.fn();
      const nextToken = randomUUID();
      let childSignal: AbortSignal | undefined;
      const child = controlledPython({ infer: async (invocation) => {
        childSignal = invocation.signal;
        entered.resolve();
        await release.promise;
        return { code: 130, data: null, errorCode: null };
      } });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await harness(pool, async (options) => {
          const running = runDaily({ ...options, process: child.process, onOwnershipLost });
          await entered.promise;
          await pool.query("UPDATE daily_pipeline_runs SET lease_token=$2 WHERE id=$1", [run, nextToken]);
          await vi.advanceTimersByTimeAsync(30_000);
          // Wait for the real database heartbeat, not a wall-clock sleep.
          const barrier = Promise.withResolvers<void>();
          onOwnershipLost.mockImplementation(() => barrier.resolve());
          if (!onOwnershipLost.mock.calls.length) await barrier.promise;
          expect(childSignal?.aborted).toBe(true);
          expect(onOwnershipLost).toHaveBeenCalledTimes(1);
          release.resolve();
          expect(await running).toMatchObject({ errorCode: "lease_lost" });
          expect(child.calls.filter((call) => call.args.includes("--report"))).toHaveLength(1);
          expect((await pool.query("SELECT lease_token,asr_attempt_count FROM daily_pipeline_runs WHERE id=$1", [run])).rows[0]).toEqual({ lease_token: nextToken, asr_attempt_count: 1 });
        });
      } finally { release.resolve(); vi.useRealTimers(); }
    });
  });

  it("records claimed private-state preflight failure and can retry discovery only because it never started", async () => {
    await withTestDatabase(async (pool) => {
      const client = officialClient();
      const search = vi.spyOn(client, "search");
      await harness(pool, async (options, root) => {
        await mkdir(path.join(root, ".local"));
        await writeFile(path.join(root, ".local", "daily"), "Owner file, not a directory");
        expect(await runDaily(options)).toMatchObject({ status: "failed", errorCode: "daily_stage_failed", newVideoCount: 0, asrAttemptCount: 0 });
        expect((await pool.query("SELECT discovery_state,status,lease_token FROM daily_pipeline_runs")).rows[0]).toEqual({ discovery_state: "pending", status: "failed", lease_token: null });
        expect(search).not.toHaveBeenCalled();
        await rm(path.join(root, ".local", "daily"));
        expect(await runDaily(options)).toMatchObject({ status: "completed", errorCode: null });
        expect(search).toHaveBeenCalledTimes(10);
      }, {}, client);
    });
  });

  it("purges only old job-owned manifests/reports and license snapshots, never ASR/owner files or symlink targets", async () => {
    await withTestDatabase(async (pool) => {
      const old = await seedRun(pool, "2026-11-03");
      const item = await enqueue(pool, old, 0, "candidate", "ready");
      await pool.query("UPDATE daily_review_items SET license_status='creativeCommon',license_checked_at=now()-interval '30 days' WHERE video_id=$1", [item.id]);
      await harness(pool, async (options, root) => {
        const archive = path.join(root, ".local", "daily", "runs", old);
        await mkdir(archive, { recursive: true });
        const oldReport = `report-${randomUUID()}.json`;
        const newManifest = `manifest-${randomUUID()}.json`;
        const ownerFile = "owner-notes.json";
        const artifact = path.join(root, "artifacts", `${item.youtubeId}.json`);
        await mkdir(path.dirname(artifact));
        await writeFile(artifact, "private ASR must survive");
        for (const file of [oldReport, newManifest, ownerFile]) await writeFile(path.join(archive, file), "private file");
        await utimes(path.join(archive, newManifest), today(), today());
        const stale = new Date(today().getTime() - 30 * 86_400_000);
        for (const file of [oldReport, ownerFile]) await utimes(path.join(archive, file), stale, stale);
        const linked = `report-${randomUUID()}.json`;
        await symlink(artifact, path.join(archive, linked));
        expect(await runDaily(options)).toMatchObject({ status: "completed" });
        expect(await readdir(archive)).toEqual(expect.arrayContaining([newManifest, ownerFile, linked]));
        expect(await readdir(archive)).not.toContain(oldReport);
        expect(await readFile(artifact, "utf8")).toBe("private ASR must survive");
        expect((await pool.query("SELECT license_status,license_checked_at FROM daily_review_items WHERE video_id=$1", [item.id])).rows[0]).toEqual({ license_status: null, license_checked_at: null });
      });
    });
  });

  it("names missing schema as a launcher failure without fake daily accounting or external work", async () => {
    await withTestDatabase(async (pool) => {
      await pool.query("DROP TABLE daily_review_items");
      const client = officialClient();
      const child = controlledPython();
      await harness(pool, async (options) => {
        expect(await runDaily({ ...options, process: child.process })).toEqual({ skipped: false, status: "failed", errorCode: "daily_database_unavailable" });
        expect(client.requestCount).toBe(0);
        expect(child.calls).toHaveLength(0);
        expect((await pool.query("SELECT count(*)::int AS n FROM daily_pipeline_runs")).rows[0].n).toBe(0);
      }, {}, client);
    });
  });
});
