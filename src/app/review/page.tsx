import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import { ReviewQueue } from "@/components/review/ReviewQueue";
import { getReviewQueue, requireReviewPageAccess } from "@/lib/local-review";
import type { CurationStatus } from "@/lib/curation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title: "Local review", robots: { index: false, follow: false } };

export default async function ReviewPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireReviewPageAccess("/review");
  const raw = await searchParams;
  const state: CurationStatus = raw.state === "published" || raw.state === "hidden" ? raw.state : "candidate";
  if (raw.cursor !== undefined && typeof raw.cursor !== "string")
    return <section className="review-empty"><h1>Invalid review cursor</h1><p>Open the queue from its first page.</p><Link className="back-link" href={`/review?state=${state}`}>Reset queue</Link></section>;
  let result;
  try { result = await getReviewQueue(state, raw.cursor ?? null); }
  catch (error) {
    unstable_rethrow(error);
    const invalid = error instanceof Error && error.message === "Invalid review cursor.";
    return <section className="review-empty"><h1>{invalid ? "Invalid review cursor" : "Review queue unavailable"}</h1><p>{invalid ? "This page link is invalid. Open the queue from its first page." : "The selected local configuration or database could not be read. Check the local service, then retry. No decisions were changed."}</p><Link className="back-link" href={`/review?state=${state}`}>{invalid ? "Reset queue" : "Retry queue"}</Link></section>;
  }
  return <ReviewQueue {...result} state={state} notice={typeof raw.notice === "string" ? raw.notice : undefined} />;
}
