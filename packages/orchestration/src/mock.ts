import { DatabaseSync } from "node:sqlite";

// A fixture lock follows the child process lifetime, including worker crashes.
// The worker owns Git and evidence writes.
const [itemId, attempt, delay, lockPath] = process.argv.slice(2);
if (!lockPath) throw new Error("Expected a fixture lock path");
const lock = new DatabaseSync(lockPath, { timeout: 0 });
lock.exec("BEGIN EXCLUSIVE");
process.once("disconnect", () => process.exit(0));
setTimeout(() => {
  const status = attempt === "0" ? "broken" : "ok";
  process.send?.(`${status} ${itemId}\n`, () => {
    lock.close();
    process.disconnect();
  });
}, Number(delay));
