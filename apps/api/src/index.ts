import { serve } from "@hono/node-server";
import { createAppDb, createPgPool } from "@perca/core/db";
import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 3001);
const hostname = process.env.HOST ?? "127.0.0.1";
const databaseUrl =
  process.env.DATABASE_URL?.trim() ||
  "postgres://perca:perca_dev_password@127.0.0.1:5432/perca_dev";

const pool = createPgPool({
  connectionString: databaseUrl,
  max: 10,
  application_name: "perca_api",
});
const db = createAppDb(pool);
const app = createApp({ db, pool, databaseUrl });

const server = serve(
  {
    fetch: app.fetch,
    port,
    hostname,
  },
  (info) => {
    console.log(`[perca-api] listening on http://${info.address}:${info.port}`);
  },
);

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[perca-api] received ${signal}, closing server`);
  server.close(() => {
    void pool.end().finally(() => {
      process.exit(0);
    });
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
