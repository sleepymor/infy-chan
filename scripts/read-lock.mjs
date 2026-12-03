import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("C:/Apps/infy-chan/data/infy-chan.db", { readOnly: true });
const row = db.prepare("SELECT key, value, updated_ms FROM kv_store WHERE key = ?").get("instance_heartbeat_ms");
console.log(JSON.stringify(row));
if (row) console.log("ageMs", Date.now() - Number(row.value), "updatedAgeMs", Date.now() - Number(row.updated_ms));
db.close();
