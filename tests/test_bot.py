"""Offline tests for casino economy methods + casino_link.

Uses temp state files only; never touches production economy state.
Run with the bot venv: ~/MUSE_DISCORD_BOT/venv/bin/python test_bot.py
"""
import base64
import hashlib
import hmac
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.expanduser("~/MUSE_DISCORD_BOT/bot"))

from economy import Economy
from casino_link import CasinoLink

PASS = []


def check(name, cond):
    PASS.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)


class FakeRng:
    """Deterministic rng: choices returns preset reels, random preset."""

    def __init__(self, reels=None, roll=0.99):
        self.reels = reels or ["1", "2", "3"]
        self.roll = roll

    def choices(self, symbols, weights=None, k=3):
        return list(self.reels[:k])

    def random(self):
        return self.roll

    def choice(self, seq):
        return seq[0]


tmp = tempfile.mkdtemp()
state = os.path.join(tmp, "economy.json")

# --- slot: lose / pair / triple / 7s / insufficient / invalid ---
eco = Economy(state, rng=FakeRng(["1", "2", "3"]))
r = eco.slot_spin(111, "alice", 100)
check("slot lose", r["ok"] and r["mult"] == 0 and r["payout"] == 0
      and r["balance"] == 900 and r["reels"] == ["1", "2", "3"])

eco.rng = FakeRng(["1", "1", "3"])
r = eco.slot_spin(111, "alice", 100)
check("slot pair pays nothing", r["mult"] == 0 and r["payout"] == 0
      and r["balance"] == 800)

eco.rng = FakeRng(["6", "6", "6"])
r = eco.slot_spin(111, "alice", 100)
check("slot sixes 400x", r["mult"] == 400 and r["balance"] == 40700)

eco.rng = FakeRng(["7", "7", "7"])
r = eco.slot_spin(111, "alice", 100)
check("slot sevens 1000x", r["mult"] == 1000 and r["balance"] == 140600)

r = eco.slot_spin(111, "alice", 999999)
check("slot insufficient", not r["ok"]
      and r["error"] == "insufficient_balance" and r["balance"] == 140600)
r = eco.slot_spin(111, "alice", 0)
check("slot invalid bet", not r["ok"] and r["error"] == "invalid_bet")
r = eco.slot_spin(111, "alice", "100")
check("slot non-int bet", not r["ok"])

# legacy message format preserved
eco.rng = FakeRng(["1", "1", "1"])
ok, msg = eco.slot(111, "alice", 100)
check("legacy slot msg", ok and msg.startswith("🎰 【 1 | 1 | 1 】")
      and "🎉 12倍！ 1,200コイン 獲得" in msg)
ok, msg = eco.slot(111, "alice", 0)
check("legacy slot invalid msg", not ok and msg == "賭け金は1コイン以上だよ。")

# --- slot RTP: digits 1-7, weights 32/26/19/11/7/3/2, pair pays 0 ---
_p = [w / 100 for w in eco.SLOT_WEIGHTS]
_rtp = sum(x ** 3 * eco.SLOT_PAYOUTS[d]
           for x, d in zip(_p, eco.SLOT_SYMBOLS))
check("slot RTP ~97%", abs(_rtp - 0.969755) < 1e-9)

# --- lottery buy ---
r = eco.buy_lottery_tickets(111, "alice", 5)
check("lottery buy 5", r["ok"] and r["cost"] == 500 and r["tickets"] == 5
      and r["pool"] == 1000 + 350)
r = eco.buy_lottery_tickets(333, "carol", 100)
check("lottery buy insufficient", not r["ok"] and r["balance"] == 1000)
r = eco.buy_lottery_tickets(111, "alice", 0)
check("lottery invalid count", not r["ok"])
ok, msg = eco.buy_lottery(222, "bob", 1)
check("legacy lottery msg", ok and "🎟️ 宝くじを1枚買ったよ（100コイン）。" in msg
      and "あなたの券: 1枚" in msg)

# --- draw: last_result saved, winners paid ---
eco.rng = FakeRng(roll=0.0)  # every ticket wins
before = {uid: u["balance"] for uid, u in eco.data["users"].items()}
pool = eco._lottery()["pool"]
text = eco._draw_lottery(force=True)
lot = eco._lottery()
check("draw winners", text and "当選" in text
      and lot["last_result"]["winners"] == ["alice", "bob"]
      and lot["last_result"]["share"] == pool // 2
      and lot["pool"] == 1000 and lot["tickets"] == {})
check("draw paid", eco.data["users"]["111"]["balance"]
      == before["111"] + pool // 2)

eco.rng = FakeRng(roll=0.99)
eco.buy_lottery_tickets(111, "alice", 1)
text = eco._draw_lottery(force=True)
check("draw carryover", "当選者なし" in text
      and eco._lottery()["last_result"]["share"] == 0
      and eco._lottery()["pool"] == 1070)

# --- casino_state shape ---
st = eco.casino_state()
check("casino_state", st["users"]["111"]["name"] == "alice"
      and "balance" in st["users"]["111"]
      and st["lottery"]["pool"] == 1070
      and st["lottery"]["lastResult"]["text"] == text)

# --- casino_link: idempotency + login token ---
cfg = os.path.join(tmp, "casino_link.json")
actions = os.path.join(tmp, "casino_actions.json")
key = "test-key-0123456789"
with open(cfg, "w") as f:
    json.dump({"url": "ws://127.0.0.1:9/ws/bot", "key": key,
               "siteUrl": "https://example.invalid"}, f)
eco.rng = FakeRng(["1", "2", "3"])
link = CasinoLink(eco, cfg, actions)
check("link enabled", link.enabled)

bal0 = eco.data["users"]["111"]["balance"]
msg = {"id": "act-1", "action": "slot", "uid": "111", "name": "alice",
       "args": {"bet": 100}}
r1 = link.execute_action(msg)
r2 = link.execute_action(msg)  # retry: must not spin again
check("action idempotent", r1 == r2
      and eco.data["users"]["111"]["balance"] == bal0 - 100)

# persisted across restart
link2 = CasinoLink(eco, cfg, actions)
r3 = link2.execute_action(msg)
check("action idempotent after restart", r3 == r1
      and eco.data["users"]["111"]["balance"] == bal0 - 100)

r = link.execute_action({"id": "act-2", "action": "lottery", "uid": "111",
                         "name": "alice", "args": {"count": 2}})
check("action lottery", r["ok"] and r["tickets"] == 2)
r = link.execute_action({"id": "act-3", "action": "nope", "uid": "111",
                         "name": "alice", "args": {}})
check("action unknown", not r["ok"] and r["error"] == "unknown_action")
r = link.execute_action({"id": "act-4", "action": "slot", "uid": "x",
                         "name": "alice", "args": {"bet": 100}})
check("action invalid user", not r["ok"])

url = link.make_login_url(111, "alice")
token = url.split("t=", 1)[1]
payload, sig = token.split(".")
expect = base64.urlsafe_b64encode(
    hmac.new(key.encode(), payload.encode(), hashlib.sha256).digest()
).rstrip(b"=").decode()
pad = "=" * (-len(payload) % 4)
data = json.loads(base64.urlsafe_b64decode(payload + pad))
check("login token signed", sig == expect and data["uid"] == "111"
      and data["name"] == "alice" and data["nonce"]
      and data["exp"] > 0)

disabled = CasinoLink(eco, os.path.join(tmp, "missing.json"), actions)
check("link disabled without config",
      not disabled.enabled and disabled.make_login_url(1, "x") is None)

failed = [n for n, ok in PASS if not ok]
print(f"\n{len(PASS) - len(failed)}/{len(PASS)} passed")
sys.exit(1 if failed else 0)
