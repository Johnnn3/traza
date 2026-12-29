import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { startPostgres } from "../../scripts/pg";

/** Uses TEST_DATABASE_URL when set; otherwise starts a throwaway PostgreSQL server. */
export default async function setup() {
  let url = process.env.TEST_DATABASE_URL;
  let stop = async () => {};
  if (!url) {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "traza-test-")), "pg");
    const started = await startPostgres({ dir, port: 54400 + Math.floor(Math.random() * 400), persistent: false, database: "traza_test" });
    url = started.url;
    // On Windows the library can wait forever for an exit event after the server is already gone.
    const limit = () => new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref());
    stop = () => Promise.race([started.server.stop(), limit()]);
  }
  const pool = new Pool({ connectionString: url, max: 1 });
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  await pool.end();
  process.env.DATABASE_URL = url;
  return stop;
}
