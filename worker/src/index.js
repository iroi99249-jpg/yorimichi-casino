// Yorimichi Casino: slot + lottery + blackjack + roulette +
// hilo + chinchiro website (Worker + DO).
//
// Roles
//   bot  - the resident Discord bot (test2). Authenticated with BOT_KEY.
//          Pushes casino state snapshots; executes slot / lottery
//          actions against the real coin balances and returns results.
//   user - a Discord member who opened a one-time login link issued
//          by the bot (/カジノ or the stock-board button). The link
//          token is HMAC-signed with BOT_KEY, expires in 10 minutes
//          and its nonce is single-use; the Worker then issues a
//          30-day session cookie (HMAC-signed with SESSION_SECRET).
//
// The Durable Object is the relay + store: latest bot state, used
// login nonces, and completed action results (idempotency cache).
// It only ever returns the requesting user's own balance / tickets;
// the lottery pool and last result are public. When the bot is not
// connected, actions fail fast with 503 (never queued for later).

const SESSION_COOKIE = "casino_session";
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const ACTION_TIMEOUT_MS = 10000;
const RESULT_CACHE_LIMIT = 500;
// 賭け金は自由（上限なし）。1e15（1000兆）はJSの整数精度を守るための桁あふれガードで、
// 実際の上限は残高（Bot側で検証）。

// ---------- casino mode ----------
// CASINO_MODE=lumi deploys this same code as a separate Worker/DO
// (wrangler [env.lumi]) serving the ルミ (world-2) roulette-only
// casino. Unset / anything else is the original coin casino with
// identical behaviour. In lumi mode the bot pushes ルミ balances in
// state, login links carry "w2": true, and every game except
// roulette is refused server-side.
export function isLumi(env) {
  return !!env && env.CASINO_MODE === "lumi";
}

export function currencyUnit(env) {
  return isLumi(env) ? "ルミ" : "コイン";
}

const LUMI_GUIDE = "Discordの#新世界のボタンから入ってね。";
const LUMI_ONLY_ROULETTE = "ルミカジノではルーレットだけ遊べるよ。";

// Transform the shared page into the lumi page: ルミ表記 (no コイン
// anywhere in the served HTML), roulette-only chrome, #新世界 login
// guidance. The in-page script reads window.__CASINO_MODE__ to pick
// the roulette tab first and swap in the lumi quick-bet buttons.
export function lumiHtml(html) {
  const inject = `<script>window.__CASINO_MODE__="lumi";</script>
<style id="lumiStyle">
.tabs{display:none!important}
#panelSlot,#panelLottery,#panelBj,#panelHilo,#panelChinchiro,
#panelScratch,#panelPachinko,#panelOthello{display:none!important}
</style>
`;
  return String(html)
    .replace(
      "コインはDiscordの「よりみち」と共通だよ",
      "ルミはDiscordの「#新世界」と共通だよ")
    .replace(
      /Discordで <code>\/カジノ<\/code> と打つか、<br>\s*#株価ボードの「カジノサイト」ボタンから<br>\s*ログインリンクをもらって開いてね。/,
      "Discordの #新世界 のボタンから<br>ログインリンクをもらって開いてね。")
    .replaceAll(
      "ログインが切れているよ。Discordで /カジノ と打ってね。",
      `ログインが切れているよ。${LUMI_GUIDE}`)
    .replaceAll("よりみちカジノ", "ルミカジノ")
    .replaceAll("YORIMICHI CASINO", "LUMI CASINO")
    .replaceAll("コイン", "ルミ")
    .replace("</head>", `${inject}</head>`);
}

// ---------- small helpers ----------

function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return new Uint8Array(sig);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function verifySigned(secret, token) {
  if (!secret || !token || typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return null;
  const expected = await hmac(secret, payload);
  let given;
  try {
    given = b64urlDecode(sig);
  } catch {
    return null;
  }
  if (!timingSafeEqual(expected, given)) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
  } catch {
    return null;
  }
}

async function makeSession(env, user) {
  const payload = b64urlEncode(
    new TextEncoder().encode(
      JSON.stringify({
        uid: String(user.uid),
        name: String(user.name || "?").slice(0, 64),
        exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
        // World-2 (ルミ) logins keep w2 in the session so the lumi
        // Worker can refuse coin-casino sessions. Coin sessions
        // issued without w2 keep the exact old payload shape.
        ...(user.w2 === true ? { w2: true } : {}),
      }),
    ),
  );
  const sig = b64urlEncode(await hmac(env.SESSION_SECRET, payload));
  return `${payload}.${sig}`;
}

async function readSession(env, request) {
  if (!env.SESSION_SECRET) return null;
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!match) return null;
  const data = await verifySigned(env.SESSION_SECRET, match[1]);
  if (!data || !data.uid || !/^\d+$/.test(String(data.uid))) return null;
  if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
  return {
    uid: String(data.uid), name: String(data.name || "?"),
    w2: data.w2 === true,
  };
}

// Session gate shared by the user APIs. In lumi mode a session
// without w2 (e.g. issued by the coin casino) is refused with 403
// plus the #新世界 guidance; coin mode is unchanged.
async function requireSession(env, request) {
  const session = await readSession(env, request);
  if (!session) {
    return { response: json({ error: "unauthorized" }, 401) };
  }
  if (isLumi(env) && !session.w2) {
    return {
      response: json(
        { error: "w2_required", message: LUMI_GUIDE }, 403),
    };
  }
  return { session };
}

function cookieHeader(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function hub(env) {
  return env.CASINO.get(env.CASINO.idFromName("yorimichi-casino"));
}

async function hubFetch(env, path, init = {}) {
  return hub(env).fetch(new Request(`https://casino${path}`, init));
}

// ---------- slot story (液晶の物語演出) ----------
// Per-user progress for the slot LCD adventure. Purely cosmetic:
// no coins are attached, so advancing it can never affect balances.
// 4 chapters x 14 scenes; after the last chapter it loops (周回).
export const STORY_CHAPTERS = 4;
export const STORY_SCENES = 14;
export const STORY_ADVANCE = {
  miss: 1, near: 1, win: 2, blackout: 3, bigwin: 4, jackpot: 6,
};

export function storyNormalize(p) {
  const n = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);
  const out = {
    chapter: Math.min(n(p && p.chapter, 0), STORY_CHAPTERS - 1),
    scene: Math.min(n(p && p.scene, 0), STORY_SCENES - 1),
    loop: Math.max(1, n(p && p.loop, 1)),
    spins: n(p && p.spins, 0),
    clears: n(p && p.clears, 0),
  };
  return out;
}

// Advance by the spin outcome. Returns the new progress plus which
// chapters were cleared along the way (for the clear fanfare).
export function storyAdvance(p, kind) {
  const steps = STORY_ADVANCE[kind];
  if (!steps) return null;
  const prog = storyNormalize(p);
  prog.spins += 1;
  prog.scene += steps;
  const cleared = [];
  while (prog.scene >= STORY_SCENES) {
    prog.scene -= STORY_SCENES;
    cleared.push(prog.chapter);
    prog.clears += 1;
    prog.chapter += 1;
    if (prog.chapter >= STORY_CHAPTERS) {
      prog.chapter = 0;
      prog.loop += 1;
    }
  }
  return { progress: prog, cleared };
}

// ---------- pachislot machines: seat lock ----------
// 3 shared machines; machine state lives on the bot (authoritative,
// persistent), the seat lock lives here in DO storage. Only the
// seated player may spin that machine; the lock expires after
// SEAT_TTL_MS without a heartbeat/spin so an abandoned seat frees
// itself. Story progress is per machine (story:machine:{id}) so
// the next player continues the previous player's story too.
export const PACHI_MACHINES = 3;
export const SEAT_TTL_MS = 90 * 1000;

export function seatPublic(seat, uid, now) {
  if (!seat || !seat.uid || seat.expiresAt <= now) return null;
  return {
    name: seat.name || "?",
    mine: String(seat.uid) === String(uid),
    expiresAt: seat.expiresAt,
  };
}

// ---------- Durable Object: relay + store ----------

export class CasinoHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.lumi = isLumi(env);
    this.unit = currencyUnit(env);
    this.pending = new Map(); // action id -> {resolve, timer}
    this.table = null; // blackjack table (lazy-loaded from storage)
    this.rlTable = null; // roulette table (lazy-loaded)
    this.otRooms = null; // othello rooms (lazy-loaded)
    this.crMigrated = false; // legacy crash table refunded/removed
    this.pendingPayouts = null; // shared payout queue (roulette)
    this.bjBusy = new Set(); // uids with a table message in flight
    this.seatChain = Promise.resolve(); // serialises seat ops
    this.lateDebits = new Map(); // timed-out debit id -> refund info
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  // Serialise seat read-modify-write so two players cannot both
  // take the same seat through interleaved storage awaits.
  seatOp(fn) {
    const run = this.seatChain.then(fn, fn);
    this.seatChain = run.then(() => {}, () => {});
    return run;
  }

  async seatsList(uid) {
    const now = Date.now();
    const out = [];
    for (let m = 0; m < PACHI_MACHINES; m++) {
      out.push(seatPublic(
        await this.ctx.storage.get(`seat:${m}`), uid, now));
    }
    return out;
  }

  botOnline() {
    return this.ctx.getWebSockets("bot").some(
      (s) => s.readyState === WebSocket.READY_STATE_OPEN,
    );
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/internal/health") {
      return json({
        ok: true,
        botOnline: this.botOnline(),
        hasState: (await this.ctx.storage.get("state")) != null,
        stateAt: (await this.ctx.storage.get("stateAt")) || null,
      });
    }

    if (path === "/internal/consume-nonce" && request.method === "POST") {
      const { nonce, exp } = await request.json().catch(() => ({}));
      if (!nonce || typeof nonce !== "string" || nonce.length > 128) {
        return json({ ok: false }, 400);
      }
      // Prune expired nonces (logins are rare; this stays tiny).
      const now = Math.floor(Date.now() / 1000);
      const existing = await this.ctx.storage.list({ prefix: "nonce:" });
      for (const [k, v] of existing) {
        if (typeof v === "number" && v < now) await this.ctx.storage.delete(k);
      }
      const key = `nonce:${nonce}`;
      if (await this.ctx.storage.get(key)) return json({ ok: false, reused: true });
      await this.ctx.storage.put(key, exp || 0);
      return json({ ok: true });
    }

    if (path === "/internal/public") {
      if (this.lumi) {
        // No lottery in the lumi casino: nothing public but liveness.
        return json({
          botOnline: this.botOnline(),
          mode: "lumi",
          currency: "ルミ",
          stateAt: (await this.ctx.storage.get("stateAt")) || null,
        });
      }
      const state = await this.ctx.storage.get("state");
      const lot = (state && state.lottery) || {};
      const tickets = lot.tickets || {};
      return json({
        botOnline: this.botOnline(),
        pool: lot.pool ?? null,
        totalTickets: Object.values(tickets).reduce((a, b) => a + (b | 0), 0),
        lastDraw: lot.lastDraw || null,
        lastResult: lot.lastResult || null,
        stateAt: (await this.ctx.storage.get("stateAt")) || null,
      });
    }

    if (path === "/internal/me" && request.method === "POST") {
      const { uid } = await request.json().catch(() => ({}));
      const state = await this.ctx.storage.get("state");
      if (this.lumi) {
        // Roulette only: own ルミ balance, no lottery / machines /
        // pachinko / seats / stories leave the DO.
        const me = state && state.users ? state.users[String(uid)] : null;
        return json({
          botOnline: this.botOnline(),
          mode: "lumi",
          currency: "ルミ",
          balance: me ? me.balance : null,
          balanceText: me ? (me.balanceText ?? null) : null,
          name: me ? me.name : null,
          stateAt: (await this.ctx.storage.get("stateAt")) || null,
        });
      }
      const lot = (state && state.lottery) || {};
      const tickets = lot.tickets || {};
      const me = state && state.users ? state.users[String(uid)] : null;
      const stories = [];
      for (let m = 0; m < PACHI_MACHINES; m++) {
        stories.push(storyNormalize(
          await this.ctx.storage.get(`story:machine:${m}`)));
      }
      return json({
        botOnline: this.botOnline(),
        // Only the requesting user's own balance / tickets leave
        // here; machine state and seat names are public by design.
        stories,
        machines: (state && state.machines) || null,
        // Only the requesting user's own pachinko state.
        pachinko: (state && state.pachinko
          && state.pachinko[String(uid)]) || null,
        // Progressive jackpot pool: public, same for everyone.
        pachinkoPool: (state && state.pachinkoPool) ?? null,
        seats: await this.seatsList(uid),
        balance: me ? me.balance : null,
        balanceText: me ? (me.balanceText ?? null) : null,
        name: me ? me.name : null,
        myTickets: tickets[String(uid)] | 0,
        pool: lot.pool ?? null,
        totalTickets: Object.values(tickets).reduce((a, b) => a + (b | 0), 0),
        lastDraw: lot.lastDraw || null,
        lastResult: lot.lastResult || null,
        stateAt: (await this.ctx.storage.get("stateAt")) || null,
      });
    }

    if (path === "/internal/seat" && request.method === "POST") {
      if (this.lumi) {
        return json({ error: "game_not_available",
          message: LUMI_ONLY_ROULETTE }, 403);
      }
      const body = await request.json().catch(() => null);
      if (!body || !/^\d+$/.test(String(body.uid || ""))
          || !Number.isInteger(body.machine)
          || body.machine < 0 || body.machine >= PACHI_MACHINES
          || !["sit", "leave", "heartbeat"].includes(body.op)) {
        return json({ error: "bad_request" }, 400);
      }
      const uid = String(body.uid);
      const m = body.machine;
      return this.seatOp(async () => {
        const now = Date.now();
        const cur = await this.ctx.storage.get(`seat:${m}`);
        const held = cur && cur.expiresAt > now ? cur : null;
        if (body.op === "sit") {
          if (held && String(held.uid) !== uid) {
            return json({ ok: false, error: "seat_taken",
              message: `${held.name || "誰か"}が着席中だよ。`,
              seats: await this.seatsList(uid) }, 409);
          }
          // One seat per player: release any other machine.
          for (let i = 0; i < PACHI_MACHINES; i++) {
            if (i === m) continue;
            const other = await this.ctx.storage.get(`seat:${i}`);
            if (other && String(other.uid) === uid) {
              await this.ctx.storage.delete(`seat:${i}`);
            }
          }
          await this.ctx.storage.put(`seat:${m}`, {
            uid, name: String(body.name || "?").slice(0, 64),
            expiresAt: now + SEAT_TTL_MS,
          });
        } else if (body.op === "leave") {
          if (held && String(held.uid) === uid) {
            await this.ctx.storage.delete(`seat:${m}`);
          }
        } else { // heartbeat
          if (!held || String(held.uid) !== uid) {
            return json({ ok: false, error: "not_seated",
              seats: await this.seatsList(uid) }, 409);
          }
          await this.ctx.storage.put(`seat:${m}`, {
            ...held, expiresAt: now + SEAT_TTL_MS,
          });
        }
        return json({ ok: true, seats: await this.seatsList(uid) });
      });
    }

    if (path === "/internal/story" && request.method === "POST") {
      if (this.lumi) {
        return json({ error: "game_not_available",
          message: LUMI_ONLY_ROULETTE }, 403);
      }
      const body = await request.json().catch(() => null);
      if (!body || !/^\d+$/.test(String(body.uid || ""))
          || !Number.isInteger(body.machine)
          || body.machine < 0 || body.machine >= PACHI_MACHINES) {
        return json({ error: "bad_request" }, 400);
      }
      // Only the seated player advances/resets that machine's story.
      const seat = await this.ctx.storage.get(`seat:${body.machine}`);
      if (!seat || String(seat.uid) !== String(body.uid)
          || seat.expiresAt <= Date.now()) {
        return json({ error: "not_seated" }, 409);
      }
      const key = `story:machine:${body.machine}`;
      if (body.op === "reset") {
        const fresh = storyNormalize(null);
        await this.ctx.storage.put(key, fresh);
        return json({ ok: true, story: fresh, cleared: [] });
      }
      if (body.op !== "advance" || !STORY_ADVANCE[body.kind]) {
        return json({ error: "bad_op" }, 400);
      }
      const stored = (await this.ctx.storage.get(key)) || {};
      // Idempotent per spin: a retried advance for the same spin id
      // returns the current progress without advancing twice.
      if (body.spinId && stored.lastSpinId === String(body.spinId)) {
        return json({ ok: true, story: storyNormalize(stored), cleared: [] });
      }
      const { progress, cleared } = storyAdvance(stored, body.kind);
      await this.ctx.storage.put(key, {
        ...progress,
        lastSpinId: body.spinId ? String(body.spinId).slice(0, 64) : null,
      });
      return json({ ok: true, story: progress, cleared });
    }

    if (path === "/internal/action" && request.method === "POST") {
      // Roulette bets never come through /internal/action (they are
      // rl_bet on the table WebSocket, debited via botAction), so in
      // lumi mode every action here is a non-roulette game: refuse.
      if (this.lumi) {
        return json({ error: "game_not_available",
          message: LUMI_ONLY_ROULETTE }, 403);
      }
      const body = await request.json().catch(() => null);
      if (!body || !body.id) return json({ error: "bad_request" }, 400);
      // Idempotency: a completed action returns its stored result,
      // even if the bot has since disconnected.
      const cached = await this.ctx.storage.get(`result:${body.id}`);
      if (cached) {
        // Never hand one user's cached result to another user.
        if (cached.uid !== String(body.uid)) {
          return json({ error: "id_conflict" }, 409);
        }
        return json({ ok: true, result: cached.result, cached: true });
      }
      if (this.pending.has(body.id)) {
        return json({ error: "in_progress" }, 409);
      }
      if (body.action === "pachislot") {
        // Only the seated player may spin that machine.
        const m = body.args && body.args.machine;
        const seatCheck = await this.seatOp(async () => {
          const seat = Number.isInteger(m)
            ? await this.ctx.storage.get(`seat:${m}`) : null;
          if (!seat || String(seat.uid) !== String(body.uid)
              || seat.expiresAt <= Date.now()) return false;
          await this.ctx.storage.put(`seat:${m}`, {
            ...seat, expiresAt: Date.now() + SEAT_TTL_MS,
          });
          return true;
        });
        if (!seatCheck) {
          return json({ ok: true, result: {
            ok: false, error: "not_seated",
            message: "その台に着席していないよ。台を選んで座ってね。",
          } });
        }
      }
      const bots = this.ctx.getWebSockets("bot").filter(
        (s) => s.readyState === WebSocket.READY_STATE_OPEN,
      );
      if (bots.length === 0) {
        return json(
          { error: "bot_offline", message: "Botがオフラインだよ。少し待ってからもう一度試してね。" },
          503,
        );
      }
      const forwarded = JSON.stringify({
        type: "action",
        id: body.id,
        action: body.action,
        uid: String(body.uid),
        name: body.name,
        args: body.args || {},
      });
      const resultPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(body.id);
          resolve(null);
        }, ACTION_TIMEOUT_MS);
        this.pending.set(body.id, { resolve, timer, uid: String(body.uid) });
      });
      let sent = false;
      for (const bot of bots) {
        try {
          bot.send(forwarded);
          sent = true;
        } catch {
          /* socket gone; another may work */
        }
      }
      if (!sent) {
        const p = this.pending.get(body.id);
        if (p) clearTimeout(p.timer);
        this.pending.delete(body.id);
        return json({ error: "bot_offline" }, 503);
      }
      const result = await resultPromise;
      if (result === null) {
        // The bot may still execute it; the client retries with the
        // same id and gets the stored result (bot-side idempotency).
        return json(
          { error: "timeout", message: "Botの応答が遅いよ。もう一度押すと結果を確認できるよ。" },
          504,
        );
      }
      return json({ ok: true, result });
    }

    if (path === "/internal/table-ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const uid = request.headers.get("x-casino-uid") || "";
      const name = decodeURIComponent(request.headers.get("x-casino-name") || "?");
      if (!/^\d+$/.test(uid)) return new Response("unauthorized", { status: 401 });
      await this.loadTables();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["user"]);
      server.serializeAttachment({ uid, name: name.slice(0, 64) });
      if (this.lumi) {
        server.send(JSON.stringify(this.rlPublicState()));
      } else {
        server.send(JSON.stringify(this.bjPublicState()));
        server.send(JSON.stringify(this.rlPublicState()));
        server.send(JSON.stringify(this.otPublicState()));
        this.bjBroadcast();
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["bot"]);
    // Bot (re)connected: deliver any payouts held while it was away.
    this.ctx.waitUntil((async () => {
      await this.loadTables();
      await this.flushAllPayouts();
      this.broadcastAll();
    })());
    server.send(JSON.stringify({ type: "hello", role: "bot" }));
    server.send(JSON.stringify({ type: "request_state" }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 4 * 1024 * 1024) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const att = ws.deserializeAttachment();
    if (att && att.uid) {
      if (this.lumi && typeof msg.type === "string"
          && !msg.type.startsWith("rl_")) {
        const prefix = msg.type.startsWith("ot_") ? "ot" : "bj";
        try {
          ws.send(JSON.stringify({
            type: `${prefix}_error`, message: LUMI_ONLY_ROULETTE,
          }));
        } catch { /* gone */ }
      } else if (typeof msg.type === "string" && msg.type.startsWith("bj_")) {
        await this.bjUserMessage(ws, att, msg);
      } else if (typeof msg.type === "string" && msg.type.startsWith("rl_")) {
        await this.rlUserMessage(att, msg);
      } else if (typeof msg.type === "string" && msg.type.startsWith("ot_")) {
        await this.otUserMessage(att, msg);
      }
      return;
    }
    if (msg.type === "state" && msg.state && typeof msg.state === "object") {
      await this.ctx.storage.put("state", msg.state);
      await this.ctx.storage.put("stateAt", Date.now());
    } else if (msg.type === "result" && msg.id && msg.result) {
      const p = this.pending.get(msg.id);
      const uid = p ? p.uid : (msg.uid ? String(msg.uid) : null);
      await this.storeResult(msg.id, uid, msg.result);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg.result);
      }
      await this.onBotResult(msg.id, msg.result);
    }
  }

  async storeResult(id, uid, result) {
    await this.ctx.storage.put(`result:${id}`, { uid, result });
    const order = (await this.ctx.storage.get("resultOrder")) || [];
    if (!order.includes(id)) order.push(id);
    while (order.length > RESULT_CACHE_LIMIT) {
      const old = order.shift();
      await this.ctx.storage.delete(`result:${old}`);
    }
    await this.ctx.storage.put("resultOrder", order);
  }

  // ----- blackjack table -----

  async bjLoad() {
    if (!this.table) {
      this.table = (await this.ctx.storage.get("bjTable")) || bjEmptyTable();
    }
    return this.table;
  }

  async bjSave() {
    await this.ctx.storage.put("bjTable", this.table);
  }

  bjConnectedUids() {
    const uids = new Set();
    for (const ws of this.ctx.getWebSockets("user")) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const att = ws.deserializeAttachment();
      if (att && att.uid) uids.add(String(att.uid));
    }
    return uids;
  }

  bjPublicState() {
    const t = this.table;
    const connected = this.bjConnectedUids();
    const seated = new Set(t.seats.filter(Boolean).map((s) => s.uid));
    const dealerCards = t.dealer.map((c, i) =>
      i === 1 && !t.dealerRevealed ? { hidden: true } : c,
    );
    return {
      type: "bj_state",
      round: t.round,
      phase: t.phase,
      deadline: t.deadline,
      now: Date.now(),
      message: t.message,
      botOnline: this.botOnline(),
      spectators: [...connected].filter((u) => !seated.has(u)).length,
      dealer: {
        cards: dealerCards,
        total: t.dealerRevealed
          ? bjHandValue(t.dealer)
          : t.dealer.length
            ? bjHandValue([t.dealer[0]])
            : null,
        revealed: t.dealerRevealed,
      },
      turn: t.turn,
      seats: t.seats.map((s) =>
        s
          ? {
              uid: s.uid,
              name: s.name,
              bet: s.bet,
              cards: s.cards,
              total: s.cards.length ? bjHandValue(s.cards) : null,
              status: s.status,
              result: s.result,
              payout: s.payout,
              doubled: !!s.doubled,
              connected: connected.has(s.uid),
            }
          : null,
      ),
    };
  }

  bjBroadcast() {
    const raw = JSON.stringify(this.bjPublicState());
    for (const ws of this.ctx.getWebSockets("user")) {
      try { ws.send(raw); } catch { /* gone */ }
    }
  }

  bjSendTo(uid, obj) {
    const raw = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets("user")) {
      const att = ws.deserializeAttachment();
      if (att && String(att.uid) === String(uid)) {
        try { ws.send(raw); } catch { /* gone */ }
      }
    }
  }

  // Send an action to the bot and await its result (null on
  // offline/timeout). Same id => bot-side idempotency, safe to resend.
  async botAction(id, action, uid, name, args) {
    const cached = await this.ctx.storage.get(`result:${id}`);
    if (cached) return cached.result;
    if (this.pending.has(id)) return null; // already in flight
    const bots = this.ctx.getWebSockets("bot").filter(
      (s) => s.readyState === WebSocket.READY_STATE_OPEN,
    );
    if (bots.length === 0) return null;
    const forwarded = JSON.stringify({
      type: "action", id, action, uid: String(uid), name, args,
    });
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, ACTION_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer, uid: String(uid) });
    });
    let sent = false;
    for (const bot of bots) {
      try { bot.send(forwarded); sent = true; } catch { /* next */ }
    }
    if (!sent) {
      const p = this.pending.get(id);
      if (p) clearTimeout(p.timer);
      this.pending.delete(id);
      return null;
    }
    return promise;
  }

  async bjFlushPayouts() {
    const t = await this.bjLoad();
    for (const p of [...t.pendingPayouts]) {
      const result = await this.botAction(
        p.id, "bj_payout", p.uid, p.name, { amount: p.amount },
      );
      if (result && result.ok) {
        t.pendingPayouts = t.pendingPayouts.filter((x) => x.id !== p.id);
        await this.bjSave();
      }
    }
  }

  async bjQueuePayout(uid, name, amount, kind) {
    if (amount <= 0) return;
    const t = this.table;
    const id = `bj-${kind}-${t.round}-${uid}-${crypto.randomUUID().slice(0, 8)}`;
    t.pendingPayouts.push({ id, uid: String(uid), name, amount });
    await this.bjSave();
    // Fire and forget; bjFlushPayouts also runs on bot reconnect.
    this.ctx.waitUntil(this.bjFlushPayouts());
  }

  bjSeatIndex(uid) {
    return this.table.seats.findIndex((s) => s && s.uid === String(uid));
  }

  async bjSetAlarm() {
    await this.scheduleAlarm();
  }

  // One DO alarm serves every table: always arm it for the nearest
  // deadline among blackjack / roulette.
  async scheduleAlarm() {
    await this.loadTables();
    const tables = this.lumi
      ? [this.rlTable]
      : [this.table, this.rlTable, ...(this.otRooms || [])];
    const deadlines = tables
      .map((t) => t && t.deadline)
      .filter((d) => typeof d === "number" && d > 0);
    if (deadlines.length) {
      await this.ctx.storage.setAlarm(Math.min(...deadlines));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async loadTables() {
    await this.bjLoad();
    if (!this.rlTable) {
      this.rlTable = (await this.ctx.storage.get("rlTable")) || rlEmptyTable();
    }
    if (!this.otRooms) {
      this.otRooms = (await this.ctx.storage.get("otRooms")) || [];
    }
    if (!this.pendingPayouts) {
      this.pendingPayouts =
        (await this.ctx.storage.get("pendingPayouts")) || [];
    }
    if (!this.crMigrated) {
      this.crMigrated = true;
      await this.removeLegacyCrash();
    }
  }

  // Crash was removed at the user's request. If a round was still
  // in flight when this code deployed, refund every unsettled bet
  // in full through the shared payout queue (same idempotent ids),
  // then drop the legacy table. Bets already cashed out keep their
  // queued payout; bets in a crashed round already lost.
  async removeLegacyCrash() {
    const legacy = await this.ctx.storage.get("crTable");
    if (!legacy) return;
    if (legacy.phase === "betting" || legacy.phase === "running") {
      for (const b of legacy.bets || []) {
        if (b && b.status === "in" && b.amount > 0) {
          const id = `cr-remove-refund-${legacy.round}-${b.uid}`;
          if (!this.pendingPayouts.some((x) => x.id === id)) {
            this.pendingPayouts.push({
              id, uid: String(b.uid), name: b.name,
              amount: b.amount, game: "クラッシュ",
            });
          }
        }
      }
      await this.savePendingPayouts();
    }
    await this.ctx.storage.delete("crTable");
    this.ctx.waitUntil(this.flushPayouts());
  }

  broadcastAll() {
    if (this.lumi) {
      this.rlBroadcast();
      return;
    }
    this.bjBroadcast();
    this.rlBroadcast();
    this.otBroadcast();
  }

  sendTo(uid, obj) {
    this.bjSendTo(uid, obj);
  }

  // Shared payout queue for roulette (blackjack keeps its
  // own queue inside its table). Same safety model: persisted in
  // the DO, resent with the same action id until the bot confirms,
  // and the bot executes each id exactly once.
  async savePendingPayouts() {
    await this.ctx.storage.put("pendingPayouts", this.pendingPayouts);
  }

  async queuePayout(id, uid, name, amount, game) {
    if (amount <= 0) return;
    await this.loadTables();
    if (!this.pendingPayouts.some((p) => p.id === id)) {
      this.pendingPayouts.push(
        { id, uid: String(uid), name, amount, game });
      await this.savePendingPayouts();
    }
    this.ctx.waitUntil(this.flushPayouts());
  }

  async flushPayouts() {
    await this.loadTables();
    for (const p of [...this.pendingPayouts]) {
      const result = await this.botAction(
        p.id, "credit", p.uid, p.name,
        { amount: p.amount, game: p.game || "カジノ" },
      );
      if (result && result.ok) {
        this.pendingPayouts =
          this.pendingPayouts.filter((x) => x.id !== p.id);
        await this.savePendingPayouts();
      }
    }
  }

  async flushAllPayouts() {
    if (!this.lumi) await this.bjFlushPayouts();
    await this.flushPayouts();
  }

  // Debit helper for roulette bets. Returns the bot result
  // (null on offline/timeout; a late success is refunded via
  // onBotResult + lateDebits).
  async gameDebit(id, uid, name, amount, game) {
    const result = await this.botAction(
      id, "debit", uid, name, { amount, game });
    if (!result) this.lateDebits.set(id, { uid, name, amount, game });
    return result;
  }

  async bjUserMessage(ws, att, msg) {
    const t = await this.bjLoad();
    const uid = String(att.uid);
    const name = String(att.name || "?").slice(0, 64);
    if (this.bjBusy.has(uid)) return;
    this.bjBusy.add(uid);
    try {
      if (msg.type === "bj_bet") await this.bjBet(uid, name, msg.amount);
      else if (msg.type === "bj_cancel") await this.bjCancel(uid, name);
      else if (msg.type === "bj_hit") await this.bjHit(uid);
      else if (msg.type === "bj_stand") await this.bjStand(uid);
      else if (msg.type === "bj_double") await this.bjDouble(uid, name);
    } catch (e) {
      this.bjSendTo(uid, { type: "bj_error", message: "エラーが起きたよ。もう一度試してね。" });
    } finally {
      this.bjBusy.delete(uid);
    }
  }

  async bjBet(uid, name, amount) {
    const t = this.table;
    if (t.phase !== "betting") {
      return this.bjSendTo(uid, { type: "bj_error", message: "今は参加受付中じゃないよ。次のラウンドを待ってね。" });
    }
    if (!Number.isInteger(amount) || amount < 1 || amount > BJ_MAX_BET) {
      return this.bjSendTo(uid, { type: "bj_error", message: `賭け金は1${this.unit}以上の整数だよ。` });
    }
    let idx = this.bjSeatIndex(uid);
    if (idx >= 0 && t.seats[idx].bet > 0) {
      return this.bjSendTo(uid, { type: "bj_error", message: "もう参加してるよ。" });
    }
    if (idx < 0) {
      idx = t.seats.findIndex((s) => !s);
      if (idx < 0) {
        return this.bjSendTo(uid, { type: "bj_error", message: "席が満員だよ（最大5人）。観戦してね。" });
      }
    }
    if (!this.botOnline()) {
      return this.bjSendTo(uid, { type: "bj_error", message: "Botがオフラインのため参加できないよ。" });
    }
    // Reserve the seat synchronously so concurrent bets cannot pick
    // the same empty seat while their debits are in flight.
    const prevSeat = t.seats[idx];
    t.seats[idx] = {
      uid, name, bet: 0, cards: [], status: "waiting",
      result: null, payout: null, doubled: false,
    };
    const id = `bj-bet-${t.round + 1}-${uid}-${crypto.randomUUID().slice(0, 8)}`;
    const result = await this.botAction(id, "bj_bet", uid, name, { amount });
    if (!result || !result.ok) {
      if (t.seats[idx] && t.seats[idx].uid === uid && t.seats[idx].bet === 0) {
        t.seats[idx] = prevSeat && prevSeat.uid === uid ? prevSeat : null;
        await this.bjSave();
        this.bjBroadcast();
      }
    }
    if (!result) {
      // Debit may still land late; if it does, refund it (see
      // bjOnBotResult) instead of seating the player mid-round.
      this.lateDebits.set(id, { uid, name, amount });
      return this.bjSendTo(uid, { type: "bj_error", message: "Botの応答が遅いよ。参加は確定してないから、少し待ってからもう一度試してね。" });
    }
    if (!result.ok) {
      return this.bjSendTo(uid, { type: "bj_error", message: result.message || "参加できなかったよ。" });
    }
    // The phase may have moved on while the debit was in flight.
    if (t.phase !== "betting" || (t.seats[idx] && t.seats[idx].uid !== uid)) {
      await this.bjQueuePayout(uid, name, amount, "refund");
      return this.bjSendTo(uid, { type: "bj_error", message: "締切に間に合わなかったので賭け金は返金したよ。" });
    }
    t.seats[idx] = {
      uid, name, bet: amount, cards: [], status: "bet",
      result: null, payout: null, doubled: false,
    };
    const bettors = t.seats.filter((s) => s && s.bet > 0).length;
    if (!t.deadline) {
      t.deadline = Date.now() + BJ_BETTING_MS;
      t.message = "参加受付中… まもなく配札するよ";
    }
    await this.bjSave();
    await this.bjSetAlarm();
    this.bjBroadcast();
    if (bettors >= BJ_SEATS) await this.bjDeal();
  }

  async bjCancel(uid, name) {
    const t = this.table;
    const idx = this.bjSeatIndex(uid);
    if (t.phase !== "betting" || idx < 0 || t.seats[idx].bet <= 0) return;
    const amount = t.seats[idx].bet;
    t.seats[idx].bet = 0;
    t.seats[idx].status = "waiting";
    if (!t.seats.some((s) => s && s.bet > 0)) {
      t.deadline = null;
      t.message = "賭け金を入れて参加してね";
    }
    await this.bjSave();
    await this.bjSetAlarm();
    this.bjBroadcast();
    await this.bjQueuePayout(uid, name, amount, "refund");
  }

  async bjDeal() {
    const t = this.table;
    if (t.phase !== "betting") return;
    const players = t.seats.filter((s) => s && s.bet > 0);
    if (players.length === 0) {
      t.deadline = null;
      await this.bjSave();
      await this.bjSetAlarm();
      this.bjBroadcast();
      return;
    }
    t.round += 1;
    t.phase = "playing";
    t.deck = bjNewDeck();
    t.dealer = [];
    t.dealerRevealed = false;
    for (const s of t.seats) {
      if (s && s.bet <= 0) { s.cards = []; s.status = "waiting"; }
      if (s && s.bet > 0) { s.cards = []; s.status = "playing"; s.result = null; s.payout = null; s.doubled = false; }
    }
    for (let i = 0; i < 2; i++) {
      for (const s of players) s.cards.push(t.deck.pop());
      t.dealer.push(t.deck.pop());
    }
    for (const s of players) {
      if (bjIsBlackjack(s.cards)) s.status = "bj";
    }
    t.message = "配札したよ";
    await this.bjAdvanceTurn(-1);
  }

  async bjAdvanceTurn(fromIdx) {
    const t = this.table;
    let next = null;
    for (let i = fromIdx + 1; i < BJ_SEATS; i++) {
      const s = t.seats[i];
      if (s && s.status === "playing") { next = i; break; }
    }
    if (next === null) {
      t.turn = null;
      t.phase = "dealer";
      t.dealerRevealed = true;
      t.deadline = Date.now() + BJ_DEALER_STEP_MS;
      t.message = "ディーラーの番";
    } else {
      t.turn = next;
      t.deadline = Date.now() + BJ_TURN_MS;
      t.message = `${t.seats[next].name} さんの番`;
    }
    await this.bjSave();
    await this.bjSetAlarm();
    this.bjBroadcast();
  }

  bjCurrentSeat(uid) {
    const t = this.table;
    if (t.phase !== "playing" || t.turn === null) return null;
    const s = t.seats[t.turn];
    return s && s.uid === String(uid) ? s : null;
  }

  async bjHit(uid) {
    const t = this.table;
    const s = this.bjCurrentSeat(uid);
    if (!s) return;
    s.cards.push(t.deck.pop());
    const total = bjHandValue(s.cards);
    if (total > 21) {
      s.status = "bust";
      await this.bjAdvanceTurn(t.turn);
    } else if (total === 21) {
      s.status = "stand";
      await this.bjAdvanceTurn(t.turn);
    } else {
      t.deadline = Date.now() + BJ_TURN_MS;
      await this.bjSave();
      await this.bjSetAlarm();
      this.bjBroadcast();
    }
  }

  async bjStand(uid) {
    const t = this.table;
    const s = this.bjCurrentSeat(uid);
    if (!s) return;
    s.status = "stand";
    await this.bjAdvanceTurn(t.turn);
  }

  async bjDouble(uid, name) {
    const t = this.table;
    const s = this.bjCurrentSeat(uid);
    if (!s) return;
    if (s.cards.length !== 2) {
      return this.bjSendTo(uid, { type: "bj_error", message: "ダブルダウンは最初の2枚のときだけだよ。" });
    }
    if (!this.botOnline()) {
      return this.bjSendTo(uid, { type: "bj_error", message: "Botがオフラインのためダブルできないよ。" });
    }
    const amount = s.bet;
    const id = `bj-double-${t.round}-${uid}-${crypto.randomUUID().slice(0, 8)}`;
    const result = await this.botAction(id, "bj_bet", uid, name, { amount });
    if (!result) {
      this.lateDebits.set(id, { uid, name, amount });
      return this.bjSendTo(uid, { type: "bj_error", message: "Botの応答が遅いよ。ダブルは確定してないよ。" });
    }
    if (!result.ok) {
      return this.bjSendTo(uid, { type: "bj_error", message: result.message || "ダブルできなかったよ。" });
    }
    // Turn may have timed out while the debit was in flight.
    if (this.bjCurrentSeat(uid) !== s) {
      await this.bjQueuePayout(uid, name, amount, "refund");
      return this.bjSendTo(uid, { type: "bj_error", message: "番が過ぎたので追加分は返金したよ。" });
    }
    s.bet += amount;
    s.doubled = true;
    s.cards.push(t.deck.pop());
    s.status = bjHandValue(s.cards) > 21 ? "bust" : "stand";
    await this.bjAdvanceTurn(t.turn);
  }

  async bjDealerStep() {
    const t = this.table;
    if (t.phase !== "dealer") return;
    const anyAlive = t.seats.some(
      (s) => s && s.bet > 0 && bjHandValue(s.cards) <= 21,
    );
    if (anyAlive && bjHandValue(t.dealer) < 17) {
      t.dealer.push(t.deck.pop());
      t.deadline = Date.now() + BJ_DEALER_STEP_MS;
      await this.bjSave();
      await this.bjSetAlarm();
      this.bjBroadcast();
      return;
    }
    await this.bjSettle();
  }

  async bjSettle() {
    const t = this.table;
    t.phase = "settled";
    t.turn = null;
    t.dealerRevealed = true;
    t.deadline = Date.now() + BJ_SETTLED_MS;
    t.message = "結果発表！";
    for (const s of t.seats) {
      if (!s || s.bet <= 0) continue;
      const { payout, result } = bjPayoutFor(s, t.dealer);
      s.payout = payout;
      s.result = result;
      s.status = "done";
      if (payout > 0) {
        const id = `bj-pay-${t.round}-${s.uid}`;
        if (!t.pendingPayouts.some((p) => p.id === id)) {
          t.pendingPayouts.push({ id, uid: s.uid, name: s.name, amount: payout });
        }
      }
    }
    await this.bjSave();
    await this.bjSetAlarm();
    this.bjBroadcast();
    this.ctx.waitUntil(this.bjFlushPayouts());
  }

  async bjReset() {
    const t = this.table;
    const connected = this.bjConnectedUids();
    t.phase = "betting";
    t.deadline = null;
    t.deck = [];
    t.dealer = [];
    t.dealerRevealed = false;
    t.turn = null;
    t.message = "賭け金を入れて参加してね";
    t.seats = t.seats.map((s) => {
      if (!s) return null;
      if (!connected.has(s.uid)) return null; // free the seat
      return {
        uid: s.uid, name: s.name, bet: 0, cards: [],
        status: "waiting", result: null, payout: null, doubled: false,
      };
    });
    await this.bjSave();
    await this.bjSetAlarm();
    this.bjBroadcast();
    this.ctx.waitUntil(this.bjFlushPayouts());
  }

  async onBotResult(id, result) {
    await this.loadTables();
    const t = this.table;
    // Late debit that we already told the user failed: refund it so
    // nobody loses coins without playing.
    // A crash bet debit that lands after the game was removed:
    // refund it in full instead of seating the player.
    if (id.startsWith("cr-bet-") && result && result.ok
        && result.amount > 0) {
      const uid = result.uid || (await this.ctx.storage.get(`result:${id}`))?.uid;
      if (uid) {
        const state = await this.ctx.storage.get("state");
        const known = state && state.users ? state.users[String(uid)] : null;
        await this.queuePayout(
          `refund-${id}`, uid, (known && known.name) || "?", result.amount,
          "クラッシュ");
      }
      return;
    }
    const late = this.lateDebits.get(id);
    if (late) {
      this.lateDebits.delete(id);
      if (result && result.ok) {
        await this.queuePayout(
          `refund-${id}`, late.uid, late.name, late.amount,
          late.game || "カジノ");
      }
      return;
    }
    if (t.pendingPayouts.some((p) => p.id === id) && result && result.ok) {
      t.pendingPayouts = t.pendingPayouts.filter((p) => p.id !== id);
      await this.bjSave();
    }
    if (this.pendingPayouts.some((p) => p.id === id)
        && result && result.ok) {
      this.pendingPayouts =
        this.pendingPayouts.filter((p) => p.id !== id);
      await this.savePendingPayouts();
    }
  }

  // ----- roulette table (shared, American wheel with 00) -----

  async rlSave() {
    await this.ctx.storage.put("rlTable", this.rlTable);
  }

  rlPublicState() {
    const t = this.rlTable;
    return {
      type: "rl_state",
      round: t.round,
      phase: t.phase,
      deadline: t.deadline,
      now: Date.now(),
      message: t.message,
      botOnline: this.botOnline(),
      // The result is whatever pocket the simulated ball settles in;
      // it is not revealed until settlement.
      result: t.phase === "spinning" ? null : t.result,
      traj: t.traj || null,
      settleMs: t.settleMs ?? null,
      spinMs: RL_SPIN_MS,
      history: t.history,
      bets: t.bets.map((b) => ({
        uid: b.uid, name: b.name, kind: b.kind, value: b.value,
        amount: b.amount, payout: b.payout, result: b.result,
      })),
    };
  }

  rlBroadcast() {
    const raw = JSON.stringify(this.rlPublicState());
    for (const ws of this.ctx.getWebSockets("user")) {
      try { ws.send(raw); } catch { /* gone */ }
    }
  }

  async rlUserMessage(att, msg) {
    await this.loadTables();
    const uid = String(att.uid);
    const name = String(att.name || "?").slice(0, 64);
    if (this.bjBusy.has(uid)) return;
    this.bjBusy.add(uid);
    try {
      if (msg.type === "rl_bet") await this.rlBet(uid, name, msg);
      else if (msg.type === "rl_cancel") await this.rlCancel(uid, name);
    } catch (e) {
      this.sendTo(uid, { type: "rl_error", message: "エラーが起きたよ。もう一度試してね。" });
    } finally {
      this.bjBusy.delete(uid);
    }
  }

  async rlBet(uid, name, msg) {
    const t = this.rlTable;
    const err = (message) => this.sendTo(uid, { type: "rl_error", message });
    if (t.phase !== "betting") return err("今は賭け受付中じゃないよ。次の回転を待ってね。");
    const { kind, value, amount } = msg;
    if (!rlValidBet(kind, value)) return err("賭け方が正しくないよ。");
    if (!Number.isInteger(amount) || amount < 1 || amount > BJ_MAX_BET) {
      return err(`賭け金は1${this.unit}以上の整数だよ。`);
    }
    if (!this.botOnline()) return err("Botがオフラインのため賭けられないよ。");
    const id = `rl-bet-${t.round + 1}-${uid}-${crypto.randomUUID().slice(0, 8)}`;
    const result = await this.gameDebit(id, uid, name, amount, "ルーレット");
    if (!result) return err("Botの応答が遅いよ。賭けは確定してないから、少し待ってからもう一度試してね。");
    if (!result.ok) return err(result.message || "賭けられなかったよ。");
    if (t.phase !== "betting") {
      await this.queuePayout(`rl-refund-${id}`, uid, name, amount, "ルーレット");
      return err("締切に間に合わなかったので賭け金は返金したよ。");
    }
    t.bets.push({
      uid, name, kind, value: value ?? null, amount,
      payout: null, result: null,
    });
    if (!t.deadline) {
      t.deadline = Date.now() + RL_BETTING_MS;
      t.message = "賭け受付中… まもなく回転するよ";
    }
    await this.rlSave();
    await this.scheduleAlarm();
    this.rlBroadcast();
  }

  async rlCancel(uid, name) {
    const t = this.rlTable;
    if (t.phase !== "betting") return;
    const mine = t.bets.filter((b) => b.uid === uid);
    if (!mine.length) return;
    t.bets = t.bets.filter((b) => b.uid !== uid);
    if (!t.bets.length) {
      t.deadline = null;
      t.message = "賭けて参加してね";
    }
    await this.rlSave();
    await this.scheduleAlarm();
    this.rlBroadcast();
    for (const [i, b] of mine.entries()) {
      await this.queuePayout(
        `rl-cancel-${t.round + 1}-${uid}-${i}-${crypto.randomUUID().slice(0, 8)}`,
        uid, name, b.amount, "ルーレット");
    }
  }

  async rlSpin() {
    const t = this.rlTable;
    if (t.phase !== "betting") return;
    if (!t.bets.length) {
      t.deadline = null;
      await this.rlSave();
      await this.scheduleAlarm();
      this.rlBroadcast();
      return;
    }
    t.round += 1;
    t.phase = "spinning";
    // Physics decides: random initial conditions, simulated ball.
    // The pocket it settles in is the result (see rlSimulateSpin).
    const sim = rlSimulateSpin();
    t.result = sim.pocket;
    t.traj = sim.frames;
    t.settleMs = Math.round(sim.settleTime * 1000);
    t.deadline = Date.now() + RL_SPIN_MS;
    t.message = "回転中…";
    await this.rlSave();
    await this.scheduleAlarm();
    this.rlBroadcast();
  }

  async rlSettle() {
    const t = this.rlTable;
    if (t.phase !== "spinning") return;
    t.phase = "settled";
    t.deadline = Date.now() + RL_SETTLED_MS;
    t.message = `結果は ${rlPocketLabel(t.result)}！`;
    t.history = [t.result, ...t.history].slice(0, 12);
    for (const [i, b] of t.bets.entries()) {
      const payout = rlPayoutFor(b, t.result);
      b.payout = payout;
      b.result = payout > 0 ? "勝ち" : "負け";
      if (payout > 0) {
        await this.queuePayout(
          `rl-pay-${t.round}-${i}-${b.uid}`, b.uid, b.name, payout,
          "ルーレット");
      }
    }
    await this.rlSave();
    await this.scheduleAlarm();
    this.rlBroadcast();
  }

  async rlReset() {
    const t = this.rlTable;
    t.phase = "betting";
    t.deadline = null;
    t.result = null;
    t.traj = null;
    t.settleMs = null;
    t.bets = [];
    t.message = "賭けて参加してね";
    await this.rlSave();
    await this.scheduleAlarm();
    this.rlBroadcast();
  }

  // ----- othello rooms (PvP + CPU, matched bets) -----
  // The host sets the bet and is debited on creation; a guest is
  // debited the same amount on joining, so a match can only start
  // when both sides can cover the bet (the bot checks balances).
  // Winner receives floor(bet * 2 * 0.95) (5% fee, 95% return);
  // a draw refunds both bets. CPU games use the same bet/payout:
  // the house covers the other side. Turn limit 60s per move;
  // timeout or resign loses. Waiting rooms expire after 10
  // minutes with a full refund to the host.

  async otSave() {
    await this.ctx.storage.put("otRooms", this.otRooms);
  }

  otPublicState() {
    return {
      type: "ot_state",
      now: Date.now(),
      botOnline: this.botOnline(),
      feeRate: OT_FEE_RATE,
      turnMs: OT_TURN_MS,
      rooms: (this.otRooms || []).map((r) => ({
        id: r.id, bet: r.bet, phase: r.phase, cpu: r.cpu,
        host: r.host, guest: r.guest, board: r.board, turn: r.turn,
        deadline: r.deadline, lastMove: r.lastMove,
        winner: r.winner, message: r.message,
        counts: otCounts(r.board),
        legal: r.phase === "playing" ? [...otLegalMoves(r.board, r.turn).keys()] : [],
      })),
    };
  }

  otBroadcast() {
    const raw = JSON.stringify(this.otPublicState());
    for (const ws of this.ctx.getWebSockets("user")) {
      try { ws.send(raw); } catch { /* gone */ }
    }
  }

  otMyRoom(uid) {
    return (this.otRooms || []).find((r) =>
      r.phase !== "finished" &&
      (r.host.uid === uid || (r.guest && r.guest.uid === uid)));
  }

  async otUserMessage(att, msg) {
    await this.loadTables();
    const uid = String(att.uid);
    const name = String(att.name || "?").slice(0, 64);
    if (this.bjBusy.has(uid)) return;
    this.bjBusy.add(uid);
    try {
      if (msg.type === "ot_create") await this.otCreate(uid, name, msg);
      else if (msg.type === "ot_join") await this.otJoin(uid, name, msg);
      else if (msg.type === "ot_move") await this.otMove(uid, msg);
      else if (msg.type === "ot_resign") await this.otResign(uid, msg);
      else if (msg.type === "ot_cancel") await this.otCancel(uid, msg);
    } catch (e) {
      this.sendTo(uid, { type: "ot_error", message: "エラーが起きたよ。もう一度試してね。" });
    } finally {
      this.bjBusy.delete(uid);
    }
  }

  otErr(uid, message) {
    this.sendTo(uid, { type: "ot_error", message });
  }

  async otCreate(uid, name, msg) {
    const bet = msg.bet;
    const cpu = ["weak", "normal", "strong"].includes(msg.cpu) ? msg.cpu : null;
    if (!Number.isInteger(bet) || bet < 1 || bet > BJ_MAX_BET) {
      return this.otErr(uid, `掛け金は1${this.unit}以上の整数だよ。`);
    }
    if (this.otMyRoom(uid)) {
      return this.otErr(uid, "もう対戦中（または募集中）の部屋があるよ。先にそっちを終わらせてね。");
    }
    if ((this.otRooms || []).filter((r) => r.phase !== "finished").length >= OT_MAX_ROOMS) {
      return this.otErr(uid, "部屋がいっぱいだよ。少し待ってね。");
    }
    if (!this.botOnline()) return this.otErr(uid, "Botがオフラインのため対戦できないよ。");
    const roomId = `ot-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    const debitId = `ot-debit-${roomId}-${uid}`;
    const result = await this.gameDebit(debitId, uid, name, bet, "オセロ");
    if (!result) return this.otErr(uid, "Botの応答が遅いよ。対戦は確定してないから、少し待ってからもう一度試してね。");
    if (!result.ok) return this.otErr(uid, result.message || "掛け金が足りないよ。");
    if (this.otMyRoom(uid)) { // raced with another create/join
      await this.queuePayout(`ot-refund-${debitId}`, uid, name, bet, "オセロ");
      return this.otErr(uid, "もう対戦中の部屋があるので、掛け金は返金したよ。");
    }
    const room = {
      id: roomId, bet, cpu,
      host: { uid, name },
      guest: cpu ? { uid: "cpu", name: OT_CPU_NAMES[cpu] } : null,
      board: otInitialBoard(), turn: 1,
      phase: cpu ? "playing" : "waiting",
      deadline: Date.now() + (cpu ? OT_TURN_MS : OT_WAIT_MS),
      lastMove: null, winner: null,
      message: cpu ? "あなたの番（黒）" : "相手を待っているよ…",
      createdAt: Date.now(),
    };
    this.otRooms.push(room);
    await this.otSave();
    await this.scheduleAlarm();
    this.otBroadcast();
  }

  async otJoin(uid, name, msg) {
    const room = (this.otRooms || []).find((r) => r.id === msg.roomId);
    if (!room || room.phase !== "waiting" || room.cpu) {
      return this.otErr(uid, "その部屋はもう参加できないよ。");
    }
    if (room.host.uid === uid) return this.otErr(uid, "自分の部屋には参加できないよ。");
    if (this.otMyRoom(uid)) {
      return this.otErr(uid, "もう対戦中（または募集中）の部屋があるよ。");
    }
    if (!this.botOnline()) return this.otErr(uid, "Botがオフラインのため参加できないよ。");
    // The bet is forced to match the host's: debit exactly room.bet.
    // If the guest cannot cover it, the bot rejects and no match starts.
    const debitId = `ot-debit-${room.id}-${uid}`;
    const result = await this.gameDebit(debitId, uid, name, room.bet, "オセロ");
    if (!result) return this.otErr(uid, "Botの応答が遅いよ。参加は確定してないから、少し待ってからもう一度試してね。");
    if (!result.ok) {
      return this.otErr(uid, `掛け金 ${room.bet.toLocaleString("ja-JP")} ${this.unit}に足りないので参加できないよ。`);
    }
    if (room.phase !== "waiting" || room.guest) {
      await this.queuePayout(`ot-refund-${debitId}`, uid, name, room.bet, "オセロ");
      return this.otErr(uid, "部屋が埋まってしまったので、掛け金は返金したよ。");
    }
    room.guest = { uid, name };
    room.phase = "playing";
    room.turn = 1;
    room.deadline = Date.now() + OT_TURN_MS;
    room.message = `${room.host.name} さんの番（黒）`;
    await this.otSave();
    await this.scheduleAlarm();
    this.otBroadcast();
  }

  otRoomFor(uid, roomId) {
    const room = (this.otRooms || []).find((r) => r.id === roomId);
    if (!room || room.phase !== "playing") return null;
    if (room.host.uid !== uid && (!room.guest || room.guest.uid !== uid)) return null;
    return room;
  }

  async otMove(uid, msg) {
    const room = this.otRoomFor(uid, msg.roomId);
    if (!room) return;
    const color = room.host.uid === uid ? 1 : 2;
    if (room.turn !== color) return this.otErr(uid, "今は相手の番だよ。");
    const pos = msg.pos;
    if (!Number.isInteger(pos) || pos < 0 || pos > 63) return;
    const legal = otLegalMoves(room.board, color);
    if (!legal.has(pos)) return this.otErr(uid, "そこには置けないよ。");
    room.board = otApply(room.board, color, pos, legal.get(pos));
    room.lastMove = pos;
    await this.otAdvance(room, color);
  }

  // After `color` moved (or passed): switch turns, handle passes,
  // game end, and the CPU reply.
  async otAdvance(room, color) {
    let next = 3 - color;
    if (otLegalMoves(room.board, next).size === 0) {
      if (otLegalMoves(room.board, color).size === 0) {
        return this.otFinish(room, null);
      }
      room.message = `${next === 1 ? room.host.name : room.guest.name} は置ける場所がないのでパス`;
      next = color;
    } else {
      room.message = `${next === 1 ? room.host.name : room.guest.name} の番（${next === 1 ? "黒" : "白"}）`;
    }
    room.turn = next;
    room.deadline = Date.now() + OT_TURN_MS;
    if (room.cpu && next === 2) {
      const pos = otCpuMove(room.board, 2, room.cpu);
      if (pos !== null) {
        const legal = otLegalMoves(room.board, 2);
        room.board = otApply(room.board, 2, pos, legal.get(pos));
        room.lastMove = pos;
      }
      await this.otSave();
      this.otBroadcast();
      return this.otAdvance(room, 2);
    }
    await this.otSave();
    await this.scheduleAlarm();
    this.otBroadcast();
  }

  async otFinish(room, forcedWinner) {
    const counts = otCounts(room.board);
    let winner = forcedWinner;
    if (!winner) {
      winner = counts.black > counts.white ? "host"
        : counts.white > counts.black ? "guest" : "draw";
    }
    room.winner = winner;
    room.phase = "finished";
    room.deadline = Date.now() + OT_FINISHED_MS;
    const pot = Math.floor(room.bet * 2 * (1 - OT_FEE_RATE));
    if (winner === "draw") {
      room.message = `引き分け（黒${counts.black}・白${counts.white}）。掛け金は返金されるよ。`;
      await this.queuePayout(`ot-pay-${room.id}-${room.host.uid}`,
        room.host.uid, room.host.name, room.bet, "オセロ");
      if (!room.cpu) {
        await this.queuePayout(`ot-pay-${room.id}-${room.guest.uid}`,
          room.guest.uid, room.guest.name, room.bet, "オセロ");
      }
    } else {
      const w = winner === "host" ? room.host : room.guest;
      room.message = `${w.name} の勝ち（黒${counts.black}・白${counts.white}）！ ${pot.toLocaleString("ja-JP")}${this.unit}獲得`;
      if (w.uid !== "cpu") {
        await this.queuePayout(`ot-pay-${room.id}-${w.uid}`,
          w.uid, w.name, pot, "オセロ");
      }
    }
    await this.otSave();
    await this.scheduleAlarm();
    this.otBroadcast();
  }

  async otResign(uid, msg) {
    const room = this.otRoomFor(uid, msg.roomId);
    if (!room) return;
    const winner = room.host.uid === uid ? "guest" : "host";
    room.message = `${room.host.uid === uid ? room.host.name : room.guest.name} が投了したよ。`;
    await this.otFinish(room, winner);
  }

  async otCancel(uid, msg) {
    const room = (this.otRooms || []).find((r) => r.id === msg.roomId);
    if (!room || room.host.uid !== uid) return;
    if (room.phase === "playing") return this.otResign(uid, msg);
    if (room.phase !== "waiting") return;
    this.otRooms = this.otRooms.filter((r) => r.id !== room.id);
    await this.otSave();
    await this.scheduleAlarm();
    this.otBroadcast();
    await this.queuePayout(`ot-refund-cancel-${room.id}`,
      uid, room.host.name, room.bet, "オセロ");
  }

  async otAlarm(now) {
    if (!this.otRooms || !this.otRooms.length) return;
    let changed = false;
    for (const room of [...this.otRooms]) {
      if (!room.deadline || now < room.deadline - 50) continue;
      if (room.phase === "waiting") {
        this.otRooms = this.otRooms.filter((r) => r.id !== room.id);
        changed = true;
        await this.queuePayout(`ot-refund-expire-${room.id}`,
          room.host.uid, room.host.name, room.bet, "オセロ");
      } else if (room.phase === "playing") {
        // Turn timeout loses.
        const winner = room.turn === 1 ? "guest" : "host";
        room.message = "時間切れ！";
        await this.otFinish(room, winner);
        changed = true;
      } else if (room.phase === "finished") {
        this.otRooms = this.otRooms.filter((r) => r.id !== room.id);
        changed = true;
      }
    }
    if (changed) {
      await this.otSave();
      this.otBroadcast();
    }
  }


  async alarm() {
    await this.loadTables();
    const now = Date.now();
    const due = (t) => t.deadline && now >= t.deadline - 50;
    const t = this.table;
    if (!this.lumi && due(t)) {
      if (t.phase === "betting") await this.bjDeal();
      else if (t.phase === "playing") {
        const s = t.turn !== null ? t.seats[t.turn] : null;
        if (s && s.status === "playing") s.status = "stand"; // auto-stand
        await this.bjAdvanceTurn(t.turn === null ? -1 : t.turn);
      } else if (t.phase === "dealer") await this.bjDealerStep();
      else if (t.phase === "settled") await this.bjReset();
    }
    if (!this.lumi) await this.otAlarm(now);
    const rl = this.rlTable;
    if (due(rl)) {
      if (rl.phase === "betting") await this.rlSpin();
      else if (rl.phase === "spinning") await this.rlSettle();
      else if (rl.phase === "settled") await this.rlReset();
    }
    await this.scheduleAlarm();
    this.ctx.waitUntil(this.flushAllPayouts());
  }

  async webSocketClose(ws) {
    /* pending actions time out on their own; retries are idempotent */
    const att = ws.deserializeAttachment();
    if (att && att.uid && this.lumi) {
      // Roulette bets stay on the table until settlement; nothing
      // to free on disconnect.
    } else if (att && att.uid) {
      const t = await this.bjLoad();
      const idx = this.bjSeatIndex(att.uid);
      // Free a seat held by someone who left before betting; a seat
      // with money on it stays until settlement (auto-stand).
      if (idx >= 0 && t.phase === "betting" && t.seats[idx].bet <= 0
          && !this.bjConnectedUids().has(String(att.uid))) {
        t.seats[idx] = null;
        await this.bjSave();
      }
      this.bjBroadcast();
    } else {
      await this.loadTables();
      this.broadcastAll(); // botOnline flipped
    }
  }

  async webSocketError() {
    /* same as close */
  }
}


// ---------- Blackjack (multiplayer, CPU dealer, max 5 seats) ----------
//
// One shared table lives in the DO. Money flow: a bet is debited by
// the bot (bj_bet action) before the seat is confirmed; payouts are
// credited by the bot (bj_payout) at settlement. Payouts that cannot
// be delivered (bot offline / timeout) stay in table.pendingPayouts
// (persisted) and are resent with the same action id when the bot
// reconnects; the bot executes each id exactly once, so resends can
// never double-pay. Bets are unlimited within the balance (the bot
// checks the balance).

const BJ_SEATS = 5;
const BJ_BETTING_MS = 15000;
const BJ_TURN_MS = 20000;
const BJ_DEALER_STEP_MS = 800;
const BJ_SETTLED_MS = 10000;
const BJ_MAX_BET = 1000000000000000; // 1000兆。全ゲーム共通の桁あふれガード

export function bjHandValue(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.r === 1) { aces++; total += 11; }
    else total += Math.min(c.r, 10);
  }
  while (total > 21 && aces > 0) { total -= 10; aces--; }
  return total;
}

export function bjIsBlackjack(cards) {
  return cards.length === 2 && bjHandValue(cards) === 21;
}

// Returns the amount credited back for a finished hand (bet included).
export function bjPayoutFor(seat, dealerCards) {
  const bet = seat.bet;
  const total = bjHandValue(seat.cards);
  const dealerTotal = bjHandValue(dealerCards);
  const playerBj = bjIsBlackjack(seat.cards);
  const dealerBj = bjIsBlackjack(dealerCards);
  if (total > 21) return { payout: 0, result: "バースト" };
  if (playerBj && dealerBj) return { payout: bet, result: "引き分け" };
  if (playerBj) return { payout: Math.floor(bet * 2.5), result: "ブラックジャック！" };
  if (dealerBj) return { payout: 0, result: "ディーラーのBJ" };
  if (dealerTotal > 21) return { payout: bet * 2, result: "勝ち" };
  if (total > dealerTotal) return { payout: bet * 2, result: "勝ち" };
  if (total === dealerTotal) return { payout: bet, result: "引き分け" };
  return { payout: 0, result: "負け" };
}

function bjNewDeck() {
  const deck = [];
  for (let d = 0; d < 4; d++) {
    for (let s = 0; s < 4; s++) {
      for (let r = 1; r <= 13; r++) deck.push({ r, s });
    }
  }
  const rand = new Uint32Array(deck.length);
  crypto.getRandomValues(rand);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rand[i] % (i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function bjEmptyTable() {
  return {
    round: 0,
    phase: "betting", // betting | playing | dealer | settled
    deadline: null,
    deck: [],
    dealer: [],
    dealerRevealed: false,
    seats: Array.from({ length: BJ_SEATS }, () => null),
    turn: null,
    pendingPayouts: [],
    message: "賭け金を入れて参加してね",
  };
}


// ---------- Roulette (shared table, American wheel: 0, 00, 1-36) --
//
// 38 pockets, so every bet below returns 36/38 = about 94.7%:
// even-money bets pay 2x, dozen/column 3x, a single number 36x.
// Pocket 37 represents 00. Money flow matches blackjack: debit on
// bet, payout via the shared pending queue at settlement.

const RL_BETTING_MS = 15000;
const RL_SPIN_MS = 13000;
const RL_SETTLED_MS = 8000;
const RL_RED = new Set([
  1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36,
]);

// American wheel pocket order (37 = 00); 0 and 00 opposite.
export const RL_ORDER = [
  0, 28, 9, 26, 30, 11, 7, 20, 32, 17, 5, 22, 34, 15, 3, 24, 36, 13, 1,
  37, 27, 10, 25, 29, 12, 8, 19, 31, 18, 6, 21, 33, 16, 4, 23, 35, 14, 2,
];

// ----- Roulette physics (SI units, real-wheel parameters) -----
// The result is not drawn in advance. At spin start the server picks
// random initial conditions with a crypto RNG (ball/wheel angle and
// speed, small friction/restitution variation) and integrates the
// ball under gravity: it rolls on the outer track held up by speed,
// friction and air drag slow it until the apron slope wins, it
// spirals down into the pocket ring, bounces off the frets, and
// whichever pocket it settles in is the result. No pre-draw and no
// post-hoc correction. Trajectory keyframes are broadcast so every
// client watches the same ball.
//
// Dimensions/parameters (typical casino American wheel):
//   bowl diameter 0.83 m (32-33 in class), ball track radius 0.38 m
//   pocket ring outer 0.334 m, pocket centre 0.300 m, hub 0.260 m
//   apron slope 20 deg -> drop speed sqrt(g*r*tan) ~ 1.16 m/s
//     (matches the ~1-1.3 m/s drop speed reported for real wheels)
//   ball 21 mm diameter (American standard), acetal ~7 g
//   gravity 9.80665 m/s^2, air drag 1/2*rho*Cd*A/m (rho 1.2,
//     Cd 0.47 sphere), solid-sphere rolling factor 5/7
//   rotor launched fast at 50-65 rpm and spun down by bearing
//   friction (tau ~4.2 s), so the wheel visibly decelerates and is
//   nearly stopped by the time the ball settles -- the dealer
//   gives it a hard spin and lets it die, as requested
//   ball launch 3.5-4.2 m/s against the rotor
// Approximations: track friction (rolling resistance + rim slip,
//   the ball slips against the vertical rim) is tuned so the ball
//   rolls ~8-10 s before dropping and settles in ~10-12 s;
//   diamond deflectors are omitted (they would break the symmetry
//   below); fret/floor restitution 0.32-0.44 / 0.40-0.55 and
//   pocket-floor friction mu ~0.18 are plausible acetal values.
//
// Fairness: the bowl/track are rotationally symmetric and the frets
// have 38-fold symmetry, so shifting the initial relative phase by
// one pocket step shifts the outcome by exactly one pocket. The
// initial relative phase is uniform, therefore every pocket has
// probability exactly 1/38 (verified by 100k-run simulation).
const RL_STEP = Math.PI * 2 / 38;
const RL_G = 9.80665;
const RL_R_TRACK = 0.380, RL_R_RING_OUT = 0.334, RL_R_POCKET = 0.300;
const RL_R_HUB = 0.260, RL_FRET_H = 0.012;
const RL_TAN_APRON = Math.tan(20 * Math.PI / 180);
const RL_R_BALL = 0.0105, RL_M_BALL = 0.007;
const RL_DRAG = 0.5 * 1.2 * 0.47 * Math.PI * RL_R_BALL ** 2 / RL_M_BALL;
const rlSurfH = (r) => r > RL_R_RING_OUT ? (r - RL_R_RING_OUT) * RL_TAN_APRON
  : r < RL_R_HUB ? (RL_R_HUB - r) * 0.8 : 0;
const rlSurfSlope = (r) => r > RL_R_RING_OUT ? RL_TAN_APRON
  : r < RL_R_HUB ? -0.8 : 0;

function rlCryptoRand() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 2 ** 32;
}

// rand: uniform [0,1) source (injectable for tests).
// collect: also record trajectory frames [tMs, ballAngle, r, z,
// wheelAngle] every 50ms until RL_SPIN_MS (ball rides in its pocket
// after settling). r is normalised by the track radius and z is the
// height above the pocket floor, scaled up for display.
export function rlSimulateSpin(rand = rlCryptoRand, collect = true) {
  let psi = rand() * Math.PI * 2;        // wheel angle
  let ww = 5.2 + rand() * 1.6;           // rotor speed rad/s (50-65 rpm)
  let th = rand() * Math.PI * 2;         // ball angle (uniform phase)
  let u = -(3.5 + rand() * 0.7);         // ball tangential speed m/s
  const fric = 0.95 + rand() * 0.10;     // friction variation
  const eFret = 0.32 + rand() * 0.12;    // fret restitution
  const eFloor = 0.40 + rand() * 0.15;   // pocket floor restitution
  let r = RL_R_TRACK, vr = 0;
  let z = rlSurfH(r) + RL_R_BALL, vz = 0; // z = ball centre height
  let mode = "track"; // track | free | captured | settled
  let capIdx = 0, capTime = 0, settleTime = null;
  const dt = 1 / 480;
  const frames = collect ? [] : null;
  const frameEvery = Math.round((1 / 30) / dt);
  let step = 0;
  const spinSec = RL_SPIN_MS / 1000;
  for (let t = 0; t < spinSec + dt; t += dt, step++) {
    if (collect && step % frameEvery === 0) {
      frames.push([Math.round(t * 1000), +th.toFixed(4),
        +(r / RL_R_TRACK).toFixed(4),
        +(Math.max(0, z - RL_R_BALL) / RL_R_TRACK * 2.2).toFixed(4),
        +psi.toFixed(4)]);
    }
    ww *= Math.exp(-dt / 4.2); // rotor bearing friction: spins down
    psi += ww * dt;
    if (mode === "settled") { th += ww * dt; continue; }

    if (mode === "captured") {
      capTime += dt;
      const phi = th - psi, tgt0 = capIdx * RL_STEP;
      const tgt = tgt0 + Math.round((phi - tgt0) / (Math.PI * 2)) * Math.PI * 2;
      // Pocket walls pull the ball to the pocket centre.
      u += (-900 * (phi - tgt) - 30 * (u / r - ww)) * r * dt;
      th += u / r * dt;
      vr += (-700 * (r - RL_R_POCKET) - 26 * vr) * dt;
      r += vr * dt; z = RL_R_BALL; vz = 0;
      if ((Math.abs(phi - tgt) < 0.01 && Math.abs(r - RL_R_POCKET) < 0.002
          && capTime > 0.2) || capTime > 0.9) {
        mode = "settled";
        settleTime = t;
        if (!collect) break;
      }
      continue;
    }

    if (mode === "track") {
      // Rolling resistance + rim-slip friction + air drag.
      const a = (5 / 7) * (0.030 + 0.055 * u * u) * fric + RL_DRAG * u * u;
      u -= Math.sign(u) * a * dt;
      th += u / r * dt;
      // Drop when gravity along the apron beats the speed holding
      // the ball up: |u| <= sqrt(g * r * tan(apron)).
      if (Math.abs(u) <= Math.sqrt(RL_G * r * RL_TAN_APRON)) {
        mode = "free"; vr = 0; vz = 0;
      }
      continue;
    }

    // free: spiralling down the apron / bouncing in the pocket ring
    const prevPhi = th - psi;
    const inRing = r <= RL_R_RING_OUT && r >= RL_R_HUB;
    const contact = z <= rlSurfH(r) + RL_R_BALL + 1e-6;
    const s = Math.hypot(vr, u);
    if (contact) {
      // Surface friction opposes slip relative to the surface
      // (the rotor surface moves with the wheel in the ring).
      const relU = inRing ? u - ww * r : u;
      const sRel = Math.hypot(vr, relU);
      const mu = inRing ? 0.18 : 0.06;
      const aFric = (5 / 7) * mu * RL_G * fric;
      if (sRel > 1e-9) {
        vr -= aFric * (vr / sRel) * dt;
        u -= aFric * (relU / sRel) * dt;
      }
      if (inRing) u -= (u - ww * r) * 0.8 * fric * dt; // rotor drag
    }
    if (s > 1e-9) { // air drag opposes absolute velocity
      const aDrag = RL_DRAG * s * s;
      vr -= aDrag * (vr / s) * dt;
      u -= aDrag * (u / s) * dt;
    }
    let pendingL = null;
    if (contact) {
      // Constrained on z = h(r): (1+h'^2) r'' = u^2/r - g h'
      const hp = rlSurfSlope(r);
      vr += (u * u / r - RL_G * hp) / (1 + hp * hp) * dt;
    } else {
      pendingL = r * u; // ballistic: angular momentum conserved
      vr += (u * u / r) * dt;
    }
    r += vr * dt;
    if (pendingL !== null) u = pendingL / r;
    th += u / r * dt;
    // Height: follow the surface while rolling slowly, else gravity.
    if (contact && ((vr >= 0 && r > RL_R_RING_OUT)
        || (Math.abs(vr) < 0.6 && r <= RL_R_RING_OUT))) {
      z = rlSurfH(r) + RL_R_BALL; vz = 0;
    } else {
      vz -= RL_G * dt; z += vz * dt;
      const floor = rlSurfH(r) + RL_R_BALL;
      if (z < floor) {
        z = floor;
        if (vz < -0.35) { // bounce off the pocket floor
          vz = -vz * eFloor;
          u = ww * r + (u - ww * r) * 0.70; vr *= 0.7;
        } else vz = 0;
      }
    }
    if (r > RL_R_TRACK) {
      r = RL_R_TRACK; vr = -Math.abs(vr) * 0.3;
      if (Math.abs(u) > Math.sqrt(RL_G * r * RL_TAN_APRON)
          && z >= rlSurfH(RL_R_TRACK) + RL_R_BALL - 0.002) {
        mode = "track"; vr = 0; z = rlSurfH(r) + RL_R_BALL;
      }
    }
    if (r < RL_R_HUB - 0.02) { r = RL_R_HUB - 0.02; vr = Math.abs(vr) * 0.45; }
    // Fret collisions: boundaries sit at half-step relative angles.
    const phi = th - psi;
    if (r > RL_R_HUB - 0.01 && r < RL_R_RING_OUT + 0.01
        && z - RL_R_BALL < RL_FRET_H) {
      const dPhi = phi - prevPhi;
      if (Math.abs(dPhi) < RL_STEP
          && Math.floor(prevPhi / RL_STEP - 0.5)
            !== Math.floor(phi / RL_STEP - 0.5)) {
        const uRel = u - ww * r;
        const boundary = (Math.floor(prevPhi / RL_STEP - 0.5) + 0.5) * RL_STEP
          + (dPhi > 0 ? RL_STEP : 0);
        th = psi + (dPhi > 0 ? boundary - 0.002 : boundary + 0.002);
        if (Math.abs(uRel) < 0.30) {
          u = ww * r - uRel * 0.25; // blocked by the fret
        } else { // bounce off the fret, hop up and outward
          u = ww * r - eFret * uRel;
          vz = Math.max(vz, Math.min(0.85, Math.abs(uRel) * 0.30));
          vr += 0.10;
          z = Math.max(z, RL_R_BALL + 0.001);
        }
      }
    }
    // Capture: relative kinetic energy below the fret barrier
    // (1/2 v^2 < g * fret height) -> the pocket keeps the ball.
    // The late branch is a safeguard that virtually never triggers.
    const uRel = u - ww * r;
    if (t > spinSec - 0.4
        || (inRing && z <= RL_R_BALL + 0.001
          && Math.hypot(uRel, vr) < Math.sqrt(2 * RL_G * RL_FRET_H))) {
      mode = "captured"; capTime = 0;
      capIdx = ((Math.round((th - psi) / RL_STEP) % 38) + 38) % 38;
    }
  }
  if (settleTime === null) settleTime = spinSec;
  const idx = ((Math.round((th - psi) / RL_STEP) % 38) + 38) % 38;
  return { pocket: RL_ORDER[idx], settleTime, frames };
}

export function rlPocketLabel(pocket) {
  return pocket === 37 ? "00" : String(pocket);
}

export function rlPocketColor(pocket) {
  if (pocket === 0 || pocket === 37) return "green";
  return RL_RED.has(pocket) ? "red" : "black";
}

export function rlValidBet(kind, value) {
  if (["red", "black", "even", "odd"].includes(kind)) return true;
  if (kind === "dozen" || kind === "column") {
    return Number.isInteger(value) && value >= 1 && value <= 3;
  }
  if (kind === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 37;
  }
  return false;
}

// Returns the amount credited back for one bet (stake included).
export function rlPayoutFor(bet, pocket) {
  const amount = bet.amount;
  const isNumber = pocket >= 1 && pocket <= 36;
  switch (bet.kind) {
    case "red":
      return rlPocketColor(pocket) === "red" ? amount * 2 : 0;
    case "black":
      return rlPocketColor(pocket) === "black" ? amount * 2 : 0;
    case "even":
      return isNumber && pocket % 2 === 0 ? amount * 2 : 0;
    case "odd":
      return isNumber && pocket % 2 === 1 ? amount * 2 : 0;
    case "dozen":
      return isNumber && Math.ceil(pocket / 12) === bet.value
        ? amount * 3 : 0;
    case "column":
      // Frontend labels rows top-to-bottom: column1 = 3,6,9..36,
      // column2 = 2,5,8..35, column3 = 1,4,7..34.
      return isNumber && { 0: 1, 2: 2, 1: 3 }[pocket % 3] === bet.value
        ? amount * 3 : 0;
    case "number":
      return pocket === bet.value ? amount * 36 : 0;
    default:
      return 0;
  }
}

function rlEmptyTable() {
  return {
    round: 0,
    phase: "betting", // betting | spinning | settled
    deadline: null,
    result: null,
    traj: null,
    settleMs: null,
    history: [],
    bets: [],
    message: "賭けて参加してね",
  };
}

// ---------- Worker entry: auth + routing ----------

function loginErrorPage(message, env = null, status = 400) {
  const lumi = isLumi(env);
  const title = lumi ? "ルミカジノ" : "よりみちカジノ";
  const guide = lumi
    ? LUMI_GUIDE
    : `Discordで <code>/カジノ</code> と打つか、#株価ボードの
「カジノサイト」ボタンから新しいリンクをもらってね。`;
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{background:#11151C;color:#EAF6F8;font-family:system-ui,sans-serif;
display:flex;min-height:100dvh;align-items:center;justify-content:center;margin:0;padding:24px;box-sizing:border-box}
.card{background:#191F29;border:1px solid rgba(85,214,245,.25);border-radius:20px;
padding:32px 24px;max-width:400px;text-align:center;line-height:1.7}
h1{font-size:22px;margin:0 0 12px}.muted{color:#9AAAB8}code{background:#11151C;
padding:2px 8px;border-radius:6px;color:#55D6F5}</style></head>
<body><div class="card"><h1>🎰 ${title}</h1>
<p>${message}</p>
<p class="muted">${guide}</p>
</div></body></html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function loginConfirmPage(token, name, env = null) {
  const title = isLumi(env) ? "ルミカジノ" : "よりみちカジノ";
  // Two-step login: Discord fetches the link for a preview before the
  // user taps it, which used to burn the one-time nonce. GET only
  // shows this page; the nonce is consumed on POST (button tap).
  const safeName = String(name || "").replace(/[<>&"]/g, "");
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{background:#11151C;color:#EAF6F8;font-family:system-ui,sans-serif;
display:flex;min-height:100dvh;align-items:center;justify-content:center;margin:0;padding:24px;box-sizing:border-box}
.card{background:#191F29;border:1px solid rgba(85,214,245,.25);border-radius:20px;
padding:32px 24px;max-width:400px;width:100%;text-align:center;line-height:1.7}
h1{font-size:22px;margin:0 0 12px}.muted{color:#9AAAB8}
button{background:#55D6F5;color:#0B2A38;border:0;border-radius:14px;
font-size:17px;font-weight:700;padding:16px 24px;width:100%;cursor:pointer;
min-height:52px}</style></head>
<body><div class="card"><h1>🎰 ${title}</h1>
<p>${safeName} としてログインするよ。</p>
<form method="POST" action="/auth/login">
<input type="hidden" name="t" value="${token}">
<button type="submit">ログインして入る</button>
</form>
<p class="muted">ログインは30日間有効だよ。</p>
</div></body></html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function handleLogin(env, request) {
  let token;
  if (request.method === "POST") {
    const form = await request.formData().catch(() => null);
    token = form ? form.get("t") : null;
  } else {
    const url = new URL(request.url);
    token = url.searchParams.get("t");
  }
  const data = await verifySigned(env.BOT_KEY, token);
  if (!data || !data.uid || !/^\d+$/.test(String(data.uid)) || !data.nonce) {
    return loginErrorPage("ログインリンクが正しくないよ。", env);
  }
  if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) {
    return loginErrorPage(
      `ログインリンクの有効期限（${isLumi(env) ? 5 : 10}分）が切れているよ。`,
      env);
  }
  if (isLumi(env) && data.w2 !== true) {
    // Coin-casino link (or any non-world-2 link): refuse before the
    // confirm page and without consuming the nonce.
    return loginErrorPage(
      `このリンクはルミカジノ用じゃないよ。${LUMI_GUIDE}`, env, 403);
  }
  if (request.method !== "POST") {
    return loginConfirmPage(token, data.name, env);
  }
  const res = await hubFetch(env, "/internal/consume-nonce", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: data.nonce, exp: data.exp }),
  });
  const consumed = await res.json().catch(() => ({}));
  if (!consumed.ok) {
    return loginErrorPage("このログインリンクはもう使われているよ。", env);
  }
  const session = await makeSession(env, data);
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/",
      "Set-Cookie": cookieHeader(SESSION_COOKIE, session, SESSION_TTL_SEC),
      "Cache-Control": "no-store",
    },
  });
}

async function handleAction(env, request) {
  const { session, response } = await requireSession(env, request);
  if (response) return response;
  const origin = request.headers.get("Origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return json({ error: "bad_origin" }, 403);
  }
  if (isLumi(env)) {
    // Allowlist: roulette is the only lumi game and it never uses
    // /api/action (rl_bet on /ws/table), so refuse everything here.
    return json({ error: "game_not_available",
      message: LUMI_ONLY_ROULETTE }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  const id = String(body.id || "");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return json({ error: "bad_id" }, 400);
  let args;
  if (body.action === "slot" || body.action === "pachislot"
      || body.action === "chinchiro"
      || body.action === "hilo_start" || body.action === "scratch") {
    const bet = body.args && body.args.bet;
    if (!Number.isInteger(bet) || bet < 1 || bet > BJ_MAX_BET) {
      return json({ error: "bad_bet", message: `賭け金は1${currencyUnit(env)}以上の整数だよ。` }, 400);
    }
    args = { bet };
    if (body.action === "pachislot") {
      const machine = body.args && body.args.machine;
      if (!Number.isInteger(machine) || machine < 0
          || machine >= PACHI_MACHINES) {
        return json({ error: "bad_machine",
          message: "台を選んでね。" }, 400);
      }
      args.machine = machine;
    }
  } else if (body.action === "pachinko") {
    // Abyss pachinko: the bet is fixed at 1,000,000 on the bot
    // side, so no client-sent amount is forwarded at all.
    args = {};
  } else if (body.action === "hilo_guess") {
    const dir = body.args && body.args.dir;
    if (dir !== "high" && dir !== "low") {
      return json({ error: "bad_dir", message: "ハイかローかを選んでね。" }, 400);
    }
    args = { dir };
  } else if (body.action === "hilo_cashout") {
    args = {};
  } else if (body.action === "lottery") {
    const count = body.args && body.args.count;
    if (!Number.isInteger(count) || count < 1 || count > 10000000000000) {
      return json({ error: "bad_count", message: "宝くじは1枚以上の整数だよ。" }, 400);
    }
    args = { count };
  } else {
    return json({ error: "bad_action",
      message: "知らない操作だよ。ページを再読み込みしてね。" }, 400);
  }
  return hubFetch(env, "/internal/action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id,
      action: body.action,
      uid: session.uid,
      name: session.name,
      args,
    }),
  });
}

// The casino page. Coin mode serves the asset untouched; lumi mode
// serves the transformed roulette-only page, and a session without
// w2 gets 403 + guidance instead of the page. No session at all
// still gets the page (it shows the login guidance card).
async function handlePage(env, request) {
  if (!isLumi(env)) return env.ASSETS.fetch(request);
  const session = await readSession(env, request);
  if (session && !session.w2) {
    return loginErrorPage(
      `このセッションではルミカジノに入れないよ。${LUMI_GUIDE}`,
      env, 403);
  }
  const res = await env.ASSETS.fetch(request);
  if (!res.ok) return res;
  const html = lumiHtml(await res.text());
  const headers = new Headers(res.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.delete("Content-Length");
  headers.delete("ETag");
  return new Response(html, { status: res.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/health") {
      const res = await hubFetch(env, "/internal/health");
      const data = await res.json().catch(() => ({}));
      return json({ ok: true, service: "yorimichi-casino",
        ...(isLumi(env) ? { mode: "lumi", currency: "ルミ" } : {}),
        ...data });
    }
    if (path === "/auth/login") return handleLogin(env, request);
    if (path === "/auth/logout") {
      return new Response(null, {
        status: 302,
        headers: { Location: "/", "Set-Cookie": cookieHeader(SESSION_COOKIE, "", 0) },
      });
    }
    if (path === "/api/public") {
      return hubFetch(env, "/internal/public");
    }
    if (path === "/api/me") {
      const { session, response } = await requireSession(env, request);
      if (response) return response;
      const res = await hubFetch(env, "/internal/me", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid: session.uid }),
      });
      const data = await res.json().catch(() => ({}));
      if (isLumi(env)) {
        return json({ uid: session.uid, ...data,
          name: data.name || session.name });
      }
      return json({ uid: session.uid, name: data.name || session.name, ...data });
    }
    if (path === "/api/action" && request.method === "POST") {
      return handleAction(env, request);
    }
    if (path === "/api/seat" && request.method === "POST") {
      const { session, response } = await requireSession(env, request);
      if (response) return response;
      const origin = request.headers.get("Origin");
      if (origin && new URL(origin).host !== new URL(request.url).host) {
        return json({ error: "bad_origin" }, 403);
      }
      if (isLumi(env)) {
        return json({ error: "game_not_available",
          message: LUMI_ONLY_ROULETTE }, 403);
      }
      const body = await request.json().catch(() => null);
      if (!body || !["sit", "leave", "heartbeat"].includes(body.op)
          || !Number.isInteger(body.machine)
          || body.machine < 0 || body.machine >= PACHI_MACHINES) {
        return json({ error: "bad_request" }, 400);
      }
      return hubFetch(env, "/internal/seat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uid: session.uid, name: session.name,
          op: body.op, machine: body.machine,
        }),
      });
    }
    if (path === "/api/story" && request.method === "POST") {
      const { session, response } = await requireSession(env, request);
      if (response) return response;
      const origin = request.headers.get("Origin");
      if (origin && new URL(origin).host !== new URL(request.url).host) {
        return json({ error: "bad_origin" }, 403);
      }
      if (isLumi(env)) {
        return json({ error: "game_not_available",
          message: LUMI_ONLY_ROULETTE }, 403);
      }
      const body = await request.json().catch(() => null);
      if (!body || (body.op !== "advance" && body.op !== "reset")) {
        return json({ error: "bad_op" }, 400);
      }
      if (body.op === "advance" && !STORY_ADVANCE[body.kind]) {
        return json({ error: "bad_kind" }, 400);
      }
      return hubFetch(env, "/internal/story", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uid: session.uid,
          op: body.op,
          kind: body.kind,
          machine: Number.isInteger(body.machine) ? body.machine : -1,
          spinId: typeof body.spinId === "string" ? body.spinId : null,
        }),
      });
    }
    if (path === "/ws/table") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const session = await readSession(env, request);
      if (!session) return new Response("unauthorized", { status: 401 });
      if (isLumi(env) && !session.w2) {
        return new Response(LUMI_GUIDE, { status: 403 });
      }
      const headers = new Headers(request.headers);
      headers.set("x-casino-uid", session.uid);
      headers.set("x-casino-name", encodeURIComponent(session.name));
      return hub(env).fetch(new Request("https://casino/internal/table-ws", {
        method: "GET", headers,
      }));
    }
    if (path === "/ws/bot") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const auth = request.headers.get("Authorization") || "";
      const a = new TextEncoder().encode(auth);
      const b = new TextEncoder().encode(`Bearer ${env.BOT_KEY || ""}`);
      if (!env.BOT_KEY || !timingSafeEqual(a, b)) {
        return new Response("unauthorized", { status: 401 });
      }
      return hub(env).fetch(request);
    }

    if (path === "/" || path === "/index.html") {
      return handlePage(env, request);
    }

    return env.ASSETS.fetch(request);
  },
};


// ---------- Othello (rooms, PvP + CPU, matched bets) ----------
// Board: 64 cells, 0 empty / 1 black (host) / 2 white (guest/CPU).
// The host sets the bet; both sides are debited the same amount
// before the match starts, so neither side can play a bet they
// cannot cover. Winner gets floor(bet * 2 * 0.95): a 5% fee on
// the pot, i.e. a 95% return rate. Draws refund both bets.

export const OT_FEE_RATE = 0.05;
const OT_TURN_MS = 60 * 1000;
const OT_WAIT_MS = 10 * 60 * 1000;
const OT_FINISHED_MS = 60 * 1000;
const OT_MAX_ROOMS = 20;
const OT_CPU_NAMES = {
  weak: "CPU（弱い）", normal: "CPU（普通）", strong: "CPU（強い）",
};
const OT_DIRS = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];

export function otInitialBoard() {
  const b = Array(64).fill(0);
  b[27] = 2; b[28] = 1; b[35] = 1; b[36] = 2;
  return b;
}

export function otLegalMoves(board, color) {
  const opp = 3 - color;
  const moves = new Map();
  for (let pos = 0; pos < 64; pos++) {
    if (board[pos] !== 0) continue;
    const x = pos % 8, y = (pos / 8) | 0;
    const flips = [];
    for (const [dx, dy] of OT_DIRS) {
      const line = [];
      let cx = x + dx, cy = y + dy;
      while (cx >= 0 && cx < 8 && cy >= 0 && cy < 8
             && board[cy * 8 + cx] === opp) {
        line.push(cy * 8 + cx);
        cx += dx; cy += dy;
      }
      if (line.length && cx >= 0 && cx < 8 && cy >= 0 && cy < 8
          && board[cy * 8 + cx] === color) {
        flips.push(...line);
      }
    }
    if (flips.length) moves.set(pos, flips);
  }
  return moves;
}

export function otApply(board, color, pos, flips) {
  const b = board.slice();
  b[pos] = color;
  for (const f of flips) b[f] = color;
  return b;
}

export function otCounts(board) {
  let black = 0, white = 0;
  for (const c of board) {
    if (c === 1) black++;
    else if (c === 2) white++;
  }
  return { black, white };
}

export function otPayout(bet) {
  return Math.floor(bet * 2 * (1 - OT_FEE_RATE));
}

// Positional weights (corners strong, squares next to empty
// corners weak). Used by the normal/strong CPU.
const OT_WEIGHTS = [
  120,-20, 20,  5,  5, 20,-20,120,
  -20,-40, -5, -5, -5, -5,-40,-20,
   20, -5, 15,  3,  3, 15, -5, 20,
    5, -5,  3,  3,  3,  3, -5,  5,
    5, -5,  3,  3,  3,  3, -5,  5,
   20, -5, 15,  3,  3, 15, -5, 20,
  -20,-40, -5, -5, -5, -5,-40,-20,
  120,-20, 20,  5,  5, 20,-20,120,
];

function otEvaluate(board, color) {
  const opp = 3 - color;
  let score = 0;
  for (let i = 0; i < 64; i++) {
    if (board[i] === color) score += OT_WEIGHTS[i];
    else if (board[i] === opp) score -= OT_WEIGHTS[i];
  }
  const myMoves = otLegalMoves(board, color).size;
  const oppMoves = otLegalMoves(board, opp).size;
  score += (myMoves - oppMoves) * 8;
  return score;
}

function otNegamax(board, color, depth, alpha, beta) {
  const moves = otLegalMoves(board, color);
  const opp = 3 - color;
  if (depth === 0) return otEvaluate(board, color);
  if (moves.size === 0) {
    if (otLegalMoves(board, opp).size === 0) {
      const c = otCounts(board);
      const diff = color === 1 ? c.black - c.white : c.white - c.black;
      return diff * 1000;
    }
    return -otNegamax(board, opp, depth - 1, -beta, -alpha);
  }
  let best = -Infinity;
  for (const [pos, flips] of moves) {
    const v = -otNegamax(otApply(board, color, pos, flips), opp,
      depth - 1, -beta, -alpha);
    if (v > best) best = v;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

export function otCpuMove(board, color, level, rand = Math.random) {
  const moves = [...otLegalMoves(board, color).entries()];
  if (!moves.length) return null;
  if (level === "weak") {
    // Mostly random, sometimes greedy: beatable by beginners.
    if (rand() < 0.7) return moves[(rand() * moves.length) | 0][0];
    moves.sort((a, b) => b[1].length - a[1].length);
    return moves[0][0];
  }
  const empties = board.filter((c) => c === 0).length;
  const depth = level === "strong"
    ? (empties <= 10 ? empties : 5)
    : 2;
  let best = -Infinity;
  let bestPos = moves[0][0];
  for (const [pos, flips] of moves) {
    const next = otApply(board, color, pos, flips);
    let v;
    if (level === "normal") {
      v = otEvaluate(next, color) + rand() * 30; // a little noise
    } else {
      v = -otNegamax(next, 3 - color, depth - 1, -Infinity, Infinity);
    }
    if (v > best) { best = v; bestPos = pos; }
  }
  return bestPos;
}
