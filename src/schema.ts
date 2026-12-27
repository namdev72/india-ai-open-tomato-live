import { readFile, readdir } from "node:fs/promises";
import { db } from "./db.js";

export async function migrateDatabase(): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('tomato-live-schema-migrations'))");
    const files = (await readdir("migrations"))
      .filter((file) => /^\d+_[a-z0-9_-]+\.sql$/i.test(file))
      .sort();
    for (const file of files) {
      const version = file.replace(/\.sql$/i, "");
      const table = await client.query("SELECT to_regclass('public.schema_migrations') AS table_name");
      if (table.rows[0]?.table_name) {
        const present = await client.query("SELECT 1 FROM schema_migrations WHERE version=$1", [version]);
        if (present.rowCount) continue;
      }
      const sql = await readFile(`migrations/${file}`, "utf8");
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING", [version]);
      await client.query("COMMIT");
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('tomato-live-schema-migrations'))").catch(() => undefined);
    client.release();
  }
}
