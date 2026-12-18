"""Every action the client sends to /api/action must be accepted
by the Worker's handleAction whitelist, and handled by the bot.

Regression test: abyss pachinko shipped with the client sending
action "pachinko" while the Worker whitelist lacked it, so every
challenge was rejected with 400 bad_action before reaching the bot
and the page only showed a generic failure message.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
client = (ROOT / "public" / "index.html").read_text()
worker = (ROOT / "worker" / "src" / "index.js").read_text()
bot = (Path.home() / "MUSE_DISCORD_BOT" / "bot"
       / "casino_link.py").read_text()

passed = failed = 0


def check(name, cond):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS {name}")
    else:
        failed += 1
        print(f"FAIL {name}")


# Actions the client sends via postAction / runAction / hlDo.
sent = set(re.findall(
    r'(?:postAction|runAction|hlDo)\("([a-z_]+)"', client))
check(f"client sends actions {sorted(sent)}", len(sent) >= 5)

# Worker whitelist in handleAction.
allowed = set(re.findall(r'body\.action === "([a-z_]+)"', worker))
for action in sorted(sent):
    check(f"worker allows {action}", action in allowed)

# Bot dispatch in casino_link.execute_action.
handled = set(re.findall(r'msg\.get\("action"\) == "([a-z_]+)"', bot))
for action in sorted(sent):
    check(f"bot handles {action}", action in handled)

# Pachinko specifically: fixed bet, no client amount forwarded.
check("pachinko in worker whitelist", "pachinko" in allowed)
check("pachinko handled by bot", "pachinko" in handled)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
