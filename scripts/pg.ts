import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import path from "node:path";

/** Starts a real PostgreSQL server from npm-provided binaries. Development and tests only. */
export async function startPostgres(opts: { dir: string; port: number; persistent: boolean; database: string }) {
  const dir = path.resolve(opts.dir);
  const server = new EmbeddedPostgres({
    databaseDir: dir,
    user: "traza",
    password: "traza",
    port: opts.port,
    persistent: opts.persistent,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
    onError: () => {},
  });
  if (!existsSync(path.join(dir, "PG_VERSION"))) await server.initialise();
  await server.start();
  try {
    await server.createDatabase(opts.database);
  } catch {
    // Already created on an earlier run.
  }
  return { server, url: `postgres://traza:traza@127.0.0.1:${opts.port}/${opts.database}` };
}
