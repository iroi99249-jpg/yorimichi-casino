"""Abyss pachinko: Cartesian physics (bot/pachinko_physics.py),
hole capture/rim/drain judgement, seed reproducibility, mass
trial pass rates, fixed bet, progressive jackpot, idempotency.
"""
import math
import random
import sys
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path.home() / "MUSE_DISCORD_BOT"))
from bot import pachinko_physics as pk  # noqa: E402
from bot.economy import Economy  # noqa: E402

passed = failed = 0


def check(name, cond):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS {name}")
    else:
        failed += 1
        print(f"FAIL {name}")


def make_econ(seed=1, balance=10**12):
    econ = Economy.__new__(Economy)
    econ.rng = random.Random(seed)
    econ.data = {"pachinko": {}}
    econ.users = {}
    econ._log = lambda *a, **k: None
    econ.save = lambda: None

    def user(uid, name):
        return econ.users.setdefault(
            uid, {"balance": balance, "name": name})

    econ.user = user
    return econ


# --- geometry: one source of truth for draw + judgement ---
check("hole counts 3/4/5",
      [p.holes for p in pk.STAGES] == [3, 4, 5])
for i, p in enumerate(pk.STAGES):
    geo = pk.geometry_payload(p)
    check(f"stage{i+1} geometry matches physics",
          geo["holeRing"] == pk.HOLE_RING
          and geo["holeRadius"] == p.hole_r
          and geo["ballRadius"] == pk.BALL_R
          and geo["holes"] == p.holes)
    centers = pk.hole_centers(p, 0.7)
    check(f"stage{i+1} hole centres on ring",
          len(centers) == p.holes and all(
              abs(math.hypot(x, y) - pk.HOLE_RING) < 1e-9
              for x, y in centers))

# --- capture judgement ---
p0 = pk.STAGES[0]
# Ball dropped on the winning hole centre -> captured, passes.
ok, frames, info = pk.simulate_stage(
    0, random.Random(0),
    initial={"x": pk.HOLE_RING, "y": 0.0, "vx": 0.0, "vy": 0.0,
             "phase": 0.0})
check("winning hole centre captures and passes",
      ok and info["reason"] == "win_hole"
      and info["holeIndex"] == 0 and frames[-1][3] == 1.0)
# Ball on a fail hole centre -> captured, fails.
hx, hy = pk.hole_centers(p0, 0.0)[1]
ok, _f, info = pk.simulate_stage(
    0, random.Random(0),
    initial={"x": hx, "y": hy, "vx": 0.0, "vy": 0.0,
             "phase": 0.0})
check("fail hole centre captures and fails",
      not ok and info["reason"] == "fail_hole"
      and info["holeIndex"] == 1)
# Passing near a hole (outside capture radius) must not
# capture instantly: offset just beyond capture_r, moving
# tangentially past the hole with no slope/friction/dimple.
iso = replace(p0, slope=0.0, kf=0.0, kr=0.0,
              dimple=0.0, rim=0.0)
off = p0.capture_r + 0.03
ok, frames, info = pk.simulate_stage(
    0, random.Random(0), params=iso,
    initial={"x": pk.HOLE_RING + off, "y": -0.2,
             "vx": 0.0, "vy": 1.2, "phase": 0.0})
check("near pass outside capture radius does not capture",
      info["reason"] != "win_hole" or info["duration"] > 0.3)
# Rim lip deflection: slow ball heading at the hole centre
# from just outside the opening is pushed back by the rim
# (isolated: no slope/friction/dimple, rim only).
iso_rim = replace(p0, slope=0.0, kf=0.0, kr=0.0,
                  dimple=0.0, rim=2.5)
start_x = pk.HOLE_RING + p0.hole_r + pk.BALL_R * 0.4
ok, frames, info = pk.simulate_stage(
    0, random.Random(0), params=iso_rim,
    initial={"x": start_x, "y": 0.0, "vx": -0.25, "vy": 0.0,
             "phase": 0.0})
xs = [(f[0] - 50) / 46 for f in frames]
check("rim lip deflects slow ball (no capture, bounces back)",
      not info["captured"] and max(xs[5:]) > start_x - 0.02
      and min(xs) > pk.HOLE_RING + p0.capture_r)
# Centre drain.
ok, _f, info = pk.simulate_stage(
    0, random.Random(0),
    initial={"x": 0.05, "y": 0.0, "vx": 0.0, "vy": 0.0,
             "phase": 0.0})
check("centre drain fails",
      not ok and info["reason"] == "center_drain"
      and not info["captured"])
# Outer rim wall reflects; ball never leaves the disc.
ok, frames, info = pk.simulate_stage(
    0, random.Random(0), params=iso,
    initial={"x": 0.9, "y": 0.0, "vx": 2.5, "vy": 0.0,
             "phase": 0.0})
check("outer wall keeps ball on disc",
      all(math.hypot((f[0] - 50) / 46, (f[1] - 50) / 46)
          <= 1.0 + 1e-6 for f in frames))
# Fixed plates: every stage has one fixed plate angle, the
# geometry payload ships it, and judgement uses exactly the
# hole positions drawn at that angle.
for i, p in enumerate(pk.STAGES):
    geo = pk.geometry_payload(p)
    check(f"stage{i+1} plate angle fixed in geometry",
          geo["angle"] == round(math.degrees(p.phase) % 360, 2))
hx, hy = pk.hole_centers(p0, p0.phase)[0]
ok, _f, info = pk.simulate_stage(
    0, random.Random(0),
    initial={"x": hx, "y": hy, "vx": 0.0, "vy": 0.0})
check("winning hole captures at fixed drawn position",
      ok and info["holeIndex"] == 0)

# --- frames / trajectory consistency ---
ok, frames, info = pk.simulate_stage(2, random.Random(5))
check("frames well-formed [x,y,angle,sink,spin]",
      len(frames) > 40 and all(len(f) == 5 for f in frames)
      and frames[-1][3] == 1.0)
check("crane entry at back of plate (small release jitter)",
      abs(frames[0][0] - 50.0) < 3.0 and frames[0][1] < 10)
check("plate angle constant across frames (only ball moves)",
      len({f[2] for f in frames}) == 1
      and frames[0][2] == round(
          math.degrees(pk.STAGES[2].phase) % 360, 2))
# Final ball position agrees with the judged hole: distance
# from the captured hole centre (at final plate angle) is
# within the hole opening plus sink drift.
for seed in range(30):
    stages = pk.simulate_shot(seed)
    for stg in stages:
        f = stg["frames"][-1]
        bx, by = (f[0] - 50) / 46, (f[1] - 50) / 46
        if stg["captured"]:
            p = pk.STAGES[stg["stage"] - 1]
            hx, hy = pk.hole_centers(
                p, math.radians(f[2]))[stg["holeIndex"]]
            assert math.hypot(bx - hx, by - hy) < p.hole_r + 0.06, \
                (seed, stg)
        elif stg["reason"] == "center_drain":
            assert math.hypot(bx, by) < pk.DRAIN_R + 0.06, (seed, stg)
check("trajectory end agrees with server judgement", True)

# --- seed reproducibility ---
a = pk.simulate_shot(777)
b = pk.simulate_shot(777)
c = pk.simulate_shot(778)
check("same seed reproduces identical frames", a == b)
check("different seed differs", a != c)

# --- stage transitions (precomputed seeds) ---
st = pk.simulate_shot(7, record=False)
check("stage1 pass moves to stage2",
      len(st) == 2 and st[0]["passed"] and not st[1]["passed"])
st = pk.simulate_shot(44, record=False)
check("stage2 pass moves to stage3",
      len(st) == 3 and st[0]["passed"] and st[1]["passed"]
      and not st[2]["passed"])
st = pk.simulate_shot(250, record=False)
check("stage3 pass clears",
      len(st) == 3 and all(x["passed"] for x in st))

# --- mass trial pass rates (physics only, no forcing) ---
rates = []
for stage in range(3):
    rng = random.Random(20261218 + stage)
    n = 4000
    wins = caps = timeouts = 0
    for _ in range(n):
        passed_flag, _f, info = pk.simulate_stage(
            stage, rng, record=False)
        wins += passed_flag
        caps += info["captured"]
        timeouts += info["reason"] == "timeout"
    rates.append(wins / n)
    print(f"stage{stage+1} pass {wins/n:.4f} "
          f"capture {caps/n:.4f} timeouts {timeouts}")
check("stage1 pass ~25%", 0.225 < rates[0] < 0.275)
check("stage2 pass ~12.5%", 0.105 < rates[1] < 0.15)
check("stage3 pass ~6.25%", 0.045 < rates[2] < 0.082)
prod = rates[0] * rates[1] * rates[2]
print("clear rate ~", round(prod, 5), "1/", round(1 / prod))
check("clear ~1/512", 0.0013 < prod < 0.0028)

# --- economy: fixed bet / insufficient / pool ---
econ = make_econ(1, balance=999_999)
r = econ.pachinko_shot("u", "t")
check("insufficient balance", not r["ok"]
      and r["error"] == "insufficient_balance")
check("pool seeded in public state",
      r["pachinko"]["pool"] == Economy.PK_POOL_SEED)
check("public geometry shipped",
      len(r["pachinko"]["geometry"]) == 3
      and r["pachinko"]["holes"] == [3, 4, 5])

econ = make_econ(2, balance=5_000_000)
r = econ.pachinko_shot("u", "t", bet=1, power=100)  # ignored
check("fixed 1,000,000 bet", r["ok"] and r["bet"] == 1_000_000)
check("balance debited 1,000,000 minus payout",
      econ.users["u"]["balance"] == 5_000_000 - 1_000_000
      + r["payout"])
check("pool grew by 950,000 (or reseeded after clear)",
      r["pachinko"]["pool"] == (
          Economy.PK_POOL_SEED if r["cleared"]
          else Economy.PK_POOL_SEED + 950_000))
check("stages stop at first miss",
      len(r["stages"]) == r["reached"]
      and all(s["passed"] for s in r["stages"][:-1])
      and (r["cleared"] == r["stages"][-1]["passed"]))
check("seed returned for reproducibility",
      isinstance(r["seed"], int)
      and pk.simulate_shot(r["seed"]) == r["stages"])

# Clear with precomputed seed wins whole pool + contribution.
econ = make_econ(4)
econ.data["pachinko_pool"] = 123_456_789
r = econ.pachinko_shot("u", "t", seed=250)
check("clear wins pool + own contribution",
      r["cleared"] and r["payout"] == 123_456_789 + 950_000)
check("pool reseeds after clear",
      r["pachinko"]["pool"] == Economy.PK_POOL_SEED)
check("clear recorded", r["pachinko"]["clears"] == 1
      and r["pachinko"]["bestStage"] == 3
      and r["pachinko"]["stagePass"] == [1, 1, 1])

# Pool accumulates across users.
econ = make_econ(3)
for i in range(10):
    econ.pachinko_shot(f"u{i}", "t", seed=1000 + i)
check("pool accumulates across users",
      econ._pk_pool() >= Economy.PK_POOL_SEED + 950_000 * 9)

# --- idempotency: same action id never double-charges ---
sys.path.insert(0, str(Path.home() / "MUSE_DISCORD_BOT" / "bot"))
import casino_link  # noqa: E402

link = casino_link.CasinoLink.__new__(casino_link.CasinoLink)
link._done = {}
link._order = []
link._history = []
link._actions_path = "/tmp/pk-test-actions.json"
link._economy = make_econ(9, balance=5_000_000)
msg = {"id": "act-1", "action": "pachinko", "uid": "123",
       "name": "t", "args": {"bet": 1}}
r1 = link.execute_action(msg)
bal1 = link._economy.users["123"]["balance"]
r2 = link.execute_action(msg)  # resend
check("double submit charged once, same result",
      r1 is r2 and link._economy.users["123"]["balance"] == bal1
      and bal1 == 5_000_000 - 1_000_000 + r1["payout"])

# --- RTP analytic ---
analytic = (Economy.PK_BET * Economy.PK_POOL_RATE
            + Economy.PK_POOL_SEED / 512) / Economy.PK_BET
print("analytic RTP", round(analytic, 4))
check("analytic RTP ~97%", 0.96 < analytic < 0.98)

# --- crane never rotates/moves (drawing only) ---
# The crane painter must depend on canvas size alone: no plate
# angle, frame, entry animation or idle-angle state may reach
# it, and it is painted after the ball so nothing occludes it.
html = (Path(__file__).resolve().parent.parent
        / "public" / "index.html").read_text()
crane_fn = html[html.index("function pkDrawCrane"):
                html.index("function pkDrawPlate")]
check("crane painter takes only ctx/W/H",
      "function pkDrawCrane(ctx, W, H)" in crane_fn)
check("crane painter free of rotation/animation state",
      not any(tok in crane_fn for tok in
              ("angle", "frame", "enter", "opts",
               "rotate", "performance.now")))
check("crane claw shape is a fixed constant",
      "const open = 0.55;" in crane_fn)
draw_fn = html[html.index("function pkDrawPlate"):
               html.index("function pkMsg")]
check("crane painted after ball (always on top, identical)",
      draw_fn.index("// ---- ball ----")
      < draw_fn.index("pkDrawCrane(ctx, W, H)"))
check("only one crane painter call site",
      html.count("pkDrawCrane(ctx, W, H);") == 1)

# --- plates never move either (drawing only) ---
# No plate angular velocity or idle-angle state may exist,
# the draw angle comes from server geometry alone (never
# from a frame), and idle redraws happen only on resize.
check("no plate rotation state in client",
      "PK_OMEGA" not in html and "pkIdleAngles" not in html)
check("plate angle from geometry, not from frame",
      "pkGeometry[i].angle" in draw_fn
      and "frame[2]" not in draw_fn)
check("idle redraw only on board resize",
      "pkIdleSize" in html)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
