// Regression tests: othello "ロビーに戻る" must work from every
// state. Bug was: finished rooms stay in state for 60s and
// otRender re-selected the player's finished room, so clicking
// ロビーに戻る immediately re-rendered the finished game screen.
// Run: node tests/test_othello_lobby.mjs
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}

const html = readFileSync(new URL("../public/index.html", import.meta.url),
  "utf8");

// Back button exists, is not hidden by default, and sits above resign.
const backIdx = html.indexOf('id="otBackBtn"');
const resignIdx = html.indexOf('id="otResignBtn"');
check("back button present", backIdx >= 0);
check("back button not hidden by default",
  !/id="otBackBtn"[^>]*\bhidden\b/.test(html));
check("back button above resign button", backIdx < resignIdx);

// Dismissed-room tracking prevents otRender pulling the user back.
check("dismissed room tracked", html.includes("otDismissedRoom"));
check("finished room only auto-viewed when not dismissed",
  html.includes('my.phase === "finished" && my.id !== otDismissedRoom'));
check("active room excludes dismissed room",
  html.includes("my.id !== otDismissedRoom ? my : null"));
check("back handler records dismissed room",
  html.includes("otDismissedRoom = room.id"));

// Back from playing = resign with confirmation; waiting = cancel.
check("back during play confirms resign",
  html.includes("ロビーに戻ると投了扱い") &&
  html.includes('bjSend({ type: "ot_resign", roomId: room.id })'));
check("back while waiting cancels with refund note",
  html.includes("募集をやめてロビーに戻る") &&
  html.includes('bjSend({ type: "ot_cancel", roomId: room.id })'));

// Back button always visible in game view with phase-specific label.
check("back button always shown in game view",
  html.includes("back.hidden = false"));
check("back labels per phase",
  html.includes("ロビーに戻る（募集をやめて返金）") &&
  html.includes("ロビーに戻る（投了扱い）"));

// A newer active room wins over a lingering finished room.
check("active room preferred over finished room",
  html.includes('mine.find((r) => r.phase !== "finished")'));

// Simulate the room-selection logic: after dismissing a finished
// room, the lobby (no room) must be selected even though the
// finished room is still in state.
function selectRoom(rooms, uid, viewing, dismissed) {
  const mine = rooms.filter((r) =>
    r.host.uid === uid || (r.guest && r.guest.uid === uid));
  const my = mine.find((r) => r.phase !== "finished") || mine[0] || null;
  if (my && my.phase === "finished" && my.id !== dismissed) viewing = my.id;
  const active = my && my.id !== dismissed ? my : null;
  return active ||
    rooms.find((r) => r.id === viewing && r.id !== dismissed) || null;
}
const finished = { id: "r1", phase: "finished",
  host: { uid: "1" }, guest: { uid: "cpu" } };
check("finished room shown before dismiss",
  selectRoom([finished], "1", null, null)?.id === "r1");
check("lobby after dismissing finished room",
  selectRoom([finished], "1", null, "r1") === null);
const playing = { id: "r2", phase: "playing",
  host: { uid: "1" }, guest: { uid: "cpu" } };
check("new game wins over lingering finished room",
  selectRoom([finished, playing], "1", null, "r1")?.id === "r2");
check("lobby after resign-back during play",
  selectRoom([playing], "1", null, "r2") === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
