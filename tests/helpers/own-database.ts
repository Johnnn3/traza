import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { closeDb } from "@/server/db";

/**
 * Gives a test file an empty database of its own, for code that works on every
 * wallet at once. Call it before anything uses `db()`. Returns the clean-up.
 * A test of an upgrade can stop at an older set of migrations.
 */
export async function ownDatabase(migrationsFolder = "drizzle") {
  const shared = process.env.DATABASE_URL!;
  const name = `traza_own_${randomBytes(6).toString("hex")}`;
  const run = async (connectionString: string, fn: (client: Client) => Promise<unknown>) => {
    const client = new Client({ connectionString });
    await client.connect();
    await fn(client).finally(() => client.end());
  };
  const url = new URL(shared);
  url.pathname = `/${name}`;
  await run(shared, (c) => c.query(`create database ${name}`));
  await run(url.href, (c) => migrate(drizzle(c), { migrationsFolder }));
  process.env.DATABASE_URL = url.href;
  return async () => {
    await closeDb();
    await run(shared, (c) => c.query(`drop database ${name} with (force)`));
  };
}
