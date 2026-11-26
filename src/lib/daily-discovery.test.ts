import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { hasTestDatabase, withTestDatabase } from "../../tests/database";
import { discoverDaily } from "./daily-discovery";
import type { IngestionClient } from "./ingestion";
import { taxonomy } from "./taxonomy";
import { YouTubeApiError } from "./youtube/client";

const date = "2026-11-04";
const now = () => new Date(`${date}T12:00:00Z`);
function raw(id: string, day = 1) {
  return {
    id,
    snippet: { title: "Japanese source title", description: "Source metadata", channelId: "UCtest",
      channelTitle: "Creator", publishedAt: `2026-10-${String(day).padStart(2, "0")}T00:00:00Z`, defaultAudioLanguage: "ja-JP" },
    status: { privacyStatus: "public", embeddable: true, madeForKids: false, license: "creativeCommon" },
    contentDetails: { duration: "PT10M" },
  };
}
function clientWith(ids: string[]): IngestionClient {
  return {
    requestCount: 0,
    async search() { this.requestCount++; return { ids, nextPageToken: "must-not-follow" }; },
    async videos(batch) { this.requestCount++; return batch.map((id) => raw(id)); },
  };
}
async function claim(pool: Pool, count = 0) {
  const runId = randomUUID();
  const leaseToken = randomUUID();
  await pool.query(
    `INSERT INTO daily_pipeline_runs(id,local_date,timezone,lease_token,lease_until,new_video_count)
     VALUES($1,$2,'UTC',$3,now()+interval '120 seconds',$4)`, [runId, date, leaseToken, count],
  );
  return { pool, runId, leaseToken, localDate: date, timezone: "UTC", now };
}

// Real isolated SQL transactions, controlled official-client responses, no network/production data.
describe.skipIf(!hasTestDatabase)("daily discovery with isolated PostgreSQL", () => {
  it("caps actual new inserts at ten, merges all provenance, and cannot repeat started discovery", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const ids = Array.from({ length: 63 }, (_, i) => `v${String(i).padStart(10, "0")}`);
      const client = clientWith(ids);
      const search = vi.spyOn(client, "search");
      const videos = vi.spyOn(client, "videos");
      expect(await discoverDaily({ ...options, client })).toEqual({ state: "completed", inserted: 10, errorCode: null });
      expect(search).toHaveBeenCalledTimes(10);
      for (const [request] of search.mock.calls) expect(request).toMatchObject({ order: "date", videoLicense: "creativeCommon" });
      expect(videos.mock.calls.map(([batch]) => batch.length)).toEqual([50, 13]);
      expect((await pool.query("SELECT count(*)::int AS n FROM daily_review_items")).rows[0].n).toBe(10);
      expect((await pool.query("SELECT count(*)::int AS n FROM video_sources")).rows[0].n).toBe(100);
      expect((await pool.query("SELECT count(*)::int AS n FROM video_interests WHERE NOT reviewed AND source='query'")).rows[0].n).toBe(50);
      expect((await pool.query("SELECT DISTINCT status,difficulty,language_status FROM videos")).rows).toEqual([
        { status: "candidate", difficulty: "unassessed", language_status: "likely_ja" },
      ]);
      expect((await pool.query("SELECT DISTINCT license_status FROM daily_review_items")).rows).toEqual([{ license_status: "creativeCommon" }]);
      expect((await pool.query("SELECT count(*)::int AS n FROM transcripts")).rows[0].n).toBe(0);
      expect(await discoverDaily({ ...options, client })).toEqual({ state: "completed", inserted: 0, errorCode: null });
      expect(search).toHaveBeenCalledTimes(10);
      expect((await pool.query("SELECT new_video_count FROM daily_pipeline_runs")).rows[0].new_video_count).toBe(10);
    });
  });

  it("allocates two taxonomy-order passes before globally filling scarcity, newest first with ID ties", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const groups = taxonomy.map((_, group) => Array.from({ length: 3 }, (_, index) => `v${group}${String(index).padStart(9, "0")}`));
      const client = clientWith([]);
      client.search = async ({ query }) => {
        client.requestCount++;
        return { ids: groups[taxonomy.findIndex((item) => item.queries.some((value) => value === query))] };
      };
      client.videos = async (batch) => { client.requestCount++; return batch.map((id) => raw(id, Number(id[1]) + 1)); };
      await discoverDaily({ ...options, client });
      const actual = (await pool.query("SELECT youtube_id FROM videos ORDER BY id")).rows.map((row) => row.youtube_id);
      expect(actual).toEqual([...groups.map((ids) => ids[0]), ...groups.map((ids) => ids[1])]);
    });
  });

  it("does not enrich any existing published/hidden ID or alter its decisions and sources", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      await pool.query(`INSERT INTO videos(youtube_id,title,description,channel_id,channel_title,published_at,
        duration_seconds,embeddable,status,language_status,difficulty,reviewed_at,review_note)
        VALUES('published01','Original','Original','UCtest','Creator',now(),600,true,'published','verified_ja','advanced',now(),'Owner note'),
        ('hidden00001','Hidden','Original','UCtest','Creator',now(),600,true,'hidden','verified_ja','advanced',now(),'Rejected')`);
      const before = (await pool.query("SELECT * FROM videos ORDER BY id")).rows;
      const client = clientWith(["published01", "hidden00001", "newvideo001"]);
      const videos = vi.spyOn(client, "videos");
      expect(await discoverDaily({ ...options, client })).toMatchObject({ state: "completed", inserted: 1 });
      expect(videos.mock.calls[0][0]).toEqual(["newvideo001"]);
      expect((await pool.query("SELECT * FROM videos WHERE youtube_id=ANY($1) ORDER BY id", [["published01", "hidden00001"]])).rows).toEqual(before);
      expect((await pool.query("SELECT count(*)::int AS n FROM video_sources s JOIN videos v ON v.id=s.video_id WHERE v.youtube_id IN ('published01','hidden00001')")).rows[0].n).toBe(0);
    });
  });

  it("retains scarcity and rejects absent/unsupported license, non-Japanese or absent audio, MFK and duration violations", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const ids = Array.from({ length: 9 }, (_, i) => `v${String(i).padStart(10, "0")}`);
      const client = clientWith(ids);
      client.videos = async () => {
        client.requestCount++;
        const good = raw(ids[0]);
        return [good,
          { ...raw(ids[1]), status: { ...good.status, license: undefined } },
          { ...raw(ids[2]), status: { ...good.status, license: "youtube" } },
          { ...raw(ids[3]), status: { ...good.status, license: "unsupported" } },
          { ...raw(ids[4]), snippet: { ...good.snippet, defaultAudioLanguage: "en" } },
          { ...raw(ids[5]), snippet: { ...good.snippet, defaultAudioLanguage: undefined } },
          { ...raw(ids[6]), status: { ...good.status, madeForKids: true } },
          { ...raw(ids[7]), status: { ...good.status, madeForKids: undefined } },
          { ...raw(ids[8]), contentDetails: { duration: "PT21M" } },
        ];
      };
      expect(await discoverDaily({ ...options, client })).toEqual({ state: "completed", inserted: 1, errorCode: null });
      expect((await pool.query("SELECT rejected_count FROM ingestion_runs")).rows[0].rejected_count).toBe(8);
    });
  });

  it("takes the next already-enriched record on an insert race and respects remaining daily slots", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool, 9);
      const client = clientWith(["racevideo01", "nextvideo01"]);
      client.videos = async (batch) => {
        client.requestCount++;
        await pool.query(`INSERT INTO videos(youtube_id,title,description,channel_id,channel_title,published_at,
          duration_seconds,embeddable,status) VALUES('racevideo01','Race owner title','','UCtest','Creator',now(),600,true,'hidden')`);
        return batch.map((id) => raw(id, id === "racevideo01" ? 2 : 1));
      };
      expect(await discoverDaily({ ...options, client })).toMatchObject({ inserted: 1 });
      expect((await pool.query("SELECT youtube_id FROM daily_review_items q JOIN videos v ON v.id=q.video_id")).rows).toEqual([{ youtube_id: "nextvideo01" }]);
      expect((await pool.query("SELECT title,status FROM videos WHERE youtube_id='racevideo01'")).rows[0]).toEqual({ title: "Race owner title", status: "hidden" });
      expect((await pool.query("SELECT new_video_count FROM daily_pipeline_runs")).rows[0].new_video_count).toBe(10);
    });
  });

  it("commits enriched work as partial without counting an unprocessed batch as rejected", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const ids = Array.from({ length: 51 }, (_, i) => `v${String(i).padStart(10, "0")}`);
      const client = clientWith(ids);
      let enrichments = 0;
      client.videos = async (batch) => {
        client.requestCount++;
        if (++enrichments === 2) throw new YouTubeApiError("quotaExceeded");
        return batch.map((id) => raw(id));
      };
      expect(await discoverDaily({ ...options, client })).toEqual({ state: "partial", inserted: 10, errorCode: "youtube_quota" });
      expect((await pool.query("SELECT status,query_count,request_count,rejected_count,inserted_count FROM ingestion_runs")).rows[0])
        .toEqual({ status: "partial", query_count: 10, request_count: 12, rejected_count: 0, inserted_count: 10 });
      expect(await discoverDaily({ ...options, client })).toMatchObject({ state: "partial", inserted: 0 });
    });
  });

  it("starts once under concurrency and fences a superseded worker before any insert", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const client = clientWith(["abcdefghijk"]);
      client.search = async () => { client.requestCount++; entered.resolve(); await gate.promise; return { ids: ["abcdefghijk"] }; };
      const first = discoverDaily({ ...options, client });
      await entered.promise;
      const otherClient = clientWith([]);
      expect(await discoverDaily({ ...options, client: otherClient })).toMatchObject({ state: "running", inserted: 0 });
      expect(otherClient.requestCount).toBe(0);
      await pool.query("UPDATE daily_pipeline_runs SET lease_token=$1", [randomUUID()]);
      gate.resolve();
      expect(await first).toEqual({ state: "interrupted", inserted: 0, errorCode: "lease_lost" });
      expect((await pool.query("SELECT count(*)::int AS n FROM videos")).rows[0].n).toBe(0);
      expect((await pool.query("SELECT status FROM ingestion_runs")).rows[0].status).toBe("running");
    });
  });

  it("refuses expired leases before API calls and refuses a date rollover after enrichment", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const client = clientWith(["abcdefghijk"]);
      await pool.query("UPDATE daily_pipeline_runs SET lease_until=now()-interval '1 second'");
      expect(await discoverDaily({ ...options, client })).toMatchObject({ errorCode: "lease_lost" });
      expect(client.requestCount).toBe(0);
      await pool.query("UPDATE daily_pipeline_runs SET lease_until=now()+interval '120 seconds'");
      let clock = now();
      client.videos = async (batch) => { client.requestCount++; clock = new Date("2026-11-05T00:00:00Z"); return batch.map((id) => raw(id)); };
      expect(await discoverDaily({ ...options, client, now: () => clock })).toEqual({ state: "interrupted", inserted: 0, errorCode: "local_date_changed" });
      expect((await pool.query("SELECT count(*)::int AS n FROM videos")).rows[0].n).toBe(0);
      expect((await pool.query("SELECT status,error_message FROM ingestion_runs")).rows[0]).toEqual({
        status: "failed", error_message: "Daily collection interrupted; request counters may be incomplete.",
      });
    });
  });

  it("rolls back all candidate/source/queue writes when the atomic commit fails", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      await pool.query(`CREATE FUNCTION reject_daily_queue() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'queue rejected'; END $$`);
      await pool.query("CREATE TRIGGER reject_daily_queue BEFORE INSERT ON daily_review_items FOR EACH ROW EXECUTE FUNCTION reject_daily_queue()");
      await expect(discoverDaily({ ...options, client: clientWith(["abcdefghijk"]) })).rejects.toThrow();
      for (const table of ["videos", "video_sources", "video_interests", "daily_review_items"])
        expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
      expect((await pool.query("SELECT discovery_state,new_video_count FROM daily_pipeline_runs")).rows[0])
        .toEqual({ discovery_state: "running", new_video_count: 0 });
      expect((await pool.query("SELECT status,inserted_count,request_count FROM ingestion_runs")).rows[0])
        .toEqual({ status: "running", inserted_count: 0, request_count: 0 });
    });
  });

  it("rolls back inserts if the local date changes during the final transaction", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      let enriched = false;
      let finalChecks = 0;
      const client = clientWith(["abcdefghijk"]);
      client.videos = async (batch) => { client.requestCount++; enriched = true; return batch.map((id) => raw(id)); };
      const clock = () => enriched && ++finalChecks > 1 ? new Date("2026-11-05T00:00:00Z") : now();
      expect(await discoverDaily({ ...options, client, now: clock }))
        .toEqual({ state: "interrupted", inserted: 0, errorCode: "local_date_changed" });
      for (const table of ["videos", "video_sources", "video_interests", "daily_review_items"])
        expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
      expect((await pool.query("SELECT status,inserted_count FROM ingestion_runs")).rows[0])
        .toEqual({ status: "failed", inserted_count: 0 });
    });
  });

  it("leaves recovery to the owner after a lease expires during enrichment", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const client = clientWith(["abcdefghijk"]);
      client.videos = async (batch) => {
        client.requestCount++;
        await pool.query("UPDATE daily_pipeline_runs SET lease_until=now()-interval '1 second'");
        return batch.map((id) => raw(id));
      };
      expect(await discoverDaily({ ...options, client })).toEqual({ state: "interrupted", inserted: 0, errorCode: "lease_lost" });
      expect((await pool.query("SELECT count(*)::int AS n FROM videos")).rows[0].n).toBe(0);
      expect((await pool.query("SELECT status FROM ingestion_runs")).rows[0].status).toBe("running");
    });
  });

  it("records only sanitized failure codes and never repeats failed discovery", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      const client = clientWith([]);
      client.search = async () => { client.requestCount++; throw new Error("secret URL and token"); };
      expect(await discoverDaily({ ...options, client })).toEqual({ state: "failed", inserted: 0, errorCode: "discovery_failed" });
      expect((await pool.query("SELECT status,error_message FROM ingestion_runs")).rows[0])
        .toEqual({ status: "failed", error_message: "Daily collection failed: discovery_failed." });
      await discoverDaily({ ...options, client });
      expect(client.requestCount).toBe(1);
    });
  });

  it("enforces an absolute five-minute deadline and sanitizes failed searches", async () => {
    await withTestDatabase(async (pool) => {
      const options = await claim(pool);
      let clock = now();
      const client = clientWith([]);
      client.search = async () => { client.requestCount++; clock = new Date(clock.getTime() + 5 * 60_000); return { ids: [] }; };
      expect(await discoverDaily({ ...options, client, now: () => clock })).toEqual({ state: "failed", inserted: 0, errorCode: "discovery_deadline" });
      expect(client.requestCount).toBe(1);
      expect((await pool.query("SELECT request_count,query_count FROM ingestion_runs")).rows[0]).toEqual({ request_count: 1, query_count: 1 });
    });
  });
});
