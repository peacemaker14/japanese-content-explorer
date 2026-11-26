import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ headers: vi.fn(), cookies: vi.fn(), set: vi.fn(), delete: vi.fn() }));
vi.mock("next/headers", () => ({ headers: mocks.headers, cookies: mocks.cookies }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
import { acceptPrivacy } from "./privacy-actions";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("LOCAL_REVIEW_ENABLED", "1");
  vi.stubEnv("LOCAL_REVIEW_ORIGIN", "http://127.0.0.1:4318");
  vi.stubEnv("VERCEL", "0");
  mocks.headers.mockResolvedValue(new Headers({ host: "127.0.0.1:4318" }));
  mocks.cookies.mockResolvedValue({ set: mocks.set, delete: mocks.delete });
});
afterEach(() => vi.unstubAllEnvs());
function form(next: string) { const data = new FormData(); data.set("next", next); return data; }

describe("acknowledgment return destination", () => {
  it("preserves the item only in actual local Review mode", async () => {
    await expect(acceptPrivacy(form("/review/abcdefghijk"))).rejects.toThrow("REDIRECT:/review/abcdefghijk");
    expect(mocks.set).toHaveBeenCalledWith("jce.consent", "1", expect.objectContaining({ httpOnly: true, sameSite: "lax", path: "/" }));
    mocks.headers.mockResolvedValue(new Headers({ host: "public.example" }));
    await expect(acceptPrivacy(form("/review/abcdefghijk"))).rejects.toThrow("REDIRECT:/");
    mocks.headers.mockResolvedValue(new Headers({ host: "127.0.0.1:4318" }));
    vi.stubEnv("VERCEL", "1");
    await expect(acceptPrivacy(form("/review"))).rejects.toThrow("REDIRECT:/");
  });
  it("never accepts a review action or external URL as a return destination", async () => {
    for (const next of ["/review/actions", "/review/abcdefghijk/delete", "//evil.example", "http://127.0.0.1:4318/review"])
      await expect(acceptPrivacy(form(next))).rejects.toThrow("REDIRECT:/");
  });
});
