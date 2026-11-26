import { describe, expect, it } from "vitest";
import { isLocalReviewRequest, LOCAL_REVIEW_ORIGIN } from "./local-review-access";
const enabled = { LOCAL_REVIEW_ENABLED: "1", LOCAL_REVIEW_ORIGIN };
describe("local-only review authorization", () => {
  it.each([
    [{}, "127.0.0.1:4318", LOCAL_REVIEW_ORIGIN],
    [{ ...enabled, VERCEL: "1" }, "127.0.0.1:4318", LOCAL_REVIEW_ORIGIN],
    [{ ...enabled, LOCAL_REVIEW_ENABLED: "0" }, "127.0.0.1:4318", LOCAL_REVIEW_ORIGIN],
    [{ ...enabled, LOCAL_REVIEW_ORIGIN: "http://localhost:4318" }, "127.0.0.1:4318", LOCAL_REVIEW_ORIGIN],
    [enabled, "localhost:4318", LOCAL_REVIEW_ORIGIN],
    [enabled, "127.0.0.1:3000", LOCAL_REVIEW_ORIGIN],
    [enabled, "example.invalid", LOCAL_REVIEW_ORIGIN],
    [enabled, "127.0.0.1:4318", "https://example.invalid"],
    [enabled, "127.0.0.1:4318", "null"],
    [enabled, "127.0.0.1:4318", ""],
  ])("denies mutations outside the exact local trust boundary", (env, host, origin) => {
    expect(isLocalReviewRequest(new Headers({host, origin}), env, true)).toBe(false);
  });
  it("permits local reads without Origin but requires it for mutations", () => {
    const headers = new Headers({host: "127.0.0.1:4318"});
    expect(isLocalReviewRequest(headers, enabled)).toBe(true);
    expect(isLocalReviewRequest(headers, enabled, true)).toBe(false);
    headers.set("origin", LOCAL_REVIEW_ORIGIN);
    expect(isLocalReviewRequest(headers, enabled, true)).toBe(true);
  });
});
