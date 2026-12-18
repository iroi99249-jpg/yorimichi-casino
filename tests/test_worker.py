"""Integration test against `wrangler dev --local` with a fake bot.

Usage: start wrangler dev on port 8791 first, then run this with the
bot venv python. Uses test secrets from .dev.vars only.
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

BASE = "http://127.0.0.1:8791"
def _dev_var(name, default=""):
    try:
        for line in open(".dev.vars"):
            if line.startswith(name + "="):
                return line.split("=", 1)[1].strip()
    except OSError:
        pass
    return default


BOT_KEY = _dev_var("BOT_KEY", "test-bot-key")
PASS = []


def check(name, cond):
    PASS.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)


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
    # Don't follow redirects so we can inspect Set-Cookie.
    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(req, data=data, timeout=15) as res:
            return res.status, dict(res.headers), res.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def login_token(uid, name, exp_offset=600, nonce="nonce-1", key=BOT_KEY):
    payload = base64.urlsafe_b64encode(json.dumps(
        {"uid": str(uid), "name": name,
         "exp": int(time.time()) + exp_offset, "nonce": nonce},
        ensure_ascii=False, separators=(",", ":"),
    ).encode()).rstrip(b"=").decode()
    sig = base64.urlsafe_b64encode(
        hmac.new(key.encode(), payload.encode(), hashlib.sha256).digest()
    ).rstrip(b"=").decode()
    return f"{payload}.{sig}"


STATE = {
    "users": {
        "111": {"name": "alice", "balance": 5000},
        "222": {"name": "bob", "balance": 777},
    },
    "lottery": {"pool": 4321, "tickets": {"111": 3, "222": 9},
                "lastDraw": "2026-12-14",
                "lastResult": {"text": "🎟️ 宝くじ抽選、当選者なし。"}},
}


async def fake_bot(received, ready, stop):
    async with websockets.connect(
        "ws://127.0.0.1:8791/ws/bot",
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
            if msg.get("type") == "action":
                received.append(msg)
                if msg["action"] == "slot":
                    result = {"ok": True, "reels": ["🍒", "🍒", "🍇"],
                              "bet": msg["args"]["bet"], "mult": 2,
                              "payout": msg["args"]["bet"] * 2,
                              "balance": 5100}
                else:
                    result = {"ok": True, "count": msg["args"]["count"],
                              "cost": 100 * msg["args"]["count"],
                              "pool": 4391, "tickets": 4, "balance": 4900}
                await ws.send(json.dumps(
                    {"type": "result", "id": msg["id"],
                     "uid": msg["uid"], "result": result}))


async def ahttp(*args, **kwargs):
    # Blocking http() must not stall the fake bot's event loop.
    return await asyncio.to_thread(http, *args, **kwargs)


async def main():
    # health + bot offline action path (before fake bot connects)
    status, _, body = http("/api/health")
    check("health", status == 200 and json.loads(body)["ok"])

    status, _, _ = http("/api/me")
    check("me unauthorized", status == 401)

    # login: bad sig / expired rejected
    status, _, _ = http(f"/auth/login?t={login_token(111, 'alice', key='wrong')}")
    check("login bad sig rejected", status == 400)
    status, _, _ = http(f"/auth/login?t={login_token(111, 'alice', exp_offset=-10, nonce='n-exp')}")
    check("login expired rejected", status == 400)

    # login two-step: GET (Discord preview) must not burn the nonce;
    # POST (button) consumes it and sets the session cookie.
    tok = login_token(111, "alice", nonce=f"nonce-alice-{int(time.time())}")
    status, _, body = http(f"/auth/login?t={tok}")
    check("login GET confirm page", status == 200 and "ログインして入る" in body)
    status, _, _ = http(f"/auth/login?t={tok}")
    check("login GET again still ok", status == 200)
    status, headers, _ = http("/auth/login", "POST", form={"t": tok})
    cookie = headers.get("Set-Cookie", "").split(";")[0]
    check("login ok + cookie", status == 302 and cookie.startswith("casino_session="))
    status, _, _ = http("/auth/login", "POST", form={"t": tok})
    check("login nonce reuse rejected", status == 400)

    # action while bot offline -> 503, not queued
    status, _, body = await ahttp("/api/action", "POST",
                           {"id": "offline-1", "action": "slot",
                            "args": {"bet": 100}}, cookie)
    check("bot offline 503", status == 503
          and json.loads(body)["error"] == "bot_offline")

    # bad bet rejected before reaching bot (賭け金は自由・上限なし。
    # 0や非整数だけ弾く)
    status, _, _ = http("/api/action", "POST",
                        {"id": "badbet-1", "action": "slot",
                         "args": {"bet": 0}}, cookie)
    check("bad bet rejected", status == 400)
    status, _, _ = http("/api/action", "POST",
                        {"id": "badbet-2", "action": "slot",
                         "args": {"bet": 1.5}}, cookie)
    check("fractional bet rejected", status == 400)
    # arbitrary big bet passes validation (bot offline -> 503, not 400)
    status, _, _ = http("/api/action", "POST",
                        {"id": "bigbet-1", "action": "slot",
                         "args": {"bet": 1234567}}, cookie)
    check("arbitrary bet accepted", status == 503)

    received, ready, stop = [], asyncio.Event(), asyncio.Event()
    bot_task = asyncio.create_task(fake_bot(received, ready, stop))
    await asyncio.wait_for(ready.wait(), timeout=10)
    await asyncio.sleep(0.5)  # let state land in DO storage

    status, _, body = http("/api/health")
    check("health botOnline", json.loads(body)["botOnline"] is True)

    # /api/me returns only own balance/tickets
    status, _, body = http("/api/me", cookie=cookie)
    data = json.loads(body)
    check("me own balance only", status == 200 and data["balance"] == 5000
          and data["myTickets"] == 3 and data["pool"] == 4321
          and "777" not in body and "bob" not in body)

    # public: pool visible, no balances
    status, _, body = http("/api/public")
    data = json.loads(body)
    check("public pool no balances", data["pool"] == 4321
          and data["totalTickets"] == 12 and "5000" not in body
          and "777" not in body)

    # slot action round-trip
    status, _, body = await ahttp("/api/action", "POST",
                           {"id": f"spin-{int(time.time())}", "action": "slot",
                            "args": {"bet": 100}}, cookie)
    data = json.loads(body)
    check("slot action result", status == 200 and data["result"]["mult"] == 2
          and data["result"]["balance"] == 5100)
    check("bot received uid from session",
          received and received[-1]["uid"] == "111")

    # duplicate id -> cached, bot not asked again
    n = len(received)
    status, _, body = await ahttp("/api/action", "POST",
                           {"id": f"spin-{int(time.time())}", "action": "slot",
                            "args": {"bet": 100}}, cookie)
    data = json.loads(body)
    check("duplicate id cached", data.get("cached") is True
          and len(received) == n)

    # another user reusing the id -> conflict, no result leak
    tok2 = login_token(222, "bob", nonce=f"nonce-bob-{int(time.time())}")
    status, headers, _ = http("/auth/login", "POST", form={"t": tok2})
    cookie2 = headers.get("Set-Cookie", "").split(";")[0]
    status, _, body = await ahttp("/api/action", "POST",
                           {"id": f"spin-{int(time.time())}", "action": "slot",
                            "args": {"bet": 100}}, cookie2)
    check("id conflict other user", status == 409 and "5100" not in body)

    # lottery action
    status, _, body = await ahttp("/api/action", "POST",
                           {"id": f"lot-{int(time.time())}", "action": "lottery",
                            "args": {"count": 1}}, cookie)
    data = json.loads(body)
    check("lottery action result", status == 200
          and data["result"]["tickets"] == 4)

    # tampered session cookie rejected
    status, _, _ = http("/api/me", cookie=cookie + "x")
    check("tampered session rejected", status == 401)

    stop.set()
    try:
        await asyncio.wait_for(bot_task, timeout=5)
    except (asyncio.TimeoutError, TimeoutError):
        bot_task.cancel()
    await asyncio.sleep(0.5)
    status, _, body = await ahttp("/api/action", "POST",
                           {"id": "offline-2", "action": "slot",
                            "args": {"bet": 100}}, cookie)
    check("bot offline again 503", status == 503)

    failed = [n for n, ok in PASS if not ok]
    print(f"\n{len(PASS) - len(failed)}/{len(PASS)} passed")
    return 1 if failed else 0


sys.exit(asyncio.run(main()))
