"use client";

import Link from "next/link";
import { useCallback, useId, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { VideoPlayer, type VideoPlayerHandle } from "@/components/VideoPlayer";
import { TranscriptWords } from "@/components/TranscriptWords";
import { ReviewDecisionForm } from "./ReviewDecisionForm";
import { TranscriptApprovalForm } from "./TranscriptApprovalForm";
import { Button } from "@/components/ui/button";
import { createTranscriptCueIndex } from "@/lib/transcript-cues";
import type { ReviewItem, ReviewArtifact, ReviewActionState } from "@/lib/local-review-types";
import { retryReviewAction } from "@/app/review/actions";

const artifactMessages = {
  missing: "No local transcript artifact is available. The text cannot be reviewed or shared yet.",
  invalid: "The local artifact is invalid, incompatible or changed. No substitute text is shown. Retry can safely quarantine invalid files before requeueing.",
  no_speech: "Whisper reported no speech. This is a completed private result, not a transcript that can be shared. Retry only if you want another daily attempt.",
  valid: "",
};

export function ReviewWorkspace({ item, artifact, environment, notice }: {
  item: ReviewItem; artifact: ReviewArtifact; environment: "production" | "test"; notice?: string;
}) {
  const id = useId();
  const router = useRouter();
  const player = useRef<VideoPlayerHandle>(null);
  const [time, setTime] = useState<number | null>(null);
  const [ready, setReady] = useState(false);
  const [follow, setFollow] = useState(false);
  const [retryState, setRetryState] = useState<ReviewActionState>({});
  const [pending, startTransition] = useTransition();
  const transcript = artifact.status === "valid" ? artifact.transcript : null;
  const cueIndex = useMemo(() => transcript ? createTranscriptCueIndex(transcript.segments) : null, [transcript]);
  const activeIndex = time !== null ? cueIndex?.at(time) ?? null : null;
  const seek = useCallback((seconds: number) => {
    if (player.current?.seekTo(seconds)) setTime(seconds);
  }, []);
  const pauseFollow = useCallback(() => setFollow(false), []);
  const pauseForDictionary = useCallback(() => {
    player.current?.pause();
  }, []);
  return <section className="review-screen" aria-labelledby="review-workspace-title">
    <div className="review-toolbar"><Link className="back-link" href="/review" prefetch={false}>Back to queue</Link><strong className="review-environment">{environment === "test" ? "Test environment" : "Production environment"}</strong><Button variant="outline" onClick={() => router.refresh()}>Refresh review</Button></div>
    {notice === "deferred" && <p className="review-feedback" role="status">No publication change. The previous candidate was left for later.</p>}
    <header className="review-heading"><div><h1 id="review-workspace-title" lang="ja">{item.context.title}</h1><p>{item.context.channel}</p></div></header>
    <div className="review-workspace">
      <div className="review-media">
        <VideoPlayer ref={player} youtubeId={item.youtubeId} madeForKids={item.context.madeForKids} onTimeChange={setTime} onReadyChange={setReady} />
        <div className="review-toolbar"><a className="back-link" href={`https://www.youtube.com/watch?v=${item.youtubeId}`} target="_blank" rel="noreferrer">Watch original on YouTube</a><span className="helper">ASR: {item.asrState.replaceAll("_", " ")}{item.errorCode ? ` (${item.errorCode})` : ""}</span></div>
        <section className="review-suggestions" aria-label="Unreviewed query suggestions"><h2>Unreviewed suggestions</h2><p className="helper">Query-derived topics are suggestions, not reviewed interests or Japanese-language verification.</p>{item.context.querySuggestions.length ? <ul>{item.context.querySuggestions.map((suggestion) => <li key={suggestion}>{suggestion}</li>)}</ul> : <p className="helper">No query suggestions recorded.</p>}</section>
        <section className="transcript-panel review-transcript" aria-labelledby={`${id}-heading`}>
          <div className="transcript-toolbar"><h2 id={`${id}-heading`}>Private machine output</h2>{transcript && <Button type="button" variant="outline" aria-pressed={follow} aria-controls={`${id}-sentences`} onClick={() => setFollow(!follow)}>Auto-follow: {follow ? "On" : "Off"}</Button>}</div>
          <p className="transcript-status">Whisper machine-generated text, not human reviewed. It may contain errors. This local output is not shared by a video decision.</p>
          {artifact.qualityWarnings.length > 0 && <div className="review-warnings"><h3>Quality warnings</h3><ul>{artifact.qualityWarnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}</ul></div>}
          {transcript ? <><p className="transcript-status" id={`${id}-help`}>{ready ? "Select a timestamp to seek without starting paused playback." : "Seeking is available when the player is ready."} Auto-follow starts off; scrolling or focusing the reader turns it off.</p><TranscriptWords transcript={transcript} activeIndex={activeIndex} canSeek={ready} autoFollow={follow} id={id} onSeek={seek} onInteract={pauseFollow} onDictionaryOpen={pauseForDictionary} /></> : <div className="review-empty"><p>{artifactMessages[artifact.status]}</p>{artifact.errorCode && <p className="helper">Artifact issue: {artifact.errorCode}</p>}{item.asrState === "running" ? <p className="helper">A transcription attempt is running. Refresh after it finishes.</p> : item.status !== "hidden" && <Button type="button" variant="outline" disabled={pending} onClick={() => startTransition(async () => {
            try {
              const response = await retryReviewAction({ youtubeId: item.youtubeId });
              setRetryState(response);
              if (!response.error) router.refresh();
            } catch { setRetryState({ error: "The local service could not be reached. Refresh and retry." }); }
          })}>{pending ? "Preparing retry…" : "Retry transcription"}</Button>}</div>}
          {retryState.error && <p className="review-feedback" role="alert">{retryState.error}</p>}{retryState.message && <p className="review-feedback" role="status">{retryState.message}</p>}
          {artifact.model && <p className="helper">Model: {artifact.model}{artifact.modelRevision ? ` (${artifact.modelRevision})` : ""}</p>}
        </section>
        <TranscriptApprovalForm key={item.youtubeId} item={item} artifact={artifact} />
      </div>
      <ReviewDecisionForm key={item.youtubeId} item={item} />
    </div>
  </section>;
}
