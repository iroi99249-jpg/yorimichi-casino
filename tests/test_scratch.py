"""Scratch card: 4x4 grid, quad wins, RTP / any-prize simulation."""
import random
import sys
from collections import Counter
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


def make_econ(seed=1):
    econ = Economy.__new__(Economy)
    econ.rng = random.Random(seed)
    econ.users = {}
    econ._log = lambda *a, **k: None
    econ.save = lambda: None

    def user(uid, name):
        return econ.users.setdefault(uid, {"balance": 10**12, "name": name})

    econ.user = user
    return econ


# Theoretical RTP / any-prize rate from the tier table.
rtp = sum(m * p for m, p in Economy.SCRATCH_TIERS)
any_prize = sum(p for _, p in Economy.SCRATCH_TIERS)
check(f"theoretical RTP {rtp:.4f} ~= 0.95", abs(rtp - 0.95) < 0.001)
check(f"any-prize {any_prize:.3f} ~= 0.601", abs(any_prize - 0.601) < 0.001)

econ = make_econ(42)
bet = 1000
start_balance = 10**12
spent = returned = wins = 0
N = 200_000
grid_ok = True
for _ in range(N):
    r = econ.scratch("u1", "tester", bet)
    assert r["ok"]
    cells = r["cells"]
    counts = Counter(cells)
    quads = [m for m, c in counts.items() if c >= 4]
    if len(cells) != 16 or r["cols"] != 4:
        grid_ok = False
        break
    if r["mult"]:
        # exactly the winning amount reaches 4, nothing else does
        if quads != [r["mult"]] or counts[r["mult"]] != 4:
            grid_ok = False
            break
    elif quads:
        grid_ok = False
        break
    if any(c > 4 for c in counts.values()):
        grid_ok = False
        break
    if r["payout"] != int(bet * r["mult"]):
        grid_ok = False
        break
    spent += bet
    returned += r["payout"]
    wins += 1 if r["mult"] else 0

check("16 cells, quad only for the winning amount (200k cards)", grid_ok)
sim_rtp = returned / spent
check(f"simulated RTP {sim_rtp:.4f} in [0.93, 0.97]",
      0.93 <= sim_rtp <= 0.97)
check(f"simulated any-prize {wins / N:.4f} in [0.59, 0.615]",
      0.59 <= wins / N <= 0.615)
check("balance settled server-side",
      econ.users["u1"]["balance"] == start_balance - spent + returned)

# Invalid bets / insufficient balance do not settle.
econ2 = make_econ(7)
econ2.users["u2"] = {"balance": 50, "name": "poor"}
check("bet 0 rejected", not econ2.scratch("u2", "poor", 0)["ok"])
check("bet over balance rejected",
      not econ2.scratch("u2", "poor", 100)["ok"])
check("balance untouched on rejection",
      econ2.users["u2"]["balance"] == 50)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
