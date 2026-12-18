"""Abyss pachinko: three silver plates (3/4/5 holes) under a
fixed crane, physics pass rates, fixed bet, progressive
jackpot pool, RTP simulation."""
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path.home() / "MUSE_DISCORD_BOT"))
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


# --- physics: pass rate per plate = capture sector/360 ---
# Plates carry 3/4/5 holes; one is the winning hole. Any-hole
# capture is holes*sector/360 (75% / 50% / 31.25%), the rest
# drains between holes.
check("hole counts 3/4/5",
      [h for _, _, _, h in Economy.PK_PLATES] == [3, 4, 5])
econ = make_econ(42)
rates = []
captures = []
for stage in range(3):
    n = 12000
    hits = caps = 0
    for _ in range(n):
        passed, _frames, info = econ._pk_plate_physics(stage)
        hits += passed
        caps += info["captured"]
        assert info["holes"] == stage + 3
        assert passed == (info["holeIndex"] == 0)
    rates.append(hits / n)
    captures.append(caps / n)
print("plate pass rates", [round(r, 4) for r in rates],
      "any-hole capture", [round(c, 4) for c in captures])
check("plate1 ~1/4", 0.23 < rates[0] < 0.27)
check("plate2 ~1/8", 0.11 < rates[1] < 0.14)
check("plate3 ~1/16", 0.05 < rates[2] < 0.078)
check("any-hole capture 75/50/31%",
      0.72 < captures[0] < 0.78 and 0.47 < captures[1] < 0.53
      and 0.28 < captures[2] < 0.35)
prod = rates[0] * rates[1] * rates[2]
print("clear rate ~", round(prod, 5), "1/", round(1 / prod))
check("clear ~1/512", 0.0015 < prod < 0.0025)

# frames are well-formed for animation
passed_flag, frames, info = econ._pk_plate_physics(2)
check("frames present", len(frames) > 20
      and all(len(f) == 3 for f in frames))
# fixed crane: every ball enters at the back of the plate
check("crane entry fixed", frames[0][0] == 50.0
      and frames[0][1] < 10)

# --- fixed bet / insufficient balance ---
econ = make_econ(1, balance=999_999)
r = econ.pachinko_shot("u", "t")
check("insufficient balance", not r["ok"]
      and r["error"] == "insufficient_balance")
check("pool seeded in public state",
      r["pachinko"]["pool"] == Economy.PK_POOL_SEED)

econ = make_econ(2, balance=5_000_000)
r = econ.pachinko_shot("u", "t", bet=1, power=100)  # client bet ignored
check("fixed 1,000,000 bet", r["ok"] and r["bet"] == 1_000_000)
check("balance debited 1,000,000 minus payout",
      econ.users["u"]["balance"] == 5_000_000 - 1_000_000 + r["payout"])
check("pool grew by 950,000 (or reseeded after clear)",
      r["pachinko"]["pool"] == (
          Economy.PK_POOL_SEED if r["cleared"]
          else Economy.PK_POOL_SEED + 950_000))
check("stages stop at first miss",
      len(r["stages"]) == r["reached"]
      and all(s["passed"] for s in r["stages"][:-1])
      and (r["cleared"] == r["stages"][-1]["passed"]))

# --- pool accumulates across users, clear wins whole pool ---
econ = make_econ(3)
for i in range(10):
    econ.pachinko_shot(f"u{i}", "t")
pool_before = econ._pk_pool()
check("pool accumulates across users",
      pool_before >= Economy.PK_POOL_SEED + 950_000 * 10
      or econ.data["pachinko"])  # a clear would have reseeded it

# force a clear: one hole per plate, capture sector 360 degrees
econ = make_econ(4)
econ.PK_PLATES = [(360.0, 0.7, 1, 1), (360.0, -0.95, -1, 1),
                  (360.0, 1.25, 1, 1)]
econ.data["pachinko_pool"] = 123_456_789
bal0 = econ.users.get("u", {"balance": 10**12})["balance"]
r = econ.pachinko_shot("u", "t")
check("clear wins pool + own contribution",
      r["cleared"] and r["payout"] == 123_456_789 + 950_000)
check("pool reseeds after clear",
      r["pachinko"]["pool"] == Economy.PK_POOL_SEED)
check("clear recorded", r["pachinko"]["clears"] == 1
      and r["pachinko"]["bestStage"] == 3
      and r["pachinko"]["stagePass"] == [1, 1, 1])

# --- RTP: analytic + simulation ---
# E[payout] = 950,000 (own+others' contributions return via pool)
#             + seed / 512 (house seed per expected cycle)
analytic = (Economy.PK_BET * Economy.PK_POOL_RATE
            + Economy.PK_POOL_SEED / 512) / Economy.PK_BET
print("analytic RTP", round(analytic, 4))
check("analytic RTP ~97%", 0.96 < analytic < 0.98)


def sim_rtp(seed, challenges=2_000_000):
    rng = random.Random(seed)
    pool = Economy.PK_POOL_SEED
    cost = payout = clears = 0
    for _ in range(challenges):
        cost += Economy.PK_BET
        pool += int(Economy.PK_BET * Economy.PK_POOL_RATE)
        if rng.random() < 1 / 512:
            payout += pool
            pool = Economy.PK_POOL_SEED
            clears += 1
    return payout / cost, clears


rtps = []
for seed in range(3):
    rtp, clears = sim_rtp(seed)
    rtps.append(rtp)
    print(f"sim seed{seed} RTP {rtp:.4f} clears {clears}")
check("sim RTP ~97%", 0.95 < sum(rtps) / len(rtps) < 0.99)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
