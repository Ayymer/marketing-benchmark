import type { HealthResponse } from "@perca/core/shared";
import { Hono } from "hono";

export function createApp() {
  const app = new Hono();

  app.get("/health", (c) => {
    const body: HealthResponse = {
      ok: true,
      service: "perca-api",
    };
    return c.json(body, 200);
  });

  return app;
}

export const app = createApp();
export type AppType = typeof app;
