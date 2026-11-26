"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { CurationStatus } from "@/lib/curation";
import type { ReviewPage, ReviewRunSummary } from "@/lib/local-review-types";
import { Button } from "@/components/ui/button";
import { DifficultyBadge } from "@/components/DifficultyBadge";
import { VideoThumbnail } from "@/components/VideoThumbnail";
import { VideoPlayer } from "@/components/VideoPlayer";

const tabs = [ ["candidate", "Pending"], ["published", "Published"], ["hidden", "Rejected"] ] as const;
export function ReviewQueue({ page, state, environment, lastRun, notice }: {
  page: ReviewPage; state: CurationStatus; environment: "production" | "test";
  lastRun: ReviewRunSummary | null; notice?: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const base = `/review?state=${state}`;
  return <section className="review-screen" aria-labelledby="review-title">
    <header className="review-heading">
      <div><h1 id="review-title">Local review</h1><p>Owner decisions only. Daily collection never publishes videos or shares text.</p></div>
      <strong className="review-environment">{environment === "test" ? "Test environment" : "Production environment"}</strong>
    </header>
    {notice === "deferred" && <p className="review-feedback" role="status">No publication change. The candidate was left for later.</p>}
    <section className="review-run" aria-label="Last daily run">
      <h2>Last daily run</h2>
      {lastRun ? <><dl>
        <div><dt>Date</dt><dd>{lastRun.localDate} ({lastRun.timezone})</dd></div>
        <div><dt>Run</dt><dd>{lastRun.status}</dd></div>
        <div><dt>Discovery</dt><dd>{lastRun.discoveryState}</dd></div>
        <div><dt>New candidates</dt><dd>{lastRun.newVideoCount} / 10</dd></div>
        <div><dt>ASR attempts</dt><dd>{lastRun.asrAttemptCount} / 10</dd></div>
      </dl>{lastRun.errorCode && <p className="helper">Run issue: {lastRun.errorCode}</p>}</> : <p className="helper">No daily run has been recorded.</p>}
    </section>
    <div className="review-toolbar">
      <nav className="review-tabs" aria-label="Review status">{tabs.map(([value, label]) =>
        <Link key={value} href={`/review?state=${value}`} prefetch={false} aria-current={state === value ? "page" : undefined}>{label}</Link>
      )}</nav>
      <Button variant="outline" disabled={pending} onClick={() => startTransition(() => router.refresh())}>{pending ? "Refreshing…" : "Refresh queue"}</Button>
    </div>
    <div aria-busy={pending}>
      {page.items.length ? <ul className="review-list">{page.items.map((item) => {
        const previewing = previewId === item.youtubeId;
        const previewRegion = `review-preview-${item.youtubeId}`;
        return <li key={item.youtubeId}>
          <button className="review-thumbnail-button" type="button"
            aria-label={`Preview video: ${item.context.title}`} aria-expanded={previewing}
            aria-controls={previewing ? previewRegion : undefined}
            onClick={() => setPreviewId(previewing ? null : item.youtubeId)}>
            <VideoThumbnail src={item.context.thumbnailUrl} />
            <span className="review-thumbnail-caption">{previewing ? "Hide preview" : "Preview video"}</span>
          </button>
          <div className="review-list-main"><Link className="review-item-title" href={`/review/${item.youtubeId}`} prefetch={false}>{item.context.title}</Link><p>{item.context.channel}</p></div>
          <div className="review-list-state"><span>ASR: {item.asrState.replaceAll("_", " ")}</span><DifficultyBadge difficulty={item.difficulty} />{item.errorCode && <span className="helper">{item.errorCode}</span>}<Button asChild variant="outline"><Link href={`/review/${item.youtubeId}`} prefetch={false}>Open review</Link></Button></div>
          {previewing && <section className="review-queue-preview" id={previewRegion} aria-label={`Video preview: ${item.context.title}`}>
            <div className="review-toolbar"><h3>Video preview</h3><Button type="button" variant="outline" onClick={() => setPreviewId(null)}>Close preview</Button></div>
            {item.context.embeddable ? <VideoPlayer youtubeId={item.youtubeId} madeForKids={item.context.madeForKids} /> : <p className="helper">Embedded playback is unavailable for this video.</p>}
            <p className="helper"><a href={item.context.watchUrl} target="_blank" rel="noreferrer">Watch original on YouTube</a>. Previewing does not publish the video or share text.</p>
          </section>}
        </li>;
      })}</ul> : <div className="review-empty"><h2>No {tabs.find(([value]) => value === state)?.[1].toLowerCase()} items</h2><p>Only videos from the daily queue appear here. Refresh after a daily run or another owner decision.</p></div>}
    </div>
    <div className="review-toolbar">
      {page.nextCursor && <Button asChild variant="outline"><Link href={`${base}&cursor=${encodeURIComponent(page.nextCursor)}`} prefetch={false}>Load more</Link></Button>}
      <p className="helper">Up to 20 items per page. Refresh reads the current publication and ASR state.</p>
    </div>
  </section>;
}
