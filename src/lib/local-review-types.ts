import type { CurationDecision } from "./curation";
import type { Transcript } from "./transcript-types";

export type AsrState = "queued" | "running" | "ready" | "no_speech" | "failed" | "blocked" | "skipped";
export interface ReviewItem extends CurationDecision {
  reviewedAt: string | null;
  enqueuedAt: string;
  asrState: AsrState;
  errorCode: string | null;
  artifactSha256: string | null;
  model: string | null;
  modelRevision: string | null;
  licenseStatus: "creativeCommon" | null;
  licenseCheckedAt: string | null;
  hasSharedTranscript: boolean;
  context: {
    title: string;
    channel: string;
    watchUrl: string;
    thumbnailUrl: string | null;
    durationSeconds: number;
    defaultAudioLanguage: string | null;
    madeForKids: boolean | null;
    embeddable: boolean;
    metadataUpdatedAt: string;
    querySuggestions: string[];
  };
}
export interface ReviewPage { items: ReviewItem[]; nextCursor: string | null }
export interface ReviewArtifact {
  status: "valid" | "missing" | "invalid" | "no_speech";
  artifactSha256: string | null;
  transcript: Pick<Transcript, "videoId" | "visibility" | "segments"> | null;
  qualityWarnings: string[];
  errorCode: string | null;
  model: string | null;
  modelRevision: string | null;
}
export interface ReviewRunSummary {
  localDate: string;
  timezone: string;
  status: string;
  discoveryState: string;
  newVideoCount: number;
  asrAttemptCount: number;
  errorCode: string | null;
}
export interface ReviewActionState { error?: string; message?: string; nextUrl?: string }
