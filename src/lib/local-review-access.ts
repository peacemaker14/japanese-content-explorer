export const LOCAL_REVIEW_ORIGIN = "http://127.0.0.1:4318";
export const LOCAL_REVIEW_HOST = "127.0.0.1:4318";

/** Pure and safe for proxy: no configuration, database or private file access. */
export function isLocalReviewRequest(
  headers: Pick<Headers, "get">,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  mutation = false,
): boolean {
  return environment.LOCAL_REVIEW_ENABLED === "1" && environment.VERCEL !== "1" &&
    environment.LOCAL_REVIEW_ORIGIN === LOCAL_REVIEW_ORIGIN &&
    headers.get("host") === LOCAL_REVIEW_HOST &&
    (!mutation || headers.get("origin") === LOCAL_REVIEW_ORIGIN);
}
