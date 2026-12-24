import { readFile } from "node:fs/promises";
import { db } from "./db.js";

const version = "001_init";

export async function migrateDatabase(): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('tomato-live-schema-migrations'))");
    const table = await client.query("SELECT to_regclass('public.schema_migrations') AS table_name");
    if (table.rows[0]?.table_name) {
      const present = await client.query("SELECT 1 FROM schema_migrations WHERE version=$1", [version]);
      if (present.rowCount) return;
    }
    const sql = await readFile("migrations/001_init.sql", "utf8");
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING", [version]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('tomato-live-schema-migrations'))").catch(() => undefined);
    client.release();
  }
}
