import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { hasTestDatabase, withTestDatabase } from "../../tests/database";
import type { DailyConfig } from "./daily-config";
import { decideReview, getReviewItem } from "./local-review-core";
import { REVIEW_ASR_MODEL, REVIEW_ASR_REVISION } from "./local-review-files";
import { shareReviewTranscript } from "./local-review-sharing";
import { applyTranscripts, getPublicTranscript } from "./transcripts-core";
import { getVideo } from "./catalog-core";
import { YouTubeApiError } from "./youtube/client";

const youtubeId = "abcdefghijk";
const checkedAt = "2026-11-04T02:03:04.567Z";
const now = () => new Date(checkedAt);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function artifact(changes: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ youtubeId, engine: "mlx-whisper", model: REVIEW_ASR_MODEL,
    modelRevision: REVIEW_ASR_REVISION, machineGenerated: true, humanReviewed: false,
    audioDurationSeconds: 600, segments: [{ start: 1, end: 3, text: "日本語の音声です。" }], ...changes }, null, 2));
}
function metadata() {
  return { id: youtubeId,
    snippet: { title: "Current official title", description: "Description", channelId: "creator",
      channelTitle: "Current official creator", publishedAt: "2026-01-01T00:00:00Z", defaultAudioLanguage: "ja-JP" },
    contentDetails: { duration: "PT10M" },
    status: { privacyStatus: "public", embeddable: true, madeForKids: false, license: "creativeCommon" } };
}
const payload = (sha256: string) => ({ youtubeId, artifactSha256: sha256, qualityConfirmed: true,
  permissionNote: "I checked this creator's CC designation and permission evidence for this exact text." });
async function fixture(work: (pool: Pool, config: DailyConfig, bytes: Buffer, videoId: number) => Promise<void>) {
  await withTestDatabase(async (pool) => {
    const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "yorimichi-sharing-test-"));
    const outputDir = path.join(root, "output");
    await mkdir(outputDir, { mode: 0o700 });
    const config: DailyConfig = { repo: root, outputDir, configFile: path.join(root, "daily.env"),
      databaseEnv: path.join(root, "database.env"), databaseUrl: "postgres://unused.invalid/test",
      youtubeApiKey: "unused", siteUrl: "http://127.0.0.1:4318", python: "/unused/python",
      environment: "test", childEnv: { NODE_ENV: "test" } };
    const bytes = artifact();
    try {
      await writeFile(path.join(outputDir, `${youtubeId}.json`), bytes, { mode: 0o600 });
      const { rows: [video] } = await pool.query<{ id: number }>(`INSERT INTO videos
        (youtube_id,title,description,channel_id,channel_title,published_at,duration_seconds,embeddable,made_for_kids,default_audio_language,status,language_status)
        VALUES($1,'Old title','Metadata','creator','Old creator',now(),600,true,false,'ja','published','likely_ja') RETURNING id`, [youtubeId]);
      await pool.query(`INSERT INTO video_interests(video_id,interest_id,source,reviewed)
        SELECT $1,id,'manual',true FROM interests WHERE slug='gaming'`, [video.id]);
      const { rows: [run] } = await pool.query<{ id: string }>(`INSERT INTO daily_pipeline_runs(local_date,timezone,status,discovery_state)
        VALUES('2026-11-04','Asia/Jakarta','completed','completed') RETURNING id`);
      await pool.query(`INSERT INTO daily_review_items(video_id,first_run_id,asr_state,artifact_sha256,model,model_revision)
        VALUES($1,$2,'ready',$3,$4,$5)`, [video.id, run.id, hash(bytes), REVIEW_ASR_MODEL, REVIEW_ASR_REVISION]);
      await work(pool, config, bytes, video.id);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
async function existingGrant(pool: Pool) {
  await applyTranscripts([{ videoId: youtubeId, source: "creator_provided", visibility: "public", sharingPermission: "granted",
    segments: [{ start: 0, end: 1, text: "An earlier independently granted body" }],
    permissionNote: "Earlier body evidence", attribution: "Earlier credit", licenseUrl: "https://example.test/earlier" }], pool);
  return (await pool.query("SELECT * FROM transcripts")).rows;
}

describe("sharing payload validation", () => {
  it("rejects incomplete confirmation, evidence and noncanonical input before resources", async () => {
    const valid = payload("a".repeat(64));
    for (const input of [null, {}, { ...valid, qualityConfirmed: false }, { ...valid, qualityConfirmed: "true" },
      { ...valid, permissionNote: " " }, { ...valid, permissionNote: "a".repeat(4001) },
      { ...valid, artifactSha256: "bad" }, { ...valid, youtubeId: "../private" }, { ...valid, overrideRights: true }]) {
      await expect(shareReviewTranscript(input, null as unknown as DailyConfig, null as unknown as Pool,
        { videos: async () => { throw new Error("Must not reach official API"); } })).rejects.toThrow("Sharing unavailable:");
    }
  });
});

describe.skipIf(!hasTestDatabase)("independent body-bound owner sharing", () => {
  it("publishes only the video first, then separately shares the exact body with fresh rights and attribution", async () => {
    await fixture(async (pool, config, bytes, id) => {
      await pool.query("UPDATE videos SET status='candidate' WHERE id=$1", [id]);
      await expect(shareReviewTranscript(payload(hash(bytes)), config, pool, { videos: async () => [metadata()] }, now))
        .rejects.toThrow("Sharing unavailable:");
      const item = await getReviewItem(youtubeId, pool);
      await decideReview({ decision: { youtubeId, status: "published", interests: ["gaming"], subtopics: [],
        format: "review", languageStatus: "likely_ja", difficulty: "unassessed", reviewNote: "Owner watched this video." },
      expectedReviewedAt: item!.reviewedAt, observedJapanese: false }, pool);
      expect(await getPublicTranscript(youtubeId, pool)).toBeNull();
      expect((await pool.query("SELECT * FROM transcripts")).rows).toEqual([]);
      expect(await getVideo(youtubeId, pool)).toMatchObject({ hasSharedTranscript: false });
      let requested: string[] = [];
      await shareReviewTranscript({ ...payload(hash(bytes)), artifactSha256: hash(bytes).toUpperCase() }, config, pool,
        { videos: async (ids, options) => {
          requested = ids;
          expect(options?.deadline).toBe(now().getTime() + 35_000);
          return [metadata()];
        } }, now);
      expect(requested).toEqual([youtubeId]);
      const shared = await getPublicTranscript(youtubeId, pool);
      expect(shared).toMatchObject({ source: "whisper", visibility: "public", sharingPermission: "granted",
        segments: [{ start: 1, end: 3, text: "日本語の音声です。" }],
        licenseUrl: "https://support.google.com/youtube/answer/2797468" });
      expect(shared!.attribution).toContain("Current official title — Current official creator");
      expect(shared!.attribution).toContain(`https://www.youtube.com/watch?v=${youtubeId}`);
      expect(shared!.attribution).toContain("generated locally with Whisper");
      expect(shared!.attribution).toContain("not a human-reviewed transcription");
      const { rows: [stored] } = await pool.query("SELECT permission_note FROM transcripts");
      expect(stored.permission_note).toContain(checkedAt);
      expect(stored.permission_note).toContain(hash(bytes));
      expect(stored.permission_note).toContain(payload(hash(bytes)).permissionNote);
      expect(stored.permission_note).toContain("explicitly confirmed the displayed text quality");
      expect(stored.permission_note).toContain("does not establish independent rights to third-party material");
      expect(JSON.stringify(shared)).not.toContain(payload(hash(bytes)).permissionNote);
      expect(await readFile(path.join(config.outputDir, `${youtubeId}.json`))).toEqual(bytes);
      expect(JSON.parse((await readFile(path.join(config.outputDir, `${youtubeId}.json`))).toString()))
        .toMatchObject({ machineGenerated: true, humanReviewed: false });
      expect(await getVideo(youtubeId, pool)).toMatchObject({ hasSharedTranscript: true });
    });
  });

  it("preserves an existing body and grant when current official eligibility is absent or changed", async () => {
    await fixture(async (pool, config, bytes) => {
      const original = await existingGrant(pool);
      const valid = metadata();
      const changed = [[], [{ ...valid, id: "zzzzzzzzzzz" }],
        ...[{ license: "youtube" }, { license: undefined }, { license: "unknown" }, { privacyStatus: "private" },
          { embeddable: false }, { madeForKids: true }, { madeForKids: undefined }]
          .map((status) => [{ ...valid, status: { ...valid.status, ...status } }]),
        ...["en", undefined].map((language) => [{ ...valid, snippet: { ...valid.snippet, defaultAudioLanguage: language } }]),
        ...["PT3M59S", "PT20M1S"].map((duration) => [{ ...valid, contentDetails: { duration } }])];
      for (const response of changed) {
        await expect(shareReviewTranscript(payload(hash(bytes)), config, pool, { videos: async () => response }, now))
          .rejects.toThrow("Sharing unavailable:");
        expect((await pool.query("SELECT * FROM transcripts")).rows).toEqual(original);
      }
      for (const error of [new YouTubeApiError("quotaExceeded", 403), new Error("Network private URL must not leak")]) {
        await expect(shareReviewTranscript(payload(hash(bytes)), config, pool, { videos: async () => { throw error; } }, now))
          .rejects.toThrow("License check failed:");
        expect((await pool.query("SELECT * FROM transcripts")).rows).toEqual(original);
      }
      expect(await readFile(path.join(config.outputDir, `${youtubeId}.json`))).toEqual(bytes);
    });
  });

  it("rejects stale submission and queue snapshots, no speech, invalid, missing and symlinked bodies without revoking old rights", async () => {
    await fixture(async (pool, config, bytes, id) => {
      const original = await existingGrant(pool);
      const file = path.join(config.outputDir, `${youtubeId}.json`);
      const api = { videos: async () => [metadata()] };
      const assertUnchanged = async () => expect((await pool.query("SELECT * FROM transcripts")).rows).toEqual(original);
      await expect(shareReviewTranscript(payload("0".repeat(64)), config, pool, api, now)).rejects.toThrow("Refresh required:");
      await assertUnchanged();
      for (const replacement of [artifact({ segments: [{ start: 0, end: 2, text: "Changed after display" }] }),
        artifact({ segments: [] }), Buffer.from("{invalid JSON"), artifact({ humanReviewed: true })]) {
        await writeFile(file, replacement, { mode: 0o600 });
        // The first mutation retains the old queue hash; others exercise valid hashes of invalid bodies.
        const queueHash = replacement.equals(artifact({ segments: [{ start: 0, end: 2, text: "Changed after display" }] }))
          ? hash(bytes) : hash(replacement);
        await pool.query("UPDATE daily_review_items SET artifact_sha256=$1 WHERE video_id=$2", [queueHash, id]);
        await expect(shareReviewTranscript(payload(queueHash), config, pool, api, now)).rejects.toThrow("Refresh required:");
        await assertUnchanged();
        expect(await readFile(file)).toEqual(replacement);
      }
      const empty = artifact({ segments: [] });
      await writeFile(file, empty);
      await pool.query("UPDATE daily_review_items SET asr_state='no_speech',artifact_sha256=$1 WHERE video_id=$2", [hash(empty), id]);
      await expect(shareReviewTranscript(payload(hash(empty)), config, pool, api, now)).rejects.toThrow("Refresh required:");
      await pool.query("UPDATE daily_review_items SET asr_state='ready',artifact_sha256=$1 WHERE video_id=$2", [hash(bytes), id]);
      await rm(file);
      await expect(shareReviewTranscript(payload(hash(bytes)), config, pool, api, now)).rejects.toThrow("Refresh required:");
      const target = path.join(config.repo, "original.json");
      await writeFile(target, bytes, { mode: 0o600 });
      await symlink(target, file);
      await expect(shareReviewTranscript(payload(hash(bytes)), config, pool, api, now)).rejects.toThrow("Refresh required:");
      expect(await readFile(target)).toEqual(bytes);
      await rm(file);
      await writeFile(file, bytes, { mode: 0o600 });
      await chmod(file, 0o644);
      await expect(shareReviewTranscript(payload(hash(bytes)), config, pool, api, now)).rejects.toThrow("Refresh required:");
      await assertUnchanged();
    });
  });

  it("rechecks queue and body after official metadata returns instead of granting a superseded snapshot", async () => {
    await fixture(async (pool, config, bytes, id) => {
      const original = await existingGrant(pool);
      const file = path.join(config.outputDir, `${youtubeId}.json`);
      for (const mutate of [
        async () => { await pool.query("UPDATE daily_review_items SET artifact_sha256=$1 WHERE video_id=$2", ["f".repeat(64), id]); },
        async () => { await writeFile(file, artifact({ segments: [{ start: 0, end: 1, text: "Changed during check" }] })); },
        async () => { await pool.query("UPDATE videos SET status='candidate' WHERE id=$1", [id]); },
        async () => { await pool.query("DELETE FROM video_interests WHERE video_id=$1", [id]); },
      ]) {
        await pool.query("UPDATE videos SET status='published' WHERE id=$1", [id]);
        await pool.query("UPDATE daily_review_items SET artifact_sha256=$1 WHERE video_id=$2", [hash(bytes), id]);
        await writeFile(file, bytes);
        await expect(shareReviewTranscript(payload(hash(bytes)), config, pool,
          { videos: async () => { await mutate(); return [metadata()]; } }, now)).rejects.toThrow();
        expect((await pool.query("SELECT * FROM transcripts")).rows).toEqual(original);
      }
      await pool.query("DELETE FROM daily_review_items WHERE video_id=$1", [id]);
      await expect(shareReviewTranscript(payload(hash(bytes)), config, pool, { videos: async () => [metadata()] }, now))
        .rejects.toThrow("Sharing unavailable:");
      expect((await pool.query("SELECT * FROM transcripts")).rows).toEqual(original);
    });
  });
  it("rejects a share snapshot invalidated by Retry while the grant waits for the video lock", async () => {
    await fixture(async (pool, config, bytes, id) => {
      const original = await existingGrant(pool);
      const retry = await pool.connect();
      const held = Promise.withResolvers<number>();
      let pending: Promise<{ error?: unknown }> | undefined;
      try {
        pending = shareReviewTranscript(payload(hash(bytes)), config, pool, {
          videos: async () => {
            await retry.query("BEGIN");
            await retry.query("SELECT id FROM videos WHERE id=$1 FOR UPDATE", [id]);
            await retry.query("UPDATE daily_review_items SET asr_state='queued',artifact_sha256=NULL WHERE video_id=$1", [id]);
            held.resolve((await retry.query("SELECT pg_backend_pid() pid")).rows[0].pid);
            return [metadata()];
          },
        }, now).then(() => ({}), error => ({ error }));
        const pid = await held.promise;
        const deadline = Date.now() + 5000;
        let waiting = false;
        while (Date.now() < deadline) {
          const { rows: [state] } = await pool.query(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) waiting", [pid]);
          if (state.waiting) { waiting = true; break; }
        }
        expect(waiting).toBe(true);
        await retry.query("COMMIT");
        expect((await pending).error).toBeInstanceOf(Error);
        expect(String((await pending).error)).toContain("Refresh required:");
        expect((await pool.query("SELECT * FROM transcripts")).rows).toEqual(original);
      } finally {
        await retry.query("ROLLBACK");
        retry.release();
        await pending;
      }
    });
  });
});
