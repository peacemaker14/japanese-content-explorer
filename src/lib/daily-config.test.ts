import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadDailyConfig, checkDailyDatabase } from "./daily-config";
import { hasTestDatabase, withTestDatabase } from "../../tests/database";

async function configFixture(work: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "yorimichi-config-"));
  try {
    await writeFile(path.join(root, "daily.env"), "DAILY_DATABASE_ENV=db.env\nDAILY_WHISPER_PYTHON=/usr/bin/python3\nDAILY_OUTPUT_DIR=out\nDAILY_ENVIRONMENT=test\n", { mode: 0o600 });
    await writeFile(path.join(root, "db.env"), "DATABASE_URL=postgresql://user:secret@example.invalid/test\nYOUTUBE_API_KEY=selected\nSITE_URL=https://example.invalid\n", { mode: 0o600 });
    await work(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

describe("explicit private daily configuration", () => {
  it("isolates selected credentials and preserves Vercel denial", async () => {
    await configFixture(async (root) => {
      const config = await loadDailyConfig(root, { DAILY_CONFIG_FILE: "daily.env", DATABASE_URL: "wrong", SITE_URL: "wrong", HF_TOKEN: "secret", VERCEL: "1", LOCAL_REVIEW_ENABLED: "1", HOME: "/home/owner" });
      expect(config.databaseUrl).toContain("example.invalid/test");
      expect(config.outputDir).toBe(path.join(root, "out"));
      expect(config.childEnv.VERCEL).toBe("1");
      expect(config.childEnv).not.toHaveProperty("DATABASE_URL");
      expect(config.childEnv).not.toHaveProperty("HF_TOKEN");
      expect(config.childEnv).not.toHaveProperty("LOCAL_REVIEW_ENABLED");
    });
  });
  it("refuses missing selected configuration instead of loading development env", async () => {
    await configFixture(async (root) => {
      await expect(loadDailyConfig(root, {})).rejects.toThrow("daily_config_unavailable");
    });
  });
});
describe.skipIf(!hasTestDatabase)("daily database schema", () => {
  it("enforces one local date and immutable daily limits in an isolated schema", async () => {
    await withTestDatabase(async (pool) => {
      await checkDailyDatabase(pool);
      await pool.query("INSERT INTO daily_pipeline_runs(local_date,timezone) VALUES('2026-01-01','Asia/Jakarta')");
      await expect(pool.query("INSERT INTO daily_pipeline_runs(local_date,timezone) VALUES('2026-01-01','Asia/Jakarta')")).rejects.toThrow();
      await expect(pool.query("UPDATE daily_pipeline_runs SET asr_attempt_count=11")).rejects.toThrow();
      await expect(pool.query("UPDATE daily_pipeline_runs SET new_video_count=-1")).rejects.toThrow();
    });
  });
});
