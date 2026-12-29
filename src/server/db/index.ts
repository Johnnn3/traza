import "server-only";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { config } from "../config";
import * as schema from "./schema";

type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Either the pool or an open transaction. */
export type Executor = Db | Tx;

const holder = globalThis as unknown as { __trazaPool?: Pool };

function pool() {
  if (!holder.__trazaPool) {
    holder.__trazaPool = new Pool({ connectionString: config().databaseUrl, max: 10 });
    // An idle client losing its connection must not crash the process.
    holder.__trazaPool.on("error", () => console.error("Idle database connection lost"));
  }
  return holder.__trazaPool;
}

let instance: Db | undefined;
export const db = (): Db => (instance ??= drizzle(pool(), { schema }));
export const closeDb = async () => {
  await holder.__trazaPool?.end();
  holder.__trazaPool = undefined;
  instance = undefined;
};

export { schema };
