import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";

beforeEach(() => {
  vi.stubEnv("LOCAL_REVIEW_ENABLED", "1");
  vi.stubEnv("LOCAL_REVIEW_ORIGIN", "http://127.0.0.1:4318");
  vi.stubEnv("VERCEL", "0");
});
afterEach(() => vi.unstubAllEnvs());
function request(path: string, host = "127.0.0.1:4318", consent = false) {
  return new NextRequest(`http://${host}${path}`, {
    headers: { host, ...(consent ? { cookie: "jce.consent=1" } : {}) },
  });
}

describe("review proxy before consent", () => {
  it("404s foreign hosts even with acknowledgment", () => {
    for (const consent of [false, true]) {
      expect(proxy(request("/review", "public.example", consent)).status).toBe(404);
      expect(proxy(request("/review/abcdefghijk", "localhost:4318", consent)).status).toBe(404);
    }
  });
  it("404s disabled, preview and misconfigured Review before redirecting", () => {
    for (const [key, value] of [["LOCAL_REVIEW_ENABLED", "0"], ["VERCEL", "1"], ["LOCAL_REVIEW_ORIGIN", "http://localhost:4318"]]) {
      const prior = process.env[key];
      vi.stubEnv(key, value);
      expect(proxy(request("/review")).status).toBe(404);
      vi.stubEnv(key, prior);
    }
  });
  it("returns local owners to their exact Review URL after acknowledgment", () => {
    const response = proxy(request("/review/abcdefghijk?notice=deferred"));
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/welcome");
    expect(location.searchParams.get("next")).toBe("/review/abcdefghijk?notice=deferred");
    expect(proxy(request("/review", "127.0.0.1:4318", true)).headers.get("x-middleware-next")).toBe("1");
  });
  it("leaves public discovery acknowledgment behavior unchanged", () => {
    expect(proxy(request("/", "public.example")).status).toBe(307);
    expect(proxy(request("/", "public.example", true)).headers.get("x-middleware-next")).toBe("1");
  });
});
