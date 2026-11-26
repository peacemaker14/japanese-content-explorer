import Link from "next/link";
import { notFound, unstable_rethrow } from "next/navigation";
import { ReviewWorkspace } from "@/components/review/ReviewWorkspace";
import { getReviewWorkspace, requireReviewPageAccess } from "@/lib/local-review";
import { youtubeIdPattern } from "@/lib/taxonomy";
import { headers } from "next/headers";
import { isLocalReviewRequest } from "@/lib/local-review-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title: "Local video review", robots: { index: false, follow: false } };

export default async function ReviewItemPage({ params, searchParams }: {
  params: Promise<{ youtubeId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Guard even malformed IDs before private configuration can be loaded.
  if (!isLocalReviewRequest(await headers())) notFound();
  const { youtubeId } = await params;
  if (!youtubeIdPattern.test(youtubeId)) notFound();
  await requireReviewPageAccess(`/review/${youtubeId}`);
  const raw = await searchParams;
  let result;
  try { result = await getReviewWorkspace(youtubeId); }
  catch (error) {
    unstable_rethrow(error);
    return <section className="review-empty"><h1>Review unavailable</h1><p>The selected local configuration, database or artifact could not be read. Check the local service and refresh. No decisions were changed.</p><Link className="back-link" href={`/review/${youtubeId}`}>Retry review</Link><Link className="back-link" href="/review">Back to queue</Link></section>;
  }
  return <ReviewWorkspace {...result} notice={raw.notice === "deferred" ? "deferred" : undefined} />;
}
