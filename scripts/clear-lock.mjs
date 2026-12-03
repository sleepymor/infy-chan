import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("C:/Apps/infy-chan/data/infy-chan.db");
db.prepare("UPDATE kv_store SET value = ?, updated_ms = ? WHERE key = ?").run(String(Date.now() - 120000), Date.now() - 120000, "instance_heartbeat_ms");
db.close();
console.log("cleared stale Infy lock after all Infy processes were stopped");
