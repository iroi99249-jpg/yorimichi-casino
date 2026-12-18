// Offline tests for roulette math in worker/src/index.js.
// Run: node tests/test_new_games.mjs
import {
  RL_ORDER, rlPayoutFor, rlPocketColor, rlPocketLabel, rlSimulateSpin,
  rlValidBet,
} from "../worker/src/index.js";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}
const bet = (kind, value, amount = 100) => ({ kind, value, amount });

// --- roulette colors / labels ---
check("0 green", rlPocketColor(0) === "green");
check("00 green", rlPocketColor(37) === "green" && rlPocketLabel(37) === "00");
check("1 red", rlPocketColor(1) === "red");
check("2 black", rlPocketColor(2) === "black");
check("36 red", rlPocketColor(36) === "red");
check("red count 18", Array.from({ length: 36 }, (_, i) => i + 1)
  .filter((n) => rlPocketColor(n) === "red").length === 18);

// --- roulette payouts ---
check("red win 2x", rlPayoutFor(bet("red"), 3) === 200);
check("red lose on black", rlPayoutFor(bet("red"), 2) === 0);
check("red lose on 0", rlPayoutFor(bet("red"), 0) === 0);
check("black win 2x", rlPayoutFor(bet("black"), 2) === 200);
check("even win", rlPayoutFor(bet("even"), 12) === 200);
check("even lose on 00", rlPayoutFor(bet("even"), 37) === 0);
check("odd win", rlPayoutFor(bet("odd"), 7) === 200);
check("dozen1 win 3x", rlPayoutFor(bet("dozen", 1), 12) === 300);
check("dozen2 win 3x", rlPayoutFor(bet("dozen", 2), 13) === 300);
check("dozen3 lose", rlPayoutFor(bet("dozen", 3), 13) === 0);
check("column1 win 3x", rlPayoutFor(bet("column", 1), 36) === 300);
check("column2 win 3x", rlPayoutFor(bet("column", 2), 35) === 300);
check("column3 win 3x", rlPayoutFor(bet("column", 3), 34) === 300);
check("number win 36x", rlPayoutFor(bet("number", 7), 7) === 3600);
check("number 00 win 36x", rlPayoutFor(bet("number", 37), 37) === 3600);
check("number lose", rlPayoutFor(bet("number", 7), 8) === 0);

// RTP: every bet kind returns 36/38 over all 38 pockets.
for (const b of [bet("red"), bet("black"), bet("even"), bet("odd"),
                 bet("dozen", 2), bet("column", 3), bet("number", 0)]) {
  let total = 0;
  for (let pocket = 0; pocket < 38; pocket++) total += rlPayoutFor(b, pocket);
  check(`rtp ${b.kind} 36/38`, total === 3600);
}

// --- bet validation ---
check("valid red", rlValidBet("red", null));
check("valid number 37", rlValidBet("number", 37));
check("invalid number 38", !rlValidBet("number", 38));
check("invalid dozen 4", !rlValidBet("dozen", 4));
check("invalid kind", !rlValidBet("green", null));

// --- physics spin: result is where the simulated ball settles ---
// Seeded RNG so the distribution check is deterministic.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
{
  const rand = mulberry32(20261217);
  const sim = rlSimulateSpin(rand, true);
  check("sim pocket valid", RL_ORDER.includes(sim.pocket));
  check("sim settles within spin phase", sim.settleTime <= 13.0);
  check("sim frames recorded", sim.frames.length >= 380);
  check("sim frames start at 0", sim.frames[0][0] === 0);
  const last = sim.frames[sim.frames.length - 1];
  check("sim frames cover 13s", last[0] >= 12950);
  // Rotor launched fast (~50-65 rpm) and spins down to near stop.
  const w0 = (sim.frames[3][4] - sim.frames[0][4])
    / ((sim.frames[3][0] - sim.frames[0][0]) / 1000);
  const wEnd = (last[4] - sim.frames[sim.frames.length - 4][4])
    / ((last[0] - sim.frames[sim.frames.length - 4][0]) / 1000);
  check("sim wheel starts fast", w0 > 4.5);
  check("sim wheel spins down", wEnd > 0 && wEnd < 1.0);
  // Ball ends in the pocket ring, and that pocket is the result.
  check("sim ball ends in ring", last[2] > 0.70 && last[2] < 0.88);
  const idx = ((Math.round((last[1] - last[4]) / (Math.PI * 2 / 38)) % 38) + 38) % 38;
  check("sim result matches final pocket", RL_ORDER[idx] === sim.pocket);
  // Ball starts on the outer track and drops into the ring.
  check("sim ball starts on track", sim.frames[0][2] === 1.0);
  check("sim ball drops", sim.frames.some((f) => f[2] < 0.88));
  // Deterministic for identical initial conditions.
  const a = rlSimulateSpin(mulberry32(42), false);
  const b = rlSimulateSpin(mulberry32(42), false);
  check("sim deterministic", a.pocket === b.pocket
    && a.settleTime === b.settleTime);
}
// Distribution: uniform initial phase + 38-fold fret symmetry means
// each pocket should land at 1/38. 38k seeded spins, chi-square.
{
  const rand = mulberry32(987654321);
  const N = 38000, counts = new Array(38).fill(0);
  let settleSum = 0, settleMax = 0;
  for (let i = 0; i < N; i++) {
    const sim = rlSimulateSpin(rand, false);
    counts[sim.pocket === 37 ? 37 : sim.pocket]++;
    settleSum += sim.settleTime;
    settleMax = Math.max(settleMax, sim.settleTime);
  }
  const exp = N / 38;
  let chi2 = 0;
  for (const c of counts) chi2 += (c - exp) ** 2 / exp;
  const green = (counts[0] + counts[37]) / N;
  console.log(`  sim distribution: chi2=${chi2.toFixed(1)} (df37) `
    + `green=${(green * 100).toFixed(2)}% settle avg=`
    + `${(settleSum / N).toFixed(2)}s max=${settleMax.toFixed(2)}s`);
  check("sim distribution uniform (chi2<60)", chi2 < 60);
  check("sim green rate near 2/38", Math.abs(green - 2 / 38) < 0.008);
  check("sim all pockets hit", counts.every((c) => c > 0));
  check("sim always settles in phase", settleMax <= 13.0);
}

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
