import { db, closeConnections } from "./db.js";
import { migrateDatabase } from "./schema.js";

try {
  await migrateDatabase();
  console.log("Database schema is ready.");
} catch (error) {
  console.error("Migration failed:", error);
  process.exitCode = 1;
} finally {
  await closeConnections();
}
