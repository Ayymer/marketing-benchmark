import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("@perca/api health endpoint", () => {
  it("returns 200 { ok: true, service: 'perca-api' }", async () => {
    const app = createApp();
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      service: "perca-api",
    });
  });
});
