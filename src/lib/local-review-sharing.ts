import type { Pool } from "pg";
import { z } from "zod";
import type { DailyConfig } from "./daily-config";
import { isDailyEligible } from "./daily-discovery";
import type { IngestionClient } from "./ingestion";
import { getReviewItem } from "./local-review-core";
import { readReviewArtifact } from "./local-review-files";
import { youtubeIdPattern } from "./taxonomy";
import { applyTranscripts } from "./transcripts-core";
import { normalizeVideo } from "./youtube/normalize";

const shareSchema = z.object({
  youtubeId: z.string().regex(youtubeIdPattern),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/i).transform((value) => value.toLowerCase()),
  qualityConfirmed: z.literal(true),
  permissionNote: z.string().trim().min(1).max(4000),
}).strict();

/** Independent owner action: no worker, video publication or private import calls this. */
export async function shareReviewTranscript(
  input: unknown, config: DailyConfig, pool: Pool, client: Pick<IngestionClient, "videos">,
  now: () => Date = () => new Date(),
): Promise<void> {
  const parsed = shareSchema.safeParse(input);
  if (!parsed.success)
    throw new Error("Sharing unavailable: confirm text quality and provide permission evidence for the displayed artifact.");
  const request = parsed.data;
  const initial = await getReviewItem(request.youtubeId, pool);
  if (!initial || initial.status !== "published")
    throw new Error("Sharing unavailable: publish this queued video independently before sharing its transcript.");
  if (initial.asrState !== "ready" || initial.artifactSha256 !== request.artifactSha256)
    throw new Error("Refresh required: the private transcript snapshot changed or is not ready.");

  let raw: unknown[];
  try {
    raw = await client.videos([request.youtubeId], { deadline: now().getTime() + 35_000 });
  } catch {
    throw new Error("License check failed: fresh official YouTube eligibility could not be confirmed; nothing shared.");
  }
  const checkedAt = now().toISOString();
  const current = raw.length === 1 ? normalizeVideo(raw[0]) : null;
  if (!current || current.youtubeId !== request.youtubeId || !isDailyEligible(current))
    throw new Error("Sharing unavailable: current official metadata must confirm a public, embeddable, Japanese Creative Commons video that is not made for kids.");

  // Re-read queue state after the network request, then open/hash/project the body
  // exactly once. The submitted and queue hashes must both identify those bytes.
  const item = await getReviewItem(request.youtubeId, pool);
  if (!item || item.status !== "published")
    throw new Error("Sharing unavailable: the queued video is no longer published.");
  if (item.asrState !== "ready" || item.artifactSha256 !== request.artifactSha256)
    throw new Error("Refresh required: the private transcript snapshot changed or is not ready.");
  const artifact = await readReviewArtifact(config, item);
  if (artifact.status !== "valid" || !artifact.transcript?.segments.length ||
      artifact.artifactSha256 !== request.artifactSha256)
    throw new Error("Refresh required: the private transcript is missing, invalid or changed; nothing shared.");

  const sourceUrl = `https://www.youtube.com/watch?v=${current.youtubeId}`;
  const attribution = `${current.title} — ${current.channelTitle}. Source: ${sourceUrl}. ` +
    "Machine transcription generated locally with Whisper; audio converted to text and transcript formatting changed. " +
    "Machine-generated output, not a human-reviewed transcription.";
  const permissionNote = `Official YouTube Creative Commons designation checked at ${checkedAt}.\n` +
    `Reviewed artifact SHA-256: ${artifact.artifactSha256}.\n` +
    "Owner explicitly confirmed the displayed text quality for sharing.\n" +
    `Owner permission evidence: ${request.permissionNote}\n` +
    "The video license designation does not establish independent rights to third-party material.";
  await applyTranscripts([{
    videoId: request.youtubeId, source: "whisper", visibility: "public", sharingPermission: "granted",
    segments: artifact.transcript.segments, permissionNote, attribution,
    licenseUrl: "https://support.google.com/youtube/answer/2797468",
  }], pool, { requirePublicVideo: true, expectedDailyArtifacts: { [request.youtubeId]: request.artifactSha256 } });
}
