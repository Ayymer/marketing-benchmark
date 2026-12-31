import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("@perca/api health endpoint", () => {
  it("returns 200 { ok: true, service: 'perca-api' } on /health and /api/health", async () => {
    const app = createApp();

    const healthRes = await app.request("/health");
    expect(healthRes.status).toBe(200);
    await expect(healthRes.json()).resolves.toEqual({
      ok: true,
      service: "perca-api",
    });

    const apiHealthRes = await app.request("/api/health");
    expect(apiHealthRes.status).toBe(200);
    await expect(apiHealthRes.json()).resolves.toEqual({
      ok: true,
      service: "perca-api",
    });
  });
});
