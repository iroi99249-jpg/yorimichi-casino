"""Offline tests for the new casino games on the bot side:
game_debit / game_credit, chinchiro, hilo, and their casino_link
actions (incl. idempotency).

Uses temp state files only; never touches production economy state.
Run with the bot venv:
  ~/MUSE_DISCORD_BOT/venv/bin/python test_new_games_bot.py
"""
import json
import os
import sys
import tempfile
from collections import Counter
from itertools import product

sys.path.insert(0, os.path.expanduser("~/MUSE_DISCORD_BOT/bot"))

from economy import Economy
from casino_link import CasinoLink

PASS = []


def check(name, cond):
    PASS.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)


class FakeRng:
    """Deterministic rng: randint pops preset values (and records the
    requested ranges). Popping from an empty queue raises, which also
    catches unexpected extra draws (e.g. a non-idempotent retry)."""

    def __init__(self, values=()):
        self.values = list(values)
        self.calls = []

    def randint(self, lo, hi):
        self.calls.append((lo, hi))
        return self.values.pop(0)

    def random(self):
        return 0.99

    def choice(self, seq):
        return seq[0]


class RandomOnlyRng:
    """Rng without randint (like the older test_bot.py FakeRng)."""

    def __init__(self, rolls):
        self.rolls = list(rolls)

    def random(self):
        return self.rolls.pop(0)

    def choice(self, seq):
        return seq[0]


tmp = tempfile.mkdtemp()
state = os.path.join(tmp, "economy.json")
eco = Economy(state, rng=FakeRng())

# --- chinchiro: every hand, bet 100, balance tracked from 1000 ---
cases = [
    # dice, hand, mult, payout, balance after
    ((1, 1, 1), "ピンゾロ", 10, 1000, 1900),
    ((3, 3, 3), "ゾロ目", 5, 500, 2300),
    ((6, 4, 5), "シゴロ", 3, 300, 2500),
    ((2, 2, 6), "6の目", 3, 300, 2700),
    ((2, 5, 2), "5の目", 2.5, 250, 2850),
    ((4, 1, 1), "4の目", 2, 200, 2950),
    ((5, 5, 3), "3の目", 1, 100, 2950),
    ((6, 2, 6), "2の目", 1, 100, 2950),
    ((1, 4, 4), "1の目", 0.5, 50, 2900),
    ((3, 1, 2), "ヒフミ", 0, 0, 2800),
    ((2, 4, 6), "役なし", 0, 0, 2700),
]
for dice, hand, mult, payout, balance in cases:
    eco.rng = FakeRng(dice)
    r = eco.chinchiro(111, "alice", 100)
    check(f"chinchiro {hand} {dice}",
          r["ok"] and r["dice"] == list(dice) and r["hand"] == hand
          and r["mult"] == mult and r["payout"] == payout
          and r["bet"] == 100 and r["balance"] == balance
          and eco.rng.calls == [(1, 6)] * 3)

# payout floors: bet 101 x 0.5 -> 50
eco.rng = FakeRng((1, 4, 4))
r = eco.chinchiro(222, "bob", 101)
check("chinchiro payout floor", r["payout"] == 50 and r["balance"] == 949)

# insufficient / invalid bets keep the slot_spin error shape
r = eco.chinchiro(111, "alice", 999999)
check("chinchiro insufficient", not r["ok"]
      and r["error"] == "insufficient_balance" and r["balance"] == 2700)
for bad in (0, -5, "100", True, 10.5, None):
    r = eco.chinchiro(111, "alice", bad)
    check(f"chinchiro invalid bet {bad!r}",
          not r["ok"] and r["error"] == "invalid_bet")

# rng without randint falls back to random()
eco.rng = RandomOnlyRng([0.0, 0.0, 0.0])
r = eco.chinchiro(222, "bob", 100)
check("chinchiro rng fallback", r["ok"] and r["dice"] == [1, 1, 1]
      and r["hand"] == "ピンゾロ")

# exhaustive: all 216 rolls, hand counts and total payout.
# The table sums to 203/216 (~94.0% RTP).
eco.user(888, "carol")["balance"] = 1000000
combos = list(product(range(1, 7), repeat=3))
eco.rng = FakeRng([d for combo in combos for d in combo])
hands = Counter()
total_payout = 0
for _ in combos:
    r = eco.chinchiro(888, "carol", 100)
    assert r["ok"]
    hands[r["hand"]] += 1
    total_payout += r["payout"]
check("chinchiro exhaustive counts",
      hands == Counter({"ピンゾロ": 1, "ゾロ目": 5, "シゴロ": 6,
                        "ヒフミ": 6, "役なし": 108,
                        "6の目": 15, "5の目": 15, "4の目": 15,
                        "3の目": 15, "2の目": 15, "1の目": 15}))
check("chinchiro exhaustive payout sum", total_payout == 20300)

# --- hilo: start -> win -> win -> cashout ---
r = eco.hilo_guess(333, "dave", "high")
check("hilo guess without session",
      not r["ok"] and r["error"] == "hilo_not_active"
      and r["active"] is False)
r = eco.hilo_cashout(333, "dave")
check("hilo cashout without session",
      not r["ok"] and r["error"] == "hilo_not_active")
r = eco.hilo_start(333, "dave", 0)
check("hilo invalid bet", not r["ok"] and r["error"] == "invalid_bet")
r = eco.hilo_start(333, "dave", 999999)
check("hilo insufficient", not r["ok"]
      and r["error"] == "insufficient_balance" and r["balance"] == 1000)

eco.rng = FakeRng([7, 2])  # r=7, s=2
r = eco.hilo_start(333, "dave", 100)
check("hilo start", r["ok"] and r["card"] == {"r": 7, "s": 2}
      and r["bet"] == 100 and r["mult"] == 1.0 and r["streak"] == 0
      and r["balance"] == 900 and r["active"] is True
      and eco.rng.calls == [(1, 13), (0, 3)])

r = eco.hilo_start(333, "dave", 50)
check("hilo double start rejected", not r["ok"]
      and r["error"] == "hilo_active" and r["balance"] == 900
      and r["card"] == {"r": 7, "s": 2} and r["active"] is True)

r = eco.hilo_guess(333, "dave", "up")
check("hilo invalid direction", not r["ok"]
      and r["error"] == "invalid_direction" and r["active"] is True)

# high from 7: p=6/12 (draw excluded), mult = floor2(0.94/0.5) = 1.88
eco.rng = FakeRng([10, 1])
r = eco.hilo_guess(333, "dave", "high")
check("hilo win 1", r["ok"] and r["won"] is True
      and r["prevCard"] == {"r": 7, "s": 2}
      and r["card"] == {"r": 10, "s": 1} and r["mult"] == 1.88
      and r["streak"] == 1 and r["balance"] == 900
      and r["active"] is True and r["payout"] == 0
      and r["potentialPayout"] == 188)
with open(state) as f:
    saved = json.load(f)["users"]["333"]["hilo"]
check("hilo session persisted as displayed",
      saved == {"bet": 100, "mult": 1.88, "streak": 1,
                "card": {"r": 10, "s": 1}})

# low from 10: p=9/12, mult = floor2(1.88 * 0.94 / 0.75) = 2.35
eco.rng = FakeRng([4, 0])
r = eco.hilo_guess(333, "dave", "low")
check("hilo win 2", r["ok"] and r["won"] is True and r["mult"] == 2.35
      and r["streak"] == 2 and r["potentialPayout"] == 235)

r = eco.hilo_cashout(333, "dave")
check("hilo cashout", r["ok"] and r["payout"] == 235 and r["bet"] == 100
      and r["mult"] == 2.35 and r["streak"] == 2
      and r["balance"] == 1135 and r["active"] is False)
r = eco.hilo_cashout(333, "dave")
check("hilo cashout twice rejected",
      not r["ok"] and r["error"] == "hilo_not_active")

# --- hilo: lose / same rank is a draw ---
eco.rng = FakeRng([5, 0])
eco.hilo_start(444, "erin", 100)
eco.rng = FakeRng([3, 1])
r = eco.hilo_guess(444, "erin", "high")
check("hilo lose", r["ok"] and r["won"] is False and r["payout"] == 0
      and r["balance"] == 900 and r["active"] is False)
r = eco.hilo_cashout(444, "erin")
check("hilo session gone after lose",
      not r["ok"] and r["error"] == "hilo_not_active")

eco.rng = FakeRng([8, 3])
eco.hilo_start(444, "erin", 100)
eco.rng = FakeRng([8, 0])
r = eco.hilo_guess(444, "erin", "low")
check("hilo same rank draws and continues",
      r["ok"] and r["won"] is False and r["draw"] is True
      and r["card"] == {"r": 8, "s": 0} and r["mult"] == 1.0
      and r["streak"] == 0 and r["potentialPayout"] == 100
      and r["balance"] == 800 and r["active"] is True)
# win after a draw: high from 8, p=5/12, mult = floor2(0.94*12/5) = 2.25
eco.rng = FakeRng([12, 1])
r = eco.hilo_guess(444, "erin", "high")
check("hilo win after draw", r["ok"] and r["won"] is True
      and r["draw"] is False and r["mult"] == 2.25
      and r["streak"] == 1 and r["active"] is True)
# draw again keeps the grown mult/streak, then cashout pays it
eco.rng = FakeRng([12, 2])
r = eco.hilo_guess(444, "erin", "low")
check("hilo draw keeps mult and streak",
      r["ok"] and r["draw"] is True and r["mult"] == 2.25
      and r["streak"] == 1 and r["potentialPayout"] == 225
      and r["balance"] == 800 and r["active"] is True)
r = eco.hilo_cashout(444, "erin")
check("hilo cashout after draws", r["ok"] and r["payout"] == 225
      and r["balance"] == 1025 and r["active"] is False)

# --- hilo: p=0 direction rejected, session kept ---
eco.rng = FakeRng([13, 1])
eco.hilo_start(444, "erin", 100)
eco.rng = FakeRng()  # must not draw a card for the rejected guess
r = eco.hilo_guess(444, "erin", "high")
check("hilo p=0 high rejected", not r["ok"]
      and r["error"] == "hilo_impossible" and r["active"] is True
      and r["card"] == {"r": 13, "s": 1} and r["balance"] == 925
      and eco.rng.calls == [])
# low from 13: p=12/12=1 (cannot lose), mult stays 1.0
eco.rng = FakeRng([1, 2])
r = eco.hilo_guess(444, "erin", "low")
check("hilo win after p=0 rejection", r["ok"] and r["won"] is True
      and r["mult"] == 1.0 and r["streak"] == 1)
r = eco.hilo_cashout(444, "erin")
check("hilo cashout after p=0", r["payout"] == 100
      and r["balance"] == 1025)

eco.rng = FakeRng([1, 0])
eco.hilo_start(444, "erin", 100)
r = eco.hilo_guess(444, "erin", "low")
check("hilo p=0 low rejected", not r["ok"]
      and r["error"] == "hilo_impossible" and r["active"] is True)
r = eco.hilo_cashout(444, "erin")  # immediate cashout refunds the bet
check("hilo immediate cashout refunds", r["payout"] == 100
      and r["mult"] == 1.0 and r["streak"] == 0 and r["balance"] == 1025)

# hilo session survives an Economy reload (separate state file)
state2 = os.path.join(tmp, "economy2.json")
eco2 = Economy(state2, rng=FakeRng([6, 1]))
eco2.hilo_start(555, "frank", 100)
eco2b = Economy(state2, rng=FakeRng([9, 0]))
r = eco2b.hilo_guess(555, "frank", "high")
# p=7/12, mult = floor2(0.94 * 12/7) = 1.61
check("hilo session survives reload", r["ok"] and r["won"] is True
      and r["prevCard"] == {"r": 6, "s": 1} and r["mult"] == 1.61)

# --- game_debit / game_credit ---
r = eco.game_debit(666, "gina", 200, "ルーレット")
check("game_debit", r["ok"] and r["amount"] == 200
      and r["balance"] == 800 and r["game"] == "ルーレット"
      and eco.data["trades"][0]["text"]
      == "🎰 gina ルーレット賭け 200コイン")
r = eco.game_debit(666, "gina", 999999, "ルーレット")
check("game_debit insufficient", not r["ok"]
      and r["error"] == "insufficient_balance" and r["balance"] == 800)
for bad in (0, -1, "100", True, None):
    r = eco.game_debit(666, "gina", bad, "ルーレット")
    check(f"game_debit invalid {bad!r}",
          not r["ok"] and r["error"] == "invalid_bet")
r = eco.game_credit(666, "gina", 350, "ルーレット")
check("game_credit", r["ok"] and r["amount"] == 350
      and r["balance"] == 1150 and r["game"] == "ルーレット"
      and eco.data["trades"][0]["text"]
      == "🎰 gina ルーレット払い戻し 350コイン")
r = eco.game_credit(666, "gina", 0, "ルーレット")
check("game_credit zero ok", r["ok"] and r["balance"] == 1150)
for bad in (-1, "100", True, None):
    r = eco.game_credit(666, "gina", bad, "ルーレット")
    check(f"game_credit invalid {bad!r}",
          not r["ok"] and r["error"] == "invalid_amount")
r = eco.game_debit(666, "gina", 10, "悪\nい   ラベル" + "x" * 40)
check("game label sanitized", r["ok"] and "\n" not in r["game"]
      and len(r["game"]) <= 32 and r["balance"] == 1140)
r = eco.game_debit(666, "gina", 10, None)
check("game label default", r["ok"] and r["game"] == "カジノ")

# bj_debit / bj_credit unchanged (shape and log wording)
r = eco.bj_debit(666, "gina", 100)
check("bj_debit unchanged", r == {"ok": True, "amount": 100,
                                  "balance": 1030}
      and eco.data["trades"][0]["text"]
      == "🃏 gina ブラックジャック賭け 100コイン")
r = eco.bj_credit(666, "gina", 150)
check("bj_credit unchanged", r == {"ok": True, "amount": 150,
                                   "balance": 1180}
      and eco.data["trades"][0]["text"]
      == "🃏 gina ブラックジャック払い戻し 150コイン")
r = eco.bj_debit(666, "gina", 0)
check("bj_debit invalid unchanged", not r["ok"]
      and r["error"] == "invalid_bet")
r = eco.bj_credit(666, "gina", -1)
check("bj_credit invalid unchanged", not r["ok"]
      and r["error"] == "invalid_amount")

# --- casino_link: new actions + idempotency ---
cfg = os.path.join(tmp, "casino_link.json")
actions = os.path.join(tmp, "casino_actions.json")
with open(cfg, "w") as f:
    json.dump({"url": "ws://127.0.0.1:9/ws/bot", "key": "test-key",
               "siteUrl": "https://example.invalid"}, f)
eco.rng = FakeRng()
link = CasinoLink(eco, cfg, actions)


def act(action_id, action, args, uid="777", name="hank"):
    return link.execute_action(
        {"id": action_id, "action": action, "uid": uid,
         "name": name, "args": args})


msg = {"id": "d1", "action": "debit", "uid": "777", "name": "hank",
       "args": {"amount": 100, "game": "ルーレット"}}
r1 = link.execute_action(msg)
r2 = link.execute_action(msg)  # retry: must not debit twice
check("link debit idempotent", r1 == r2 and r1["ok"]
      and r1["balance"] == 900 and r1["game"] == "ルーレット"
      and eco.data["users"]["777"]["balance"] == 900)

r1 = act("c1", "credit", {"amount": 250, "game": "ルーレット"})
r2 = act("c1", "credit", {"amount": 250, "game": "ルーレット"})
check("link credit idempotent", r1 == r2 and r1["balance"] == 1150
      and eco.data["users"]["777"]["balance"] == 1150)

r = act("d2", "debit", {"amount": 10, "game": "evil\nlabel"})
check("link unknown game rounded to カジノ",
      r["ok"] and r["game"] == "カジノ" and r["balance"] == 1140
      and "evil" not in eco.data["trades"][0]["text"])
r = act("d3", "debit", {"amount": 10, "game": "roulette"})
check("link english game label", r["ok"] and r["game"] == "ルーレット"
      and r["balance"] == 1130)

eco.rng = FakeRng([1, 1, 1])
r1 = act("ch1", "chinchiro", {"bet": 100})
r2 = act("ch1", "chinchiro", {"bet": 100})  # no second roll / payout
check("link chinchiro idempotent", r1 == r2 and r1["ok"]
      and r1["hand"] == "ピンゾロ" and r1["payout"] == 1000
      and r1["balance"] == 2030
      and eco.data["users"]["777"]["balance"] == 2030)

eco.rng = FakeRng([7, 2])
r1 = act("h1", "hilo_start", {"bet": 100})
r2 = act("h1", "hilo_start", {"bet": 100})
check("link hilo_start idempotent", r1 == r2 and r1["ok"]
      and r1["balance"] == 1930
      and eco.data["users"]["777"]["balance"] == 1930)

eco.rng = FakeRng([10, 1])
r1 = act("h2", "hilo_guess", {"dir": "high"})
r2 = act("h2", "hilo_guess", {"dir": "high"})  # no second draw
check("link hilo_guess idempotent", r1 == r2 and r1["ok"]
      and r1["won"] is True and r1["mult"] == 1.88
      and eco.data["users"]["777"]["balance"] == 1930)

r1 = act("h3", "hilo_cashout", {})
r2 = act("h3", "hilo_cashout", {})  # no double credit
check("link hilo_cashout idempotent", r1 == r2 and r1["ok"]
      and r1["payout"] == 188 and r1["balance"] == 2118
      and eco.data["users"]["777"]["balance"] == 2118)
check("link hilo session cleared",
      "hilo" not in eco.data["users"]["777"])

# idempotency survives a link restart (persisted action results)
link2 = CasinoLink(eco, cfg, actions)
r3 = link2.execute_action(msg)
check("link debit idempotent after restart", r3["balance"] == 900
      and eco.data["users"]["777"]["balance"] == 2118)

r = act("x1", "nope", {})
check("link unknown action still rejected",
      not r["ok"] and r["error"] == "unknown_action")

failed = [n for n, ok in PASS if not ok]
print(f"\n{len(PASS) - len(failed)}/{len(PASS)} passed")
sys.exit(1 if failed else 0)
