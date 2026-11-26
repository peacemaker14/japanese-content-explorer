import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  headers: vi.fn(), cookies: vi.fn(), load: vi.fn(), resources: vi.fn(), end: vi.fn(),
  list: vi.fn(), lastRun: vi.fn(), item: vi.fn(), artifact: vi.fn(),
  decide: vi.fn(), defer: vi.fn(), retry: vi.fn(), share: vi.fn(), revalidate: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: mocks.headers, cookies: mocks.cookies }));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new Error("NOT_FOUND"); },
  redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); },
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/daily-config", () => ({ loadDailyConfig: mocks.load, createDailyResources: mocks.resources }));
vi.mock("@/lib/local-review-core", () => ({
  listReviewItems: mocks.list, getLastReviewRun: mocks.lastRun, getReviewItem: mocks.item,
  decideReview: mocks.decide, deferReview: mocks.defer, retryReview: mocks.retry,
}));
vi.mock("@/lib/local-review-files", () => ({ readReviewArtifact: mocks.artifact }));
vi.mock("@/lib/local-review-sharing", () => ({ shareReviewTranscript: mocks.share }));

import { reviewDecisionAction, deferReviewAction, retryReviewAction, shareTranscriptAction } from "./actions";
import { getReviewQueue, getReviewWorkspace, requireReviewPageAccess } from "@/lib/local-review";

const id = "abcdefghijk";
const pool = { end: mocks.end };
const client = { videos: vi.fn() };
const shareInput = () => ({
  youtubeId: id, artifactSha256: "a".repeat(64), qualityConfirmed: true,
  permissionNote: "Owner checked the current creator CC designation and reviewed this exact text.",
});
const input = () => ({
  decision: { youtubeId: id, status: "published", interests: ["gaming"], subtopics: ["gaming/reviews"], format: "review", languageStatus: "likely_ja", difficulty: "unassessed", reviewNote: "Owner listened to the review." },
  expectedReviewedAt: null, observedJapanese: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("LOCAL_REVIEW_ENABLED", "1");
  vi.stubEnv("LOCAL_REVIEW_ORIGIN", "http://127.0.0.1:4318");
  vi.stubEnv("VERCEL", "0");
  mocks.headers.mockResolvedValue(new Headers({ host: "127.0.0.1:4318", origin: "http://127.0.0.1:4318" }));
  mocks.cookies.mockResolvedValue({ get: () => ({ value: "1" }) });
  mocks.load.mockResolvedValue({ environment: "test" });
  mocks.resources.mockReturnValue({ pool, client });
  mocks.end.mockResolvedValue(undefined);
  mocks.list.mockResolvedValue({ items: [], nextCursor: null });
  mocks.lastRun.mockResolvedValue(null);
  mocks.decide.mockResolvedValue(undefined);
  mocks.defer.mockResolvedValue("lmnopqrstuv");
  mocks.retry.mockResolvedValue(undefined);
  mocks.share.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

function noPrivateAccess() {
  expect(mocks.load).not.toHaveBeenCalled();
  expect(mocks.resources).not.toHaveBeenCalled();
  expect(mocks.decide).not.toHaveBeenCalled();
  expect(mocks.defer).not.toHaveBeenCalled();
  expect(mocks.retry).not.toHaveBeenCalled();
  expect(mocks.share).not.toHaveBeenCalled();
}

describe("local review request and consent boundaries", () => {
  it("denies disabled and Vercel actions before private configuration or writes", async () => {
    for (const key of ["LOCAL_REVIEW_ENABLED", "VERCEL"]) {
      vi.stubEnv(key, key === "VERCEL" ? "1" : "0");
      expect(await reviewDecisionAction(input())).toHaveProperty("error");
      expect(await deferReviewAction({ youtubeId: id })).toHaveProperty("error");
      expect(await retryReviewAction({ youtubeId: id })).toHaveProperty("error");
      expect(await shareTranscriptAction(shareInput())).toHaveProperty("error");
      noPrivateAccess();
      vi.stubEnv(key, key === "VERCEL" ? "0" : "1");
    }
  });
  it("denies foreign Host and missing/foreign Origin regardless of action URL", async () => {
    const cases: Record<string, string>[] = [
      { host: "public.example", origin: "http://127.0.0.1:4318" },
      { host: "127.0.0.1:4318", origin: "https://foreign.example" },
      { host: "127.0.0.1:4318" },
    ];
    for (const headers of cases) {
      mocks.headers.mockResolvedValue(new Headers(headers));
      expect(await reviewDecisionAction(input())).toHaveProperty("error");
      expect(await deferReviewAction({ youtubeId: id })).toHaveProperty("error");
      expect(await retryReviewAction({ youtubeId: id })).toHaveProperty("error");
      expect(await shareTranscriptAction(shareInput())).toHaveProperty("error");
    }
    noPrivateAccess();
  });
  it("returns 404 for denied data and redirects local consent before querying", async () => {
    mocks.headers.mockResolvedValue(new Headers({ host: "public.example" }));
    await expect(getReviewQueue("candidate", null)).rejects.toThrow("NOT_FOUND");
    await expect(getReviewWorkspace("malformed")).rejects.toThrow("NOT_FOUND");
    noPrivateAccess();
    mocks.headers.mockResolvedValue(new Headers({ host: "127.0.0.1:4318" }));
    mocks.cookies.mockResolvedValue({ get: () => undefined });
    await expect(requireReviewPageAccess(`/review/${id}`)).rejects.toThrow(`REDIRECT:/welcome?next=%2Freview%2F${id}`);
    await expect(getReviewQueue("candidate", null)).rejects.toThrow("Acknowledge");
    noPrivateAccess();
  });
  it("requires consent for every mutation and rejects malformed data before opening resources", async () => {
    mocks.cookies.mockResolvedValue({ get: () => undefined });
    expect(await reviewDecisionAction(input())).toHaveProperty("error");
    expect(await deferReviewAction({ youtubeId: id })).toHaveProperty("error");
    expect(await retryReviewAction({ youtubeId: id })).toHaveProperty("error");
    expect(await shareTranscriptAction(shareInput())).toHaveProperty("error");
    noPrivateAccess();
    mocks.cookies.mockResolvedValue({ get: () => ({ value: "1" }) });
    for (const action of [reviewDecisionAction, deferReviewAction, retryReviewAction, shareTranscriptAction])
      expect(await action({ youtubeId: "bad" })).toHaveProperty("error");
    await expect(getReviewWorkspace("bad")).rejects.toThrow("NOT_FOUND");
    noPrivateAccess();
  });
});

describe("owner decision behavior", () => {
  it("requires a note, qualified topics and explicit personal observation", async () => {
    const noNote = input(); noNote.decision.reviewNote = " ";
    const wrongTopic = input(); wrongTopic.decision.subtopics = ["food-cooking/coffee"];
    const verified = input(); verified.decision.languageStatus = "verified_ja";
    for (const value of [noNote, wrongTopic, verified])
      expect(await reviewDecisionAction(value)).toHaveProperty("error");
    noPrivateAccess();
    verified.observedJapanese = true;
    expect(await reviewDecisionAction(verified)).toHaveProperty("message");
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith(verified, pool);
  });
  it("publishes one owner decision with optimistic timestamp and no chained transcript operation", async () => {
    const payload = input();
    expect(await reviewDecisionAction(payload)).toMatchObject({ message: expect.stringContaining("did not share text") });
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith(payload, pool);
    expect(mocks.end).toHaveBeenCalledOnce();
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.defer).not.toHaveBeenCalled();
    expect(mocks.share).not.toHaveBeenCalled();
  });
  it("reports stale and private API failures safely without claiming success", async () => {
    mocks.decide.mockRejectedValueOnce(new Error("Refresh required: stale owner decision"));
    expect(await reviewDecisionAction(input())).toMatchObject({ error: expect.stringContaining("Refresh required") });
    mocks.decide.mockRejectedValueOnce(new Error("secret database connection string"));
    const result = await reviewDecisionAction(input());
    expect(result).toHaveProperty("error");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(mocks.end).toHaveBeenCalledTimes(2);
  });
  it("defers without deciding and explains daily retry limits", async () => {
    expect(await deferReviewAction({ youtubeId: id })).toMatchObject({ nextUrl: "/review/lmnopqrstuv?notice=deferred", message: expect.stringContaining("No publication change") });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(await retryReviewAction({ youtubeId: id })).toMatchObject({ message: expect.stringContaining("remaining attempts today") });
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(id, { environment: "test" }, pool);
  });
  it("closes explicit resources on data failures and returns environment with queue", async () => {
    expect(await getReviewQueue("candidate", null)).toEqual({ page: { items: [], nextCursor: null }, environment: "test", lastRun: null });
    mocks.list.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(getReviewQueue("candidate", null)).rejects.toThrow("database unavailable");
    expect(mocks.end).toHaveBeenCalledTimes(2);
  });
  it("404s missing daily items before opening any artifact and releases resources", async () => {
    mocks.item.mockResolvedValueOnce(null);
    await expect(getReviewWorkspace(id)).rejects.toThrow("NOT_FOUND");
    expect(mocks.artifact).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });
});

describe("independent transcript sharing action", () => {
  it("guards before reading an untrusted payload or touching private resources", async () => {
    vi.stubEnv("VERCEL", "1");
    const payload = new Proxy({}, { get() { throw new Error("Payload was read before access guard"); } });
    expect(await shareTranscriptAction(payload)).toMatchObject({ error: expect.stringContaining("Local review access") });
    noPrivateAccess();
  });

  it("requires explicit true quality confirmation, exact hash and bounded permission evidence", async () => {
    const valid = shareInput();
    const invalid = [
      null, {}, { ...valid, youtubeId: "bad" }, { ...valid, artifactSha256: "a".repeat(63) },
      { ...valid, artifactSha256: "g".repeat(64) }, { ...valid, qualityConfirmed: false },
      { ...valid, qualityConfirmed: "true" }, { ...valid, qualityConfirmed: undefined },
      { ...valid, permissionNote: "  " }, { ...valid, permissionNote: "a".repeat(4001) },
      { ...valid, sharingPermission: "granted" }, { ...valid, humanReviewed: true },
    ];
    for (const payload of invalid)
      expect(await shareTranscriptAction(payload)).toMatchObject({ error: expect.stringContaining("No text was shared") });
    noPrivateAccess();
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it("shares only the explicitly confirmed snapshot and refreshes local and public views", async () => {
    const payload = { ...shareInput(), artifactSha256: "A".repeat(64), permissionNote: "  Current permission evidence.  " };
    expect(await shareTranscriptAction(payload)).toMatchObject({ message: expect.stringContaining("Machine-generated provenance is unchanged") });
    expect(mocks.share).toHaveBeenCalledExactlyOnceWith({ ...payload, permissionNote: "Current permission evidence." }, { environment: "test" }, pool, client);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.defer).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
    for (const path of ["/review", `/review/${id}`, `/videos/${id}`, "/", "/explore", "/saved"])
      expect(mocks.revalidate).toHaveBeenCalledWith(path);
    expect(mocks.revalidate).toHaveBeenCalledWith("/interests", "layout");
  });

  it.each([
    ["Refresh required: changed artifact", "Refresh required"],
    ["Sharing unavailable: license changed", "Sharing is unavailable"],
    ["License check failed: quota exceeded", "fresh YouTube license check"],
    ["secret database credentials", "could not be shared"],
  ])("reports %s safely without successful revalidation", async (message, expected) => {
    const payload = shareInput();
    mocks.share.mockRejectedValueOnce(new Error(message));
    const result = await shareTranscriptAction(payload);
    expect(result).toMatchObject({ error: expect.stringContaining(expected) });
    expect(result).not.toHaveProperty("message");
    expect(result.error).toContain("inputs are kept");
    expect(JSON.stringify(result)).not.toContain(message);
    expect(payload).toEqual(shareInput());
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.revalidate).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });
});
