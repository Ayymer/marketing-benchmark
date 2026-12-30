import { loadBundledPresets } from "@perca/core";
import { Hono } from "hono";
import { requireCapability } from "../auth/rbac.js";
import type { AppEnv } from "../http/context.js";

export function createPresetsRouter() {
  return new Hono<AppEnv>().get(
    "/",
    requireCapability("workspace:read"),
    (c) => {
      const presets = loadBundledPresets();
      return c.json({ presets }, 200);
    },
  );
}
