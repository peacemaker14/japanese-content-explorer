"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { validateCuration } from "@/lib/curation";
import { difficultyValues } from "@/lib/difficulty";
import { youtubeIdPattern } from "@/lib/taxonomy";
import { requireLocalReviewAccess, submitReviewDecision, deferReviewItem, retryReviewItem, submitTranscriptShare } from "@/lib/local-review";
import type { ReviewActionState } from "@/lib/local-review-types";

const idSchema = z.object({ youtubeId: z.string().regex(youtubeIdPattern) }).strict();
const decisionSchema = z.object({
  decision: z.object({
    youtubeId: z.string().regex(youtubeIdPattern),
    status: z.enum(["candidate", "published", "hidden"]),
    interests: z.array(z.string().max(80)).max(5),
    subtopics: z.array(z.string().max(100)).max(20),
    format: z.enum(["review", "tutorial", "vlog", "interview", "other"]).nullable(),
    languageStatus: z.enum(["unverified", "likely_ja", "verified_ja"]),
    difficulty: z.enum(difficultyValues),
    reviewNote: z.string().trim().min(1).max(4000),
  }).strict(),
  expectedReviewedAt: z.string().min(1).max(100).nullable(),
  observedJapanese: z.boolean(),
}).strict();
const transcriptShareSchema = z.object({
  youtubeId: z.string().regex(youtubeIdPattern),
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  qualityConfirmed: z.literal(true),
  permissionNote: z.string().trim().min(1).max(4000),
}).strict();

function failure(error: unknown): ReviewActionState {
  if (error instanceof Error && error.message.startsWith("Refresh required:"))
    return { error: "Refresh required. This item changed or can no longer be edited. Your inputs are kept; refresh before trying again." };
  return { error: "The review could not be saved. Your inputs are kept. Check the local service and retry, or refresh if this item changed." };
}

export async function reviewDecisionAction(payload: unknown): Promise<ReviewActionState> {
  try { await requireLocalReviewAccess(true); }
  catch { return { error: "Local review access or privacy acknowledgment is required. No changes were made." }; }
  const parsed = decisionSchema.safeParse(payload);
  if (!parsed.success) return { error: "Check the review fields and add an owner note (up to 4,000 characters). No changes were made." };
  const input = parsed.data;
  if (input.decision.languageStatus === "verified_ja" && !input.observedJapanese)
    return { error: "Confirm that you personally observed Japanese speech or text, and describe that observation in your note." };
  try { validateCuration([input.decision]); }
  catch { return { error: "Check your topics and language evidence. Publishing requires at least one reviewed interest and Japanese evidence; subtopics must belong to a selected interest." }; }
  try {
    await submitReviewDecision(input);
    revalidatePath("/review");
    revalidatePath(`/review/${input.decision.youtubeId}`);
    return { message: input.decision.status === "hidden" ? "Video rejected and hidden. No transcript permission was changed." : input.decision.status === "published" ? "Video published. Transcript sharing is a separate owner decision; this action did not share text." : "Review saved. The video remains a private candidate; no text was shared." };
  } catch (error) { return failure(error); }
}

export async function deferReviewAction(payload: unknown): Promise<ReviewActionState> {
  try { await requireLocalReviewAccess(true); }
  catch { return { error: "Local review access or privacy acknowledgment is required. No changes were made." }; }
  const parsed = idSchema.safeParse(payload);
  if (!parsed.success) return { error: "Invalid video. Refresh the queue." };
  try {
    const nextId = await deferReviewItem(parsed.data.youtubeId);
    const message = "No publication change. The candidate was left for later.";
    return { message, nextUrl: nextId ? `/review/${nextId}?notice=deferred` : "/review?notice=deferred" };
  } catch (error) { return failure(error); }
}

export async function retryReviewAction(payload: unknown): Promise<ReviewActionState> {
  try { await requireLocalReviewAccess(true); }
  catch { return { error: "Local review access or privacy acknowledgment is required. No changes were made." }; }
  const parsed = idSchema.safeParse(payload);
  if (!parsed.success) return { error: "Invalid video. Refresh the queue." };
  try {
    await retryReviewItem(parsed.data.youtubeId);
    revalidatePath("/review");
    revalidatePath(`/review/${parsed.data.youtubeId}`);
    return { message: "Queued for the next daily run. A manual daily run can use any remaining attempts today. Nothing was published or shared." };
  } catch (error) { return failure(error); }
}

export async function shareTranscriptAction(payload: unknown): Promise<ReviewActionState> {
  try { await requireLocalReviewAccess(true); }
  catch { return { error: "Local review access or privacy acknowledgment is required. No changes were made." }; }
  const parsed = transcriptShareSchema.safeParse(payload);
  if (!parsed.success)
    return { error: "Confirm the quality of this displayed text and add permission evidence (up to 4,000 characters). A valid transcript snapshot is required. No text was shared." };
  try {
    await submitTranscriptShare(parsed.data);
    revalidatePath("/review");
    revalidatePath(`/review/${parsed.data.youtubeId}`);
    revalidatePath(`/videos/${parsed.data.youtubeId}`);
    revalidatePath("/");
    revalidatePath("/explore");
    revalidatePath("/interests", "layout");
    revalidatePath("/saved");
    return { message: "This transcript was shared after a fresh Creative Commons eligibility check. Machine-generated provenance is unchanged; this is not a human-reviewed accuracy badge." };
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.startsWith("Refresh required:"))
        return { error: "Refresh required. The displayed transcript changed or is no longer ready. No text was shared. Your inputs are kept; refresh and review the current body before confirming again." };
      if (error.message.startsWith("Sharing unavailable:"))
        return { error: "Sharing is unavailable. The video must still be published and currently Creative Commons, public, embeddable, not made for kids, and Japanese-language eligible. No text was shared. Your inputs are kept; refresh to review its current status." };
      if (error.message.startsWith("License check failed:"))
        return { error: "The fresh YouTube license check could not be completed. No text was shared. Your inputs are kept; check the local service or API quota and retry." };
    }
    return { error: "The transcript could not be shared. Your inputs are kept. Check the local service and retry, or refresh if this output changed." };
  }
}
