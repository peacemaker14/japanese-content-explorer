import "server-only";

import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { CONSENT_COOKIE } from "./consent";
import { isLocalReviewRequest } from "./local-review-access";
import { youtubeIdPattern } from "./taxonomy";
import { loadDailyConfig, createDailyResources, type DailyConfig } from "./daily-config";
import { listReviewItems, getLastReviewRun, getReviewItem, decideReview, deferReview, retryReview } from "./local-review-core";
import { readReviewArtifact } from "./local-review-files";
import { shareReviewTranscript } from "./local-review-sharing";
import type { IngestionClient } from "./ingestion";
import type { Pool } from "pg";
import type { CurationDecision, CurationStatus } from "./curation";

export type { ReviewItem, ReviewPage, ReviewArtifact, ReviewRunSummary, ReviewActionState } from "./local-review-types";

/** Call before parsing or touching private configuration, data or artifacts. */
export async function requireLocalReviewAccess(mutation = false): Promise<void> {
  if (!isLocalReviewRequest(await headers(), process.env, mutation)) {
    if (!mutation) notFound();
    throw new Error("Local review access denied.");
  }
  if ((await cookies()).get(CONSENT_COOKIE)?.value !== "1")
    throw new Error("Acknowledge privacy and terms before reviewing.");
}

export async function requireReviewPageAccess(next: string): Promise<void> {
  if (!isLocalReviewRequest(await headers())) notFound();
  if ((await cookies()).get(CONSENT_COOKIE)?.value !== "1")
    redirect(`/welcome?next=${encodeURIComponent(next)}`);
}

async function withResources<T>(
  mutation: boolean,
  work: (config: DailyConfig, pool: Pool, client: Pick<IngestionClient, "videos">) => Promise<T>,
): Promise<T> {
  await requireLocalReviewAccess(mutation);
  const config = await loadDailyConfig();
  const { pool, client } = createDailyResources(config);
  try { return await work(config, pool, client); }
  finally { await pool.end(); }
}

export async function getReviewQueue(state: CurationStatus, cursor: string | null) {
  return withResources(false, async (config, pool) => {
    const [page, lastRun] = await Promise.all([listReviewItems(state, cursor, pool), getLastReviewRun(pool)]);
    return { page, environment: config.environment, lastRun };
  });
}

export async function getReviewWorkspace(youtubeId: string) {
  await requireLocalReviewAccess();
  if (!youtubeIdPattern.test(youtubeId)) notFound();
  return withResources(false, async (config, pool) => {
    const item = await getReviewItem(youtubeId, pool);
    if (!item) notFound();
    const artifact = await readReviewArtifact(config, item);
    return { item, artifact, environment: config.environment };
  });
}

export async function submitReviewDecision(input: {
  decision: CurationDecision; expectedReviewedAt: string | null; observedJapanese: boolean;
}) {
  return withResources(true, async (_config, pool) => {
    await decideReview(input, pool);
  });
}

export async function deferReviewItem(youtubeId: string) {
  return withResources(true, async (_config, pool) => {
    return deferReview(youtubeId, pool);
  });
}

export async function retryReviewItem(youtubeId: string) {
  return withResources(true, async (config, pool) => {
    await retryReview(youtubeId, config, pool);
  });
}

export async function submitTranscriptShare(input: unknown): Promise<void> {
  return withResources(true, async (config, pool, client) => {
    await shareReviewTranscript(input, config, pool, client);
  });
}
