// Offline tests for the 3-machine seat lock helpers + UI hooks.
// Run: node tests/test_seat.mjs
import { readFileSync } from "node:fs";
import {
  PACHI_MACHINES, SEAT_TTL_MS, seatPublic,
} from "../worker/src/index.js";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}

check("3 machines", PACHI_MACHINES === 3);
check("seat TTL is 90s", SEAT_TTL_MS === 90000);
const now = 1_000_000;
const seat = { uid: "111", name: "alice", expiresAt: now + 5000 };
check("seatPublic mine", seatPublic(seat, "111", now).mine === true);
check("seatPublic other", seatPublic(seat, "222", now).mine === false
  && seatPublic(seat, "222", now).name === "alice");
check("expired seat is free",
  seatPublic({ ...seat, expiresAt: now - 1 }, "111", now) === null);
check("empty seat is free", seatPublic(null, "111", now) === null);

const html = readFileSync(new URL("../public/index.html", import.meta.url),
  "utf8");
check("machine select UI exists",
  html.includes('id="machineSelect"') && html.includes('id="leaveBtn"')
  && html.includes("前の人の続き"));
check("spin sends machine + requires seat",
  html.includes("{ bet, machine: seatedMachine }")
  && html.includes("空いている台を選んで着席してね"));
check("AT/CZ/battle/lamp UI exists",
  html.includes('id="modeBanner"') && html.includes("覚醒")
  && html.includes("対決勝利") && html.includes("CZ突入")
  && html.includes("AT突入") && html.includes("上乗せ"));
check("story is per machine",
  html.includes("machine: seatedMachine"));

const worker = readFileSync(
  new URL("../worker/src/index.js", import.meta.url), "utf8");
check("worker enforces seat on spin + story",
  worker.includes('body.action === "pachislot"')
  && worker.includes("not_seated")
  && worker.includes("story:machine:"));

console.log(`\n${pass}/${pass + fail} PASS`);
process.exit(fail ? 1 : 0);
