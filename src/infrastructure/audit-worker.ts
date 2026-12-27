import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { recordAudit } from "./audit.ts";

const { database, maxRows, retention } = workerData;
const db = new DatabaseSync(database, { timeout: 5000 });
db.exec("PRAGMA synchronous = NORMAL");
const port = parentPort!;
let writes = 0;
function prune(now: number) {
  try {
    db.prepare("DELETE FROM audit_events WHERE ts <= ?").run(now - retention);
    db.prepare(`DELETE FROM audit_events WHERE id <= (
      SELECT id FROM audit_events ORDER BY id DESC LIMIT 1 OFFSET ?
    )`).run(maxRows);
  } catch { /* Retry at the next flush or interval. */ }
}
prune(Date.now());
port.on("message", message => {
  if (message.type === "close") {
    db.close();
    port.close();
  } else if (message.type === "flush") {
    prune(message.ts);
    port.postMessage(message.id);
  } else {
    recordAudit(db, message.a, message.ts);
    if (++writes % Math.min(100, maxRows) === 0) prune(message.ts);
    port.postMessage(0);
  }
});
