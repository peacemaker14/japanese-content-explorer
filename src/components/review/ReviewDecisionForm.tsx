"use client";

import { useId, useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { reviewDecisionAction, deferReviewAction } from "@/app/review/actions";
import type { CurationDecision } from "@/lib/curation";
import type { ReviewItem, ReviewActionState } from "@/lib/local-review-types";
import { taxonomy } from "@/lib/taxonomy";
import { difficultyLabels, difficultyValues } from "@/lib/difficulty";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export function ReviewDecisionForm({ item }: { item: ReviewItem }) {
  const id = useId();
  const router = useRouter();
  const [draft, setDraft] = useState<CurationDecision>({
    youtubeId: item.youtubeId, status: item.status, interests: item.interests,
    subtopics: item.subtopics, format: item.format, languageStatus: item.languageStatus,
    difficulty: item.difficulty ?? "unassessed", reviewNote: item.reviewNote ?? "",
  });
  const [observedJapanese, setObservedJapanese] = useState(false);
  const [confirmedReject, setConfirmedReject] = useState(false);
  const [result, setResult] = useState<ReviewActionState>({});
  const [pending, startTransition] = useTransition();
  function update<K extends keyof CurationDecision>(key: K, value: CurationDecision[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }
  function toggleInterest(slug: string, selected: boolean) {
    setDraft((current) => ({ ...current,
      interests: selected ? [...current.interests, slug] : current.interests.filter((value) => value !== slug),
      subtopics: selected ? current.subtopics : current.subtopics.filter((value) => !value.startsWith(`${slug}/`)),
    }));
  }
  function save(status: CurationDecision["status"]) {
    startTransition(async () => {
      try {
        const response = await reviewDecisionAction({ decision: { ...draft, status }, expectedReviewedAt: item.reviewedAt, observedJapanese });
        setResult(response);
        if (!response.error) router.refresh();
      } catch { setResult({ error: "The local service could not be reached. Your inputs are kept; retry when it is available." }); }
    });
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save(item.status === "candidate" ? "published" : item.status);
  }
  return <form className="review-decision" onSubmit={submit} aria-labelledby={`${id}-heading`}>
    <h2 id={`${id}-heading`}>Video decision</h2>
    <p className="helper">Current status: {item.status === "hidden" ? "Rejected (hidden)" : item.status}. Publishing a video does not share its transcript.</p>
    <fieldset disabled={pending} className="review-fields">
      <fieldset className="review-topic-fields"><legend>Reviewed interests</legend>
        {taxonomy.map((interest) => <div key={interest.slug}>
          <label className="checkbox-label" htmlFor={`${id}-${interest.slug}`}><Checkbox id={`${id}-${interest.slug}`} checked={draft.interests.includes(interest.slug)} onCheckedChange={(value) => toggleInterest(interest.slug, value === true)} />{interest.name}</label>
          {draft.interests.includes(interest.slug) && <div className="review-subtopics">{interest.subtopics.map(([slug, name]) => {
            const qualified = `${interest.slug}/${slug}`;
            return <label className="checkbox-label" key={qualified} htmlFor={`${id}-${qualified}`}><Checkbox id={`${id}-${qualified}`} checked={draft.subtopics.includes(qualified)} onCheckedChange={(value) => update("subtopics", value === true ? [...draft.subtopics, qualified] : draft.subtopics.filter((entry) => entry !== qualified))} />{name}</label>;
          })}</div>}
        </div>)}
      </fieldset>
      <label className="review-field" htmlFor={`${id}-format`}>Format
        <Select value={draft.format ?? "unset"} onValueChange={(value) => update("format", value === "unset" ? null : value as CurationDecision["format"])}><SelectTrigger id={`${id}-format`}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="unset">Not selected</SelectItem><SelectItem value="review">Review</SelectItem><SelectItem value="tutorial">Tutorial</SelectItem><SelectItem value="vlog">Vlog</SelectItem><SelectItem value="interview">Interview</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent></Select>
      </label>
      <label className="review-field" htmlFor={`${id}-language`}>Japanese evidence
        <Select value={draft.languageStatus} onValueChange={(value) => update("languageStatus", value as CurationDecision["languageStatus"])}><SelectTrigger id={`${id}-language`}><SelectValue /></SelectTrigger><SelectContent><SelectItem value="unverified">Unverified</SelectItem><SelectItem value="likely_ja">Likely Japanese (creator metadata)</SelectItem><SelectItem value="verified_ja">Verified by owner observation</SelectItem></SelectContent></Select>
      </label>
      <p className="helper">Creator audio language: {item.context.defaultAudioLanguage ?? "Unavailable"}. Search titles and machine output alone are not owner verification.</p>
      {draft.languageStatus === "verified_ja" && <label className="checkbox-label" htmlFor={`${id}-observed`}><Checkbox id={`${id}-observed`} checked={observedJapanese} onCheckedChange={(value) => setObservedJapanese(value === true)} />I personally observed Japanese speech or text and describe it below.</label>}
      <fieldset><legend>Difficulty</legend><div className="difficulty-chips review-difficulty">{difficultyValues.map((value) => <Button type="button" key={value} variant="outline" size="sm" className="difficulty-chip" data-difficulty={value} aria-pressed={draft.difficulty === value} aria-current={draft.difficulty === value ? "true" : undefined} onClick={() => update("difficulty", value)}>{difficultyLabels[value]}</Button>)}</div><p className="helper">Keep Unrated unless you have assessed the listening difficulty. No JLPT equivalence.</p></fieldset>
      <label className="review-field" htmlFor={`${id}-note`}>Owner note / rejection reason (required)
        <textarea id={`${id}-note`} className="review-note" required maxLength={4000} rows={4} value={draft.reviewNote} onChange={(event) => update("reviewNote", event.target.value)} placeholder="What did you review? Describe Japanese observations or why this video should be hidden." />
      </label>
      <div className="review-actions">
        <Button type="submit" variant={item.status === "candidate" ? "default" : "outline"}>{pending ? "Saving…" : item.status === "candidate" ? "Publish video" : "Save video decision"}</Button>
        {item.status === "hidden" && <Button type="button" variant="outline" onClick={() => save("published")}>Publish video</Button>}
        {item.status === "candidate" && <Button type="button" variant="ghost" onClick={() => startTransition(async () => {
          try {
            const response = await deferReviewAction({ youtubeId: item.youtubeId });
            setResult(response);
            if (response.nextUrl) router.push(response.nextUrl);
          } catch { setResult({ error: "The local service could not be reached. No publication change was made." }); }
        })}>Review later</Button>}
      </div>
      {item.status !== "hidden" && <div className="review-reject">
        <label className="checkbox-label" htmlFor={`${id}-reject`}><Checkbox id={`${id}-reject`} checked={confirmedReject} onCheckedChange={(value) => setConfirmedReject(value === true)} />I intend to reject and hide this video, not delete it.</label>
        <Button type="button" variant="outline" disabled={!confirmedReject || !draft.reviewNote.trim()} onClick={() => save("hidden")}>Reject video</Button>
      </div>}
    </fieldset>
    {result.error && <div className="review-feedback" role="alert"><p>{result.error}</p>{result.error.startsWith("Refresh required") && <Button type="button" variant="outline" onClick={() => router.refresh()}>Refresh review</Button>}</div>}
    {result.message && <p className="review-feedback" role="status">{result.message}</p>}
  </form>;
}
