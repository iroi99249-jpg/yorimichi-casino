// Offline tests for the othello engine in worker/src/index.js.
// Run: node tests/test_othello.mjs
import {
  OT_FEE_RATE, otInitialBoard, otLegalMoves, otApply, otCounts,
  otPayout, otCpuMove,
} from "../worker/src/index.js";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}

// Initial position: black has exactly 4 legal moves.
const b0 = otInitialBoard();
const m0 = otLegalMoves(b0, 1);
check("initial black moves = 4", m0.size === 4);
check("initial counts 2-2",
  otCounts(b0).black === 2 && otCounts(b0).white === 2);

// Playing one flips exactly one disc.
const [pos, flips] = [...m0.entries()][0];
const b1 = otApply(b0, 1, pos, flips);
check("one move -> black 4 white 1",
  otCounts(b1).black === 4 && otCounts(b1).white === 1);
check("illegal square rejected", !otLegalMoves(b0, 1).has(0));

// Payout: winner gets floor(bet * 2 * 0.95) = 95% return rate.
check("fee rate 5%", OT_FEE_RATE === 0.05);
check("payout 1000 -> 1900", otPayout(1000) === 1900);
check("payout 101 -> 191", otPayout(101) === 191);
check("payout 1 -> 1", otPayout(1) === 1);

// Full random games always terminate with a consistent board.
function playGame(blackLevel, whiteLevel, rand) {
  let board = otInitialBoard();
  let turn = 1;
  let guard = 0;
  while (guard++ < 200) {
    const moves = otLegalMoves(board, turn);
    if (moves.size === 0) {
      if (otLegalMoves(board, 3 - turn).size === 0) break;
      turn = 3 - turn;
      continue;
    }
    const level = turn === 1 ? blackLevel : whiteLevel;
    const p = level === "random"
      ? [...moves.keys()][(rand() * moves.size) | 0]
      : otCpuMove(board, turn, level, rand);
    if (!moves.has(p)) return null;
    board = otApply(board, turn, p, moves.get(p));
    turn = 3 - turn;
  }
  return otCounts(board);
}

// Seeded RNG for reproducibility.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

let ok = true;
for (let i = 0; i < 30; i++) {
  const c = playGame("weak", "normal", rng(i + 1));
  if (!c || c.black + c.white > 64) ok = false;
}
check("30 CPU games terminate consistently", ok);

// Strong CPU should crush random play; normal should beat weak.
function series(a, b, n, seed) {
  let wins = 0, draws = 0;
  for (let i = 0; i < n; i++) {
    // Alternate colors to cancel first-move advantage.
    const c = i % 2 === 0
      ? playGame(a, b, rng(seed + i))
      : playGame(b, a, rng(seed + i));
    const mine = i % 2 === 0 ? c.black : c.white;
    const theirs = i % 2 === 0 ? c.white : c.black;
    if (mine > theirs) wins++;
    else if (mine === theirs) draws++;
  }
  return { wins, draws, losses: n - wins - draws };
}
const strongVsRandom = series("strong", "random", 10, 1000);
console.log("strong vs random:", strongVsRandom);
check("strong beats random >= 9/10", strongVsRandom.wins >= 9);
const normalVsWeak = series("normal", "weak", 20, 2000);
console.log("normal vs weak:", normalVsWeak);
check("normal beats weak >= 12/20", normalVsWeak.wins >= 12);
const weakVsRandom = series("weak", "random", 20, 3000);
console.log("weak vs random:", weakVsRandom);
check("weak is beatable (not dominant)", weakVsRandom.wins <= 17);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
