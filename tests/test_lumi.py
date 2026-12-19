"""Integration test for the ルミ限定カジノ (CASINO_MODE=lumi).

Usage: start the lumi env first, then run with the bot venv python.
  npx wrangler dev --env lumi --local --port 8792   # 別ターミナル
  ~/MUSE_DISCORD_BOT/venv/bin/python tests/test_lumi.py
Uses test secrets from .dev.vars only (values never printed).
"""
import asyncio
import base64
import hashlib
import hmac
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import websockets

BASE = "http://127.0.0.1:8792"
WS = "ws://127.0.0.1:8792"


def _dev_var(name, default=""):
    try:
        for line in open(".dev.vars"):
            if line.startswith(name + "="):
                return line.split("=", 1)[1].strip()
    except OSError:
        pass
    return default


BOT_KEY = _dev_var("BOT_KEY", "test-bot-key")
SESSION_SECRET = _dev_var("SESSION_SECRET", "test-session-secret")
PASS = []


def check(name, cond):
    PASS.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def http(path, method="GET", body=None, cookie=None, form=None):
    req = urllib.request.Request(BASE + path, method=method)
    data = None
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
    elif body is not None:
        data = json.dumps(body).encode()
        req.add_header("Content-Type", "application/json")
    if cookie:
        req.add_header("Cookie", cookie)
    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(req, data=data, timeout=15) as res:
            return res.status, dict(res.headers), res.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode()


def sign(payload, key):
    body = base64.urlsafe_b64encode(json.dumps(
        payload, ensure_ascii=False, separators=(",", ":"),
    ).encode()).rstrip(b"=").decode()
    sig = base64.urlsafe_b64encode(
        hmac.new(key.encode(), body.encode(), hashlib.sha256).digest()
    ).rstrip(b"=").decode()
    return f"{body}.{sig}"


def login_token(uid, name, nonce, w2=None, exp_offset=600):
    payload = {"uid": str(uid), "name": name,
               "exp": int(time.time()) + exp_offset, "nonce": nonce}
    if w2 is not None:
        payload["w2"] = w2
    return sign(payload, BOT_KEY)


def session_cookie(uid, name, w2=False):
    payload = {"uid": str(uid), "name": name,
               "exp": int(time.time()) + 3600}
    if w2:
        payload["w2"] = True
    return "casino_session=" + sign(payload, SESSION_SECRET)


STATE = {
    "users": {"111": {"name": "alice", "balance": 1000}},
    "lottery": {"pool": 4321, "tickets": {"111": 3}},
    "machines": [{"name": "should-not-leak"}],
}


async def fake_bot(received, balances, ready, stop):
    async with websockets.connect(
        f"{WS}/ws/bot",
        additional_headers={"Authorization": f"Bearer {BOT_KEY}"},
        proxy=None,
    ) as ws:
        await ws.send(json.dumps({"type": "state", "state": STATE}))
        ready.set()
        while not stop.is_set():
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=0.5)
            except asyncio.TimeoutError:
                continue
            msg = json.loads(raw)
            if msg.get("type") != "action":
                continue
            received.append(msg)
            uid, amount = str(msg["uid"]), msg["args"].get("amount", 0)
            if msg["action"] == "debit":
                if balances.get(uid, 0) < amount:
                    result = {"ok": False,
                              "message": "ルミが足りないよ。",
                              "balance": balances.get(uid, 0)}
                else:
                    balances[uid] -= amount
                    result = {"ok": True, "amount": amount,
                              "balance": balances[uid]}
            elif msg["action"] == "credit":
                balances[uid] = balances.get(uid, 0) + amount
                result = {"ok": True, "amount": amount,
                          "balance": balances[uid]}
            else:
                result = {"ok": False, "message": "unexpected action"}
            await ws.send(json.dumps(
                {"type": "result", "id": msg["id"],
                 "uid": uid, "result": result}))


async def ahttp(*args, **kwargs):
    return await asyncio.to_thread(http, *args, **kwargs)


async def recv_until(ws, pred, timeout=5):
    seen = []
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            raw = await asyncio.wait_for(
                ws.recv(), timeout=max(0.1, deadline - time.time()))
        except asyncio.TimeoutError:
            break
        msg = json.loads(raw)
        seen.append(msg)
        if pred(msg):
            return msg, seen
    return None, seen


async def main():
    stamp = int(time.time())

    # --- served page: roulette-only ルミ page, no コイン ---
    status, _, body = http("/")
    check("lumi page 200", status == 200)
    check("lumi page no コイン", "コイン" not in body)
    check("lumi page ルミカジノ + ルミ unit",
          "ルミカジノ" in body and "<small>ルミ</small>" in body)
    check("lumi page mode marker + tabs hidden",
          '__CASINO_MODE__="lumi"' in body
          and ".tabs{display:none" in body
          and "#panelSlot" in body.split("lumiStyle")[1][:400])
    check("lumi page roulette panel present",
          'id="panelRoulette"' in body and 'id="rlQuick"' in body)
    check("lumi page #新世界 guidance",
          "#新世界" in body and "/カジノ" not in body)

    # --- health / public: lumi shape, no lottery ---
    status, _, body = http("/api/health")
    data = json.loads(body)
    check("health lumi mode", status == 200 and data.get("mode") == "lumi"
          and data.get("currency") == "ルミ")
    status, _, body = http("/api/public")
    data = json.loads(body)
    check("public no lottery pool", status == 200
          and data.get("mode") == "lumi" and "pool" not in data
          and "4321" not in body)

    # --- w2 login gate ---
    tok_coin = login_token(111, "alice", f"lumi-coin-{stamp}")
    status, _, body = http(f"/auth/login?t={tok_coin}")
    check("non-w2 login GET refused 403 + guide",
          status == 403 and "#新世界" in body and "コイン" not in body)
    status, _, body = http("/auth/login", "POST", form={"t": tok_coin})
    check("non-w2 login POST refused 403", status == 403)
    tok_false = login_token(111, "alice", f"lumi-false-{stamp}", w2=False)
    status, _, _ = http(f"/auth/login?t={tok_false}")
    check("w2=false login refused", status == 403)

    tok = login_token(111, "alice", f"lumi-w2-{stamp}", w2=True)
    status, _, body = http(f"/auth/login?t={tok}")
    check("w2 login confirm page ルミカジノ",
          status == 200 and "ログインして入る" in body
          and "ルミカジノ" in body)
    status, headers, _ = http("/auth/login", "POST", form={"t": tok})
    cookie = headers.get("Set-Cookie", "").split(";")[0]
    check("w2 login ok + cookie",
          status == 302 and cookie.startswith("casino_session="))
    payload = json.loads(base64.urlsafe_b64decode(
        cookie.split("=", 1)[1].split(".")[0] + "=="))
    check("session keeps w2", payload.get("w2") is True)
    status, _, _ = http("/auth/login", "POST", form={"t": tok})
    check("w2 login nonce reuse rejected", status == 400)

    # --- non-w2 session: 403 everywhere ---
    coin_cookie = session_cookie(111, "alice", w2=False)
    status, _, body = http("/", cookie=coin_cookie)
    check("non-w2 session page 403 + guide",
          status == 403 and "#新世界" in body)
    status, _, body = http("/api/me", cookie=coin_cookie)
    check("non-w2 session me 403 w2_required",
          status == 403 and json.loads(body)["error"] == "w2_required")
    status, _, _ = http("/api/me")
    check("no session me 401", status == 401)

    # --- fake bot (ルミ balances) ---
    received, balances = [], {"111": 1000}
    ready, stop = asyncio.Event(), asyncio.Event()
    bot_task = asyncio.create_task(
        fake_bot(received, balances, ready, stop))
    await asyncio.wait_for(ready.wait(), timeout=10)
    await asyncio.sleep(0.5)

    status, _, body = http("/api/me", cookie=cookie)
    data = json.loads(body)
    check("me lumi balance only", status == 200
          and data["balance"] == 1000 and data["mode"] == "lumi"
          and data["currency"] == "ルミ" and data["name"] == "alice"
          and "pool" not in data and "machines" not in data
          and "seats" not in data and "stories" not in data
          and "should-not-leak" not in body)

    # --- other games refused server-side, bot never asked ---
    for action, args in [("slot", {"bet": 10}),
                         ("pachislot", {"bet": 10, "machine": 0}),
                         ("lottery", {"count": 1}),
                         ("hilo_start", {"bet": 10}),
                         ("chinchiro", {"bet": 10}),
                         ("scratch", {"bet": 10}),
                         ("pachinko", {})]:
        status, _, body = await ahttp(
            "/api/action", "POST",
            {"id": f"lumi-{action}-{stamp}", "action": action,
             "args": args}, cookie)
        check(f"action {action} refused 403", status == 403
              and json.loads(body)["error"] == "game_not_available")
    status, _, _ = await ahttp("/api/seat", "POST",
                               {"op": "sit", "machine": 0}, cookie)
    check("seat refused 403", status == 403)
    status, _, _ = await ahttp("/api/story", "POST",
                               {"op": "reset", "machine": 0}, cookie)
    check("story refused 403", status == 403)
    check("bot received no game actions", received == [])

    # --- table WS: roulette only ---
    try:
        async with websockets.connect(
                f"{WS}/ws/table",
                additional_headers={"Cookie": coin_cookie},
                proxy=None):
            check("non-w2 session ws refused", False)
    except Exception:
        check("non-w2 session ws refused", True)

    async with websockets.connect(
            f"{WS}/ws/table",
            additional_headers={"Cookie": cookie}, proxy=None) as ws:
        first, seen = await recv_until(
            ws, lambda m: m.get("type") == "rl_state", timeout=3)
        check("ws initial state is roulette", first is not None)
        # give any bj/ot state a chance to (not) arrive
        await asyncio.sleep(0.5)
        extra = []
        try:
            while True:
                extra.append(json.loads(
                    await asyncio.wait_for(ws.recv(), timeout=0.3)))
        except asyncio.TimeoutError:
            pass
        types = [m.get("type") for m in seen + extra]
        check("ws sends no bj/ot state",
              "bj_state" not in types and "ot_state" not in types)

        await ws.send(json.dumps({"type": "bj_bet", "amount": 10}))
        msg, _ = await recv_until(
            ws, lambda m: m.get("type") == "bj_error")
        check("bj_bet refused over ws", msg is not None
              and "ルーレットだけ" in msg["message"])
        await ws.send(json.dumps(
            {"type": "ot_create", "bet": 10, "cpu": "weak"}))
        msg, _ = await recv_until(
            ws, lambda m: m.get("type") == "ot_error")
        check("ot_create refused over ws", msg is not None
              and "ルーレットだけ" in msg["message"])
        check("bot still received nothing", received == [])

        # 0ルミ bet rejected with ルミ wording
        await ws.send(json.dumps(
            {"type": "rl_bet", "kind": "red", "amount": 0}))
        msg, _ = await recv_until(
            ws, lambda m: m.get("type") == "rl_error")
        check("rl bet 0 rejected 1ルミ wording", msg is not None
              and "1ルミ" in msg["message"]
              and "コイン" not in msg["message"])

        # 1ルミ bet: debit via bot, bet lands on the table
        await ws.send(json.dumps(
            {"type": "rl_bet", "kind": "red", "amount": 1}))
        msg, _ = await recv_until(
            ws, lambda m: m.get("type") == "rl_state" and any(
                b["amount"] == 1 and b["kind"] == "red"
                for b in m.get("bets", [])))
        check("rl bet 1ルミ on table", msg is not None)
        check("bot debited 1ルミ for roulette",
              len(received) == 1
              and received[0]["action"] == "debit"
              and received[0]["args"]["amount"] == 1
              and received[0]["args"]["game"] == "ルーレット"
              and balances["111"] == 999)

        # over-balance bet: bot refuses, no bet added
        await ws.send(json.dumps(
            {"type": "rl_bet", "kind": "black", "amount": 99999}))
        msg, _ = await recv_until(
            ws, lambda m: m.get("type") == "rl_error")
        check("rl over-balance refused by bot", msg is not None
              and "ルミ" in msg["message"] and balances["111"] == 999)

        # cancel refunds through credit
        await ws.send(json.dumps({"type": "rl_cancel"}))
        msg, _ = await recv_until(
            ws, lambda m: m.get("type") == "rl_state"
            and m.get("bets") == [])
        await asyncio.sleep(0.5)
        check("rl cancel refunds 1ルミ", msg is not None
              and balances["111"] == 1000
              and any(r["action"] == "credit"
                      and r["args"]["amount"] == 1 for r in received))

    stop.set()
    try:
        await asyncio.wait_for(bot_task, timeout=5)
    except (asyncio.TimeoutError, TimeoutError):
        bot_task.cancel()

    failed = [n for n, ok in PASS if not ok]
    print(f"\n{len(PASS) - len(failed)}/{len(PASS)} passed")
    return 1 if failed else 0


sys.exit(asyncio.run(main()))
