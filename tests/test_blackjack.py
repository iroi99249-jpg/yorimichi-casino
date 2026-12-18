"""Offline tests for blackjack bot-side debit/credit + idempotency.

Run with the bot venv: ~/MUSE_DISCORD_BOT/venv/bin/python tests/test_blackjack.py
Engine (hand value / payout) tests: node tests/test_blackjack.mjs
"""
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


tmp = tempfile.mkdtemp()
eco = Economy(os.path.join(tmp, "economy.json"))

r = eco.bj_debit(111, "alice", 400)
check("bj debit", r["ok"] and r["balance"] == 600)
r = eco.bj_debit(111, "alice", 601)
check("bj debit insufficient", not r["ok"]
      and r["error"] == "insufficient_balance" and r["balance"] == 600)
r = eco.bj_debit(111, "alice", 0)
check("bj debit invalid zero", not r["ok"])
r = eco.bj_debit(111, "alice", "100")
check("bj debit invalid type", not r["ok"])
r = eco.bj_debit(111, "alice", True)
check("bj debit invalid bool", not r["ok"])
r = eco.bj_credit(111, "alice", 1000)
check("bj credit", r["ok"] and r["balance"] == 1600)
r = eco.bj_credit(111, "alice", -5)
check("bj credit negative rejected", not r["ok"] and eco.user(111, "alice")["balance"] == 1600)

# casino_link: bj actions execute once per id
link = CasinoLink(eco, os.path.join(tmp, "no-config.json"),
                  os.path.join(tmp, "actions.json"))
msg = {"id": "bj-bet-1-111-aaaaaaaa", "action": "bj_bet",
       "uid": "111", "name": "alice", "args": {"amount": 600}}
r1 = link.execute_action(msg)
r2 = link.execute_action(msg)
check("bj_bet idempotent", r1["ok"] and r2 == r1
      and eco.user(111, "alice")["balance"] == 1000)
msg = {"id": "bj-pay-1-111", "action": "bj_payout",
       "uid": "111", "name": "alice", "args": {"amount": 1500}}
r1 = link.execute_action(msg)
r2 = link.execute_action(msg)
check("bj_payout idempotent", r1["ok"] and r2 == r1
      and eco.user(111, "alice")["balance"] == 2500)

failed = [n for n, ok in PASS if not ok]
print(f"\n{len(PASS) - len(failed)}/{len(PASS)} PASS")
sys.exit(1 if failed else 0)
