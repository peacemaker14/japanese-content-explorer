import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasTestDatabase, withTestDatabase } from "../../tests/database";
import { applyCuration, type CurationDecision } from "./curation";
import type { DailyConfig } from "./daily-config";
import * as dailyProcess from "./daily-process";
import { isLocalReviewRequest, LOCAL_REVIEW_ORIGIN } from "./local-review-access";
import { decideReview, deferReview, getLastReviewRun, getReviewItem, listReviewItems, retryReview } from "./local-review-core";
import { readReviewArtifact, REVIEW_ASR_MODEL, REVIEW_ASR_REVISION } from "./local-review-files";
import type { ReviewItem } from "./local-review-types";

afterEach(() => vi.restoreAllMocks());

function ownerDecision(overrides: Partial<CurationDecision> = {}): CurationDecision {
  return { youtubeId: "abcdefghijk", status: "published", interests: ["gaming"], subtopics: ["gaming/reviews"],
    format: "review", languageStatus: "verified_ja", difficulty: "unassessed",
    reviewNote: "I watched and heard Japanese speech in the introduction.", ...overrides };
}
function reviewItem(overrides: Partial<ReviewItem> = {}): ReviewItem {
  return { ...ownerDecision({ status: "candidate" }), reviewedAt: null, enqueuedAt: "2026-01-01 00:00:00.123456+00",
    asrState: "ready", errorCode: null, artifactSha256: null, model: REVIEW_ASR_MODEL, modelRevision: REVIEW_ASR_REVISION,
    licenseStatus: "creativeCommon", licenseCheckedAt: null, hasSharedTranscript: false,
    context: { title: "Owner review", channel: "Creator", watchUrl: "https://www.youtube.com/watch?v=abcdefghijk",
      thumbnailUrl: null, durationSeconds: 60, defaultAudioLanguage: "ja", madeForKids: false, embeddable: true,
      metadataUpdatedAt: "2026-01-01 00:00:00+00", querySuggestions: ["gaming"] }, ...overrides };
}
function artifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { youtubeId: "abcdefghijk", engine: "mlx-whisper", model: REVIEW_ASR_MODEL, modelRevision: REVIEW_ASR_REVISION,
    machineGenerated: true, humanReviewed: false, audioDurationSeconds: 60,
    segments: [{ start: 0, end: 2, text: "こんにちは。", avg_logprob: null,
      words: [{ word: "こんにちは", start: null, end: null, probability: null }],
      qualityWarnings: ["avg_logprob: unavailable non-finite model measurement"] }], ...overrides };
}
async function files<T>(work: (config: DailyConfig) => Promise<T>): Promise<T> {
  // macOS /var is a symlink; the reader deliberately requires canonical configured ancestors.
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "yorimichi-review-test-"));
  const outputDir = path.join(root, "output");
  await mkdir(outputDir, { mode: 0o700 });
  await symlink(path.resolve("node_modules"), path.join(root, "node_modules"), "dir");
  const config: DailyConfig = { repo: root, configFile: path.join(root, "daily.env"), databaseEnv: path.join(root, "database.env"),
    databaseUrl: "postgres://unused.invalid/test", youtubeApiKey: "not-used", siteUrl: LOCAL_REVIEW_ORIGIN,
    python: "/unused/python", outputDir, environment: "test", childEnv: { NODE_ENV: "test" } };
  try { return await work(config); }
  finally { await rm(root, { recursive: true, force: true }); }
}
async function save(config: DailyConfig, value: Record<string, unknown> | Buffer, item: Partial<ReviewItem> = {}): Promise<ReviewItem> {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  await writeFile(path.join(config.outputDir, "abcdefghijk.json"), bytes, { mode: 0o600 });
  return reviewItem({ artifactSha256: createHash("sha256").update(bytes).digest("hex"), ...item });
}

describe("local review request boundary", () => {
  const local = { LOCAL_REVIEW_ENABLED: "1", LOCAL_REVIEW_ORIGIN };
  it("requires the exact local host and origin, explicitly enabled outside Vercel", () => {
    const headers = new Headers({ host: "127.0.0.1:4318", origin: LOCAL_REVIEW_ORIGIN });
    expect(isLocalReviewRequest(headers, local, true)).toBe(true);
    for (const environment of [{}, { ...local, LOCAL_REVIEW_ENABLED: "0" }, { ...local, VERCEL: "1" },
      { ...local, LOCAL_REVIEW_ORIGIN: "http://localhost:4318" }])
      expect(isLocalReviewRequest(headers, environment, true)).toBe(false);
    for (const host of ["localhost:4318", "127.0.0.1", "127.0.0.1:4318.evil.test", "example.com"])
      expect(isLocalReviewRequest(new Headers({ host, origin: LOCAL_REVIEW_ORIGIN }), local, true)).toBe(false);
    for (const origin of ["null", "http://localhost:4318", "https://example.com", `${LOCAL_REVIEW_ORIGIN}/`])
      expect(isLocalReviewRequest(new Headers({ host: "127.0.0.1:4318", origin }), local, true)).toBe(false);
    expect(isLocalReviewRequest(new Headers({ host: "127.0.0.1:4318" }), local, false)).toBe(true);
    expect(isLocalReviewRequest(new Headers({ host: "127.0.0.1:4318" }), local, true)).toBe(false);
  });
});

describe("private artifact snapshot", () => {
  it("hashes the exact displayed bytes, projects private speech, and retains model quality warnings", async () => {
    await files(async (config) => {
      const item = await save(config, artifact());
      const result = await readReviewArtifact(config, item);
      expect(result).toMatchObject({ status: "valid", artifactSha256: item.artifactSha256, errorCode: null,
        model: REVIEW_ASR_MODEL, modelRevision: REVIEW_ASR_REVISION,
        transcript: { videoId: item.youtubeId, visibility: "private", segments: [{ start: 0, end: 2, text: "こんにちは。" }] },
        qualityWarnings: ["avg_logprob: unavailable non-finite model measurement"] });
      expect(Object.keys(result.transcript!)).toEqual(["videoId", "visibility", "segments"]);
      expect(JSON.stringify(result)).not.toContain(config.outputDir);
      await writeFile(path.join(config.outputDir, "abcdefghijk.json"), JSON.stringify(artifact(), null, 2));
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "invalid", transcript: null,
        errorCode: "artifact_hash_changed_refresh_required" });
    });
  });
  it("renders no-speech separately and refuses disagreement with queue state or unacknowledged output", async () => {
    await files(async (config) => {
      const item = await save(config, artifact({ segments: [] }), { asrState: "no_speech" });
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "no_speech", transcript: null,
        artifactSha256: item.artifactSha256 });
      expect(await readReviewArtifact(config, { ...item, asrState: "ready" })).toMatchObject({ status: "invalid" });
      expect(await readReviewArtifact(config, { ...item, asrState: "queued" })).toMatchObject({ status: "invalid" });
      await save(config, artifact(), { asrState: "no_speech" }).then(async (speech) => {
        expect(await readReviewArtifact(config, speech)).toMatchObject({ status: "invalid" });
      });
    });
  });
  it.each([
    { youtubeId: "zzzzzzzzzzz" }, { engine: "other" }, { model: "untrusted/model" }, { modelRevision: "new" },
    { machineGenerated: false }, { humanReviewed: true }, { audioDurationSeconds: 0 }, { audioDurationSeconds: -1 },
    { segments: [{ start: 2, end: 1, text: "invalid" }] },
    { segments: [{ start: 2, end: 3, text: "later" }, { start: 1, end: 2, text: "earlier" }] },
    { segments: [{ start: 0, end: 1, text: "  " }] },
    { segments: [{ start: 0, end: 1, text: "語", words: [{ word: "語", start: 2, end: 1 }] }] },
    { segments: [{ start: 0, end: 1, text: "語", words: [{ word: "語", probability: 2 }] }] },
    { qualityWarnings: [123] },
  ])("refuses malformed or incompatible saved output %j", async (changes) => {
    await files(async (config) => {
      const item = await save(config, artifact(changes));
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "invalid", transcript: null, artifactSha256: null });
    });
  });
  it("rejects stale queue provenance, invalid UTF-8, duplicate keys and nonfinite JSON without revealing text in errors", async () => {
    await files(async (config) => {
      const item = await save(config, artifact());
      expect(await readReviewArtifact(config, { ...item, modelRevision: "changed" })).toMatchObject({ status: "invalid" });
      for (const bytes of [Buffer.from([0xff]), Buffer.from('{"private":"unfinished'),
        Buffer.from(JSON.stringify(artifact()).replace('"engine":"mlx-whisper"', '"engine":"other","engine":"mlx-whisper"')),
        Buffer.from(JSON.stringify(artifact()).replace('"audioDurationSeconds":60', '"audioDurationSeconds":1e999'))]) {
        const current = await save(config, bytes);
        const result = await readReviewArtifact(config, current);
        expect(result).toMatchObject({ status: "invalid", transcript: null });
        expect(result.errorCode).not.toContain("private");
        expect(result.errorCode).not.toContain(config.outputDir);
      }
    });
  });
  it("rejects final and intermediate symlinks and nonregular files without following targets", async () => {
    await files(async (config) => {
      const item = await save(config, artifact());
      const file = path.join(config.outputDir, "abcdefghijk.json");
      const target = path.join(config.repo, "owner.json");
      const original = await readFile(file);
      await writeFile(target, original, { mode: 0o600 });
      await rm(file);
      await symlink(target, file);
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "invalid" });
      expect(await readFile(target)).toEqual(original);
      await rm(file);
      await mkdir(file);
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "invalid" });
      const link = path.join(config.repo, "linked");
      await symlink(config.outputDir, link);
      expect(await readReviewArtifact({ ...config, outputDir: link }, item)).toMatchObject({ status: "invalid" });
      const nested = path.join(config.outputDir, "nested");
      await mkdir(nested, { mode: 0o700 });
      expect(await readReviewArtifact({ ...config, outputDir: path.join(link, "nested") }, item)).toMatchObject({ status: "invalid" });
    });
  });
  it("requires owner-only directories/files and refuses oversized or missing output", async () => {
    await files(async (config) => {
      expect(await readReviewArtifact(config, reviewItem())).toMatchObject({ status: "missing", transcript: null });
      const item = await save(config, artifact());
      await chmod(config.outputDir, 0o755);
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "invalid", errorCode: "artifact_directory_not_private" });
      await chmod(config.outputDir, 0o700);
      const file = path.join(config.outputDir, "abcdefghijk.json");
      await chmod(file, 0o644);
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "invalid", errorCode: "artifact_file_not_private" });
      await chmod(file, 0o600);
      const fd = await open(file, "r+");
      try { await fd.truncate(20 * 1024 * 1024 + 1); } finally { await fd.close(); }
      expect(await readReviewArtifact(config, item)).toMatchObject({ status: "invalid", errorCode: "artifact_too_large" });
      expect(await readReviewArtifact(config, reviewItem({ youtubeId: "../owner" }))).toMatchObject({ status: "invalid" });
    });
  });
});

const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
describe("review input boundaries", () => {
  it("rejects malformed or noncanonical cursors before database access", async () => {
    const timestamp = "2026-01-01 00:00:00.123456+00";
    const good = cursor({ enqueuedAt: timestamp, youtubeId: "abcdefghijk" });
    const invalid = ["", "!", good + "=", "a", cursor({ enqueuedAt: "2026-02-30 00:00:00+00", youtubeId: "abcdefghijk" }),
      cursor({ enqueuedAt: timestamp, youtubeId: "bad" }), cursor({ enqueuedAt: timestamp, youtubeId: "abcdefghijk", extra: true }),
      cursor({ youtubeId: "abcdefghijk", enqueuedAt: timestamp }),
      Buffer.from(`{ "enqueuedAt": "${timestamp}", "youtubeId": "abcdefghijk" }`).toString("base64url"),
      cursor({ enqueuedAt: "2026-01-01 00:00:00+00');DROP TABLE videos;--", youtubeId: "abcdefghijk" })];
    for (const value of invalid)
      await expect(listReviewItems("candidate", value, null as unknown as Pool)).rejects.toThrow("Invalid review cursor");
    expect(await getReviewItem("../bad", null as unknown as Pool)).toBeNull();
    await expect(listReviewItems("unknown" as "candidate", null, null as unknown as Pool)).rejects.toThrow("Invalid review state");
  });
});

async function seedReview(pool: Pool, youtubeId = "abcdefghijk", status = "candidate", enqueue = "2026-01-01 00:00:00.123456+00", queued = true) {
  const { rows: [video] } = await pool.query<{ id: number }>(
    `INSERT INTO videos(youtube_id,title,description,channel_id,channel_title,published_at,duration_seconds,view_count,embeddable,made_for_kids,default_audio_language,language_status,status)
     VALUES($1,'Japanese video','Metadata','creator','Creator',now(),60,100,true,false,'ja','likely_ja',$2) RETURNING id`, [youtubeId, status],
  );
  if (queued) {
    const { rows: [run] } = await pool.query<{ id: string }>(
      `INSERT INTO daily_pipeline_runs(local_date,timezone,status,discovery_state,new_video_count,asr_attempt_count)
       VALUES('2026-01-01','Asia/Jakarta','partial','completed',3,2)
       ON CONFLICT(local_date) DO UPDATE SET local_date=EXCLUDED.local_date RETURNING id`,
    );
    await pool.query(`INSERT INTO daily_review_items(video_id,first_run_id,enqueued_at) VALUES($1,$2,$3)`, [video.id, run.id, enqueue]);
  }
  return video.id;
}
function successfulHelper(youtubeId = "abcdefghijk", status = "valid", moved: string[] = [], missing: string[] = []) {
  return { exitCode: 0, errorCode: null, output: { mode: "quarantine", videoId: youtubeId, status, moved, missing } };
}

describe.skipIf(!hasTestDatabase)("local review database behavior", () => {
  it("joins daily IDs only and paginates exact microsecond timestamps with ID tie-breaking", async () => {
    await withTestDatabase(async (pool) => {
      expect(await getLastReviewRun(pool)).toBeNull();
      for (let index = 0; index < 23; index++) await seedReview(pool, `v${String(index).padStart(10, "0")}`);
      await seedReview(pool, "A0000000000", "candidate", "2026-01-01 00:00:00.123457+00");
      await seedReview(pool, "outside0000", "candidate", undefined, false);
      await seedReview(pool, "published00", "published");
      await seedReview(pool, "rejected000", "hidden");
      const first = await listReviewItems("candidate", null, pool);
      expect(first.items).toHaveLength(20);
      expect(first.items[0].enqueuedAt).toContain(".123456");
      const second = await listReviewItems("candidate", first.nextCursor, pool);
      expect(second.items).toHaveLength(4);
      expect(second.nextCursor).toBeNull();
      const ids = [...first.items, ...second.items].map((item) => item.youtubeId);
      expect(ids).toEqual([...Array.from({ length: 23 }, (_, index) => `v${String(index).padStart(10, "0")}`), "A0000000000"]);
      expect(await getReviewItem("outside0000", pool)).toBeNull();
      expect(await getReviewItem("missing0000", pool)).toBeNull();
      expect((await listReviewItems("published", null, pool)).items.map((item) => item.youtubeId)).toEqual(["published00"]);
      expect((await listReviewItems("hidden", null, pool)).items.map((item) => item.youtubeId)).toEqual(["rejected000"]);
      expect(await getLastReviewRun(pool)).toEqual({ localDate: "2026-01-01", timezone: "Asia/Jakarta", status: "partial",
        discoveryState: "completed", newVideoCount: 3, asrAttemptCount: 2, errorCode: null });
    });
  });
  it("separates unreviewed topic suggestions from owner decisions and defers without any publication change", async () => {
    await withTestDatabase(async (pool) => {
      const videoId = await seedReview(pool);
      await seedReview(pool, "zzzzzzzzzzz");
      await pool.query(`INSERT INTO video_interests(video_id,interest_id,source,reviewed)
        SELECT $1,id,'query',false FROM interests WHERE slug='gaming'`, [videoId]);
      expect(await getReviewItem("abcdefghijk", pool)).toMatchObject({ interests: [], context: { querySuggestions: ["gaming"] }, reviewedAt: null });
      expect(await deferReview("abcdefghijk", pool)).toBe("zzzzzzzzzzz");
      expect((await pool.query("SELECT DISTINCT status,reviewed_at FROM videos")).rows).toEqual([{ status: "candidate", reviewed_at: null }]);
      await expect(decideReview({ decision: ownerDecision(), expectedReviewedAt: null, observedJapanese: false }, pool)).rejects.toThrow("own observation");
      await decideReview({ decision: ownerDecision(), expectedReviewedAt: null, observedJapanese: true }, pool);
      const published = await getReviewItem("abcdefghijk", pool);
      expect(published).toMatchObject({ status: "published", interests: ["gaming"], subtopics: ["gaming/reviews"], hasSharedTranscript: false });
      expect(published?.reviewedAt).not.toBeNull();
      expect((await pool.query("SELECT * FROM transcripts")).rows).toHaveLength(0);
      await expect(decideReview({ decision: ownerDecision({ status: "hidden" }), expectedReviewedAt: null, observedJapanese: true }, pool)).rejects.toThrow("Refresh required");
      await decideReview({ decision: ownerDecision({ status: "hidden", reviewNote: "Owner rejection after watching." }),
        expectedReviewedAt: published!.reviewedAt, observedJapanese: true }, pool);
      expect(await getReviewItem("abcdefghijk", pool)).toMatchObject({ status: "hidden", reviewNote: "Owner rejection after watching." });
      expect((await pool.query("SELECT * FROM videos")).rows).toHaveLength(2);
      expect((await pool.query("SELECT * FROM transcripts")).rows).toHaveLength(0);
    });
  });
  it("does not start helper/file work for hidden, running, missing or non-daily items", async () => {
    await withTestDatabase(async (pool) => files(async (config) => {
      await seedReview(pool, "abcdefghijk", "hidden");
      await seedReview(pool, "running0000");
      await pool.query(`UPDATE daily_review_items SET asr_state='running' WHERE video_id=(SELECT id FROM videos WHERE youtube_id='running0000')`);
      await seedReview(pool, "outside0000", "candidate", undefined, false);
      const helper = vi.spyOn(dailyProcess, "superviseDailyWorker");
      for (const id of ["abcdefghijk", "running0000", "outside0000", "missing0000", "../bad"])
        await expect(retryReview(id, config, pool)).rejects.toThrow("cannot be retried");
      expect(helper).not.toHaveBeenCalled();
      await expect(lstat(path.join(config.repo, ".local"))).rejects.toMatchObject({ code: "ENOENT" });
    }));
  });
  it.each(["valid", "quarantined", "missing"])("queues %s helper output without inference, publication or transcript grant", async (status) => {
    await withTestDatabase(async (pool) => files(async (config) => {
      await seedReview(pool);
      await pool.query(`UPDATE daily_review_items SET asr_state='failed',error_code='invalid_artifact'`);
      vi.spyOn(dailyProcess, "superviseDailyWorker").mockImplementation(async (launch) => {
        const manifest = launch.args[launch.args.indexOf("--manifest") + 1];
        expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual([{ youtubeId: "abcdefghijk", status: "candidate" }]);
        expect((await lstat(manifest)).mode & 0o077).toBe(0);
        return successfulHelper("abcdefghijk", status,
          status === "quarantined" ? ["abcdefghijk.json"] : [],
          status === "quarantined" ? ["abcdefghijk.vtt"] : status === "missing" ? ["abcdefghijk.json", "abcdefghijk.vtt"] : []);
      });
      await retryReview("abcdefghijk", config, pool);
      expect(await getReviewItem("abcdefghijk", pool)).toMatchObject({ status: "candidate", asrState: "queued", errorCode: null,
        reviewedAt: null, artifactSha256: null });
      expect((await pool.query("SELECT attempt_token,attempt_run_id FROM daily_review_items")).rows[0]).toMatchObject({ attempt_run_id: null, attempt_token: expect.any(String) });
      expect((await pool.query("SELECT asr_attempt_count,new_video_count FROM daily_pipeline_runs")).rows).toEqual([{ asr_attempt_count: 2, new_video_count: 3 }]);
      expect((await pool.query("SELECT * FROM transcripts")).rows).toHaveLength(0);
    }));
  });
  it.each(["reject", "reserve", "retry"])("cannot acknowledge an old helper after a concurrent %s", async (change) => {
    await withTestDatabase(async (pool) => files(async (config) => {
      await seedReview(pool);
      await pool.query(`UPDATE daily_review_items SET asr_state='failed',error_code='invalid_artifact'`);
      vi.spyOn(dailyProcess, "superviseDailyWorker").mockImplementation(async () => {
        if (change === "reject") await applyCuration([ownerDecision({ status: "hidden" })], pool);
        else if (change === "reserve") await pool.query(`UPDATE daily_review_items SET asr_state='running',attempt_token=gen_random_uuid()`);
        else await pool.query(`UPDATE daily_review_items SET asr_state='queued',attempt_token=gen_random_uuid()`);
        return successfulHelper();
      });
      await expect(retryReview("abcdefghijk", config, pool)).rejects.toThrow("Refresh required");
      expect(await getReviewItem("abcdefghijk", pool)).toMatchObject({
        status: change === "reject" ? "hidden" : "candidate",
        asrState: change === "reserve" ? "running" : change === "retry" ? "queued" : "failed",
      });
    }));
  });
  it("leaves queue state unchanged on helper failure or malformed/foreign component output", async () => {
    await withTestDatabase(async (pool) => files(async (config) => {
      await seedReview(pool);
      await pool.query(`UPDATE daily_review_items SET asr_state='failed',error_code='invalid_artifact'`);
      const before = (await pool.query("SELECT to_jsonb(q) AS snapshot FROM daily_review_items q")).rows[0].snapshot;
      const helper = vi.spyOn(dailyProcess, "superviseDailyWorker");
      for (const result of [
        { exitCode: 6, errorCode: null, output: { status: "locked" } },
        { ...successfulHelper(), errorCode: "worker_timeout" },
        successfulHelper("zzzzzzzzzzz"),
        successfulHelper("abcdefghijk", "quarantined", ["/private/owner.json"], []),
        successfulHelper("abcdefghijk", "quarantined", ["abcdefghijk.json"], ["abcdefghijk.json"]),
        successfulHelper("abcdefghijk", "valid", ["abcdefghijk.json"], []),
      ]) {
        helper.mockResolvedValueOnce(result);
        await expect(retryReview("abcdefghijk", config, pool)).rejects.toThrow("Retry ");
        expect((await pool.query("SELECT to_jsonb(q) AS snapshot FROM daily_review_items q")).rows[0].snapshot).toEqual(before);
      }
    }));
  });
});
