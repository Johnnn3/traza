import { Client } from "pg";
import { startPostgres } from "./pg";

const PORT = 54329;
const URL = `postgres://traza:traza@127.0.0.1:${PORT}/traza`;

/** True when our database is already up, for example after a terminal was closed without Ctrl+C. */
async function alreadyRunning() {
  const client = new Client({ connectionString: URL, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

if (await alreadyRunning()) {
  console.log(`PostgreSQL is already running at ${URL}`);
  process.exit(0);
}

const { server } = await startPostgres({ dir: ".data/pg", port: PORT, persistent: true, database: "traza" }).catch(() => {
  console.error(`PostgreSQL didn't start. Something else is using port ${PORT}. If an earlier run was closed abruptly, end its leftover postgres process and try again.`);
  process.exit(1);
});
console.log(`PostgreSQL is running at ${URL}\nPress Ctrl+C to stop it.`);

const stop = async () => {
  await server.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => {}, 1 << 30);
