// Read-only: compare infy's stored monitor state against Kuma's current live state.
import { DatabaseSync } from "node:sqlite";

const infy = new DatabaseSync("C:/Apps/infy-chan/data/infy-chan.db", { readOnly: true });
infy.exec("PRAGMA busy_timeout = 5000");

const rows = infy
  .prepare("SELECT monitor_id, display_name, confirmed_status, last_beat_ms, updated_ms FROM monitor_state ORDER BY CAST(monitor_id AS INTEGER)")
  .all();

console.log("infy monitor_state (all rows):");
for (const r of rows) {
  const beat = r.last_beat_ms ? new Date(Number(r.last_beat_ms)).toISOString() : "-";
  console.log(`  id=${String(r.monitor_id).padEnd(3)} ${String(r.display_name).padEnd(22)} confirmed=${String(r.confirmed_status).padEnd(12)} beat=${beat} updated=${new Date(Number(r.updated_ms)).toISOString()}`);
}
console.log("  total rows:", rows.length);

const out = infy.prepare("SELECT id, monitor_id, kind, status, attempts, created_ms, sent_ms FROM alert_outbox ORDER BY id").all();
console.log("\nalert_outbox rows:", out.length);
for (const a of out) {
  console.log(`  #${a.id} mon=${a.monitor_id} kind=${a.kind} status=${a.status} attempts=${a.attempts} created=${new Date(Number(a.created_ms)).toISOString()} sent=${a.sent_ms ? new Date(Number(a.sent_ms)).toISOString() : "-"}`);
}
const ev = infy.prepare("SELECT COUNT(*) AS n, MAX(observed_at_ms) AS latest FROM monitor_event").get();
console.log("\nmonitor_event count:", ev.n, "latest:", ev.latest ? new Date(Number(ev.latest)).toISOString() : "-");
infy.close();

const kuma = new DatabaseSync("C:/Apps/uptime-kuma/data/kuma.db", { readOnly: true });
kuma.exec("PRAGMA busy_timeout = 5000");
const live = kuma.prepare(`
  SELECT m.id, m.name, m.active, m.type,
    (SELECT h.status FROM heartbeat h WHERE h.monitor_id = m.id ORDER BY h.time DESC LIMIT 1) AS status,
    (SELECT h.time   FROM heartbeat h WHERE h.monitor_id = m.id ORDER BY h.time DESC LIMIT 1) AS beat,
    (SELECT h.msg    FROM heartbeat h WHERE h.monitor_id = m.id ORDER BY h.time DESC LIMIT 1) AS msg
  FROM monitor m WHERE m.type <> 'group' ORDER BY m.id
`).all();
const LABEL = { 0: "DOWN", 1: "UP", 2: "PENDING", 3: "MAINT" };
console.log("\nKuma live (active monitors, latest heartbeat):");
for (const r of live) {
  if (r.active !== 1) continue;
  console.log(`  id=${String(r.id).padEnd(3)} ${String(r.name).padEnd(22)} status=${LABEL[r.status] ?? r.status} beat=${r.beat} msg=${String(r.msg ?? "").slice(0, 60)}`);
}
kuma.close();
