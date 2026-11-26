"use client";

import { useId, useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { shareTranscriptAction } from "@/app/review/actions";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import type { ReviewActionState, ReviewArtifact, ReviewItem } from "@/lib/local-review-types";

export function TranscriptApprovalForm({ item, artifact }: { item: ReviewItem; artifact: ReviewArtifact }) {
  const id = useId();
  const router = useRouter();
  const [confirmedHash, setConfirmedHash] = useState<string | null>(null);
  const [permissionNote, setPermissionNote] = useState("");
  const [result, setResult] = useState<ReviewActionState>({});
  const [pending, startTransition] = useTransition();
  const hash = artifact.artifactSha256;
  const hasSpeech = artifact.status === "valid" && !!artifact.transcript?.segments.some((segment) => segment.text.trim().length > 0);
  const matchesSnapshot = !!hash && /^[a-f0-9]{64}$/i.test(hash) && hash === item.artifactSha256;
  const available = item.status === "published" && item.asrState === "ready" && hasSpeech && matchesSnapshot;
  const qualityConfirmed = !!hash && confirmedHash === hash;
  const unavailableReason = item.status !== "published"
    ? "Publish the video first. Publishing alone never shares text; return here for this separate owner action."
    : !hasSpeech
      ? "Sharing is unavailable for missing, invalid or no-speech output. Review the artifact issue above; use Retry transcription where available."
      : item.asrState !== "ready"
        ? "The queue has not marked this output ready. Refresh after transcription or reconciliation finishes."
        : !matchesSnapshot
          ? "Refresh required. This displayed artifact does not match the ready queue snapshot. No text can be shared until they match."
          : null;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || !hash || !qualityConfirmed || !permissionNote.trim() || pending) return;
    startTransition(async () => {
      try {
        const response = await shareTranscriptAction({ youtubeId: item.youtubeId, artifactSha256: hash, qualityConfirmed, permissionNote });
        setResult(response);
        if (!response.error) {
          setConfirmedHash(null);
          router.refresh();
        }
      } catch {
        setResult({ error: "The local service could not be reached. Your inputs are kept; retry when it is available." });
      }
    });
  }

  return <form className="review-sharing" onSubmit={submit} aria-labelledby={`${id}-heading`} aria-describedby={`${id}-scope`}>
    <h2 id={`${id}-heading`}>Share this transcript</h2>
    <p className="helper" id={`${id}-scope`}>Private by default. This separate action shares only the exact machine-generated text displayed above. It does not change machine origin or mark it human reviewed.</p>
    <p className="helper" id={`${id}-license`}>Share checks the current YouTube Creative Commons designation and video eligibility again. A CC designation does not establish ownership of third-party music or other assets; do not assume those rights are covered. <a href="https://support.google.com/youtube/answer/2797468" target="_blank" rel="noreferrer">YouTube licensing guidance</a></p>
    {item.hasSharedTranscript && <p className="review-feedback">A previously authorized shared transcript exists. Share replaces that full transcript and its grant with this current body and new permission evidence. The existing grant is not approval of this private output; review and confirm it explicitly.</p>}
    {unavailableReason && <p className="helper" id={`${id}-unavailable`}>{unavailableReason}</p>}
    {hash && <p className="helper review-artifact-hash">Displayed body SHA-256: <code>{hash}</code></p>}
    <fieldset className="review-fields" disabled={pending || !available} aria-describedby={`${id}-license${unavailableReason ? ` ${id}-unavailable` : ""}`}>
      <legend>Independent owner approval</legend>
      <label className="checkbox-label" htmlFor={`${id}-quality`}><Checkbox id={`${id}-quality`} checked={qualityConfirmed} onCheckedChange={(value) => setConfirmedHash(value === true ? hash : null)} />I have checked this displayed text against the video and explicitly confirm its quality for sharing. This does not make it human-reviewed provenance.</label>
      <label className="review-field" htmlFor={`${id}-permission`}>Permission evidence (required)
        <textarea id={`${id}-permission`} className="review-note" required maxLength={4000} rows={4} value={permissionNote} onChange={(event) => setPermissionNote(event.target.value)} aria-describedby={`${id}-permission-help`} placeholder="Describe the permission evidence you reviewed and why sharing this text is authorized. Do not include secrets." />
      </label>
      <p className="helper" id={`${id}-permission-help`}>Your note, the fresh license-check time and this exact body hash are recorded with the grant and creator/source attribution. No permission or quality confirmation is preselected.</p>
      <div className="review-actions"><Button type="submit" variant={available ? "default" : "outline"} disabled={!qualityConfirmed || !permissionNote.trim()}>{pending ? "Checking license and sharing…" : item.hasSharedTranscript ? "Replace shared transcript" : "Share transcript"}</Button></div>
    </fieldset>
    {result.error && <div className="review-feedback" role="alert"><p>{result.error}</p>{result.error.startsWith("Refresh required") && <Button type="button" variant="outline" onClick={() => router.refresh()}>Refresh review</Button>}</div>}
    {result.message && <p className="review-feedback" role="status">{result.message}</p>}
  </form>;
}
