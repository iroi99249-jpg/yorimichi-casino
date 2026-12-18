"""Offline tests + RTP simulation for the pachislot (casino site slot).

Uses temp state files only; never touches production economy state.
Run: ~/MUSE_DISCORD_BOT/venv/bin/python tests/test_pachislot.py
"""
import itertools
import os
import random
import sys
import tempfile
from collections import Counter

sys.path.insert(0, os.path.expanduser("~/MUSE_DISCORD_BOT/bot"))
from economy import Economy

PASS = []


def check(name, cond):
    PASS.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)


def fresh(rng=None):
    fd, path = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    os.unlink(path)
    return Economy(path, rng=rng), path


class ScriptRng:
    """choices() returns preset roles; random() preset; choice first."""

    def __init__(self, roles, rand=0.0):
        self.roles = list(roles)
        self.rand = rand

    def choices(self, seq, weights=None, k=1):
        return [self.roles.pop(0)]

    def random(self):
        return self.rand

    def choice(self, seq):
        return seq[0]

    def shuffle(self, seq):
        pass  # deterministic: keep order


class SeqRng(ScriptRng):
    """random() returns preset sequence, then 0.99."""

    def __init__(self, roles, rands):
        super().__init__(roles)
        self.rands = list(rands)

    def random(self):
        return self.rands.pop(0) if self.rands else 0.99


# --- role table math + analytic RTP incl. CZ/AT/bonus ---
total_w = sum(w for _, w, _ in Economy.PACHI_ROLES)
check("normal weights sum to 8000", total_w == 8000)
check("AT weights sum to 8000",
      sum(w for _, w, _ in Economy.PACHI_AT_ROLES) == 8000)


def analytic_rtp():
    """Markov expectation per normal paid game cycle.

    Replay games are free and do not consume CZ/AT games, so per
    paid game role probabilities are p/(1-p_replay).
    """
    def probs(table):
        tot = sum(w for _, w, _ in table)
        return {r: w / tot for r, w, _ in table}
    pn, pa = probs(Economy.PACHI_ROLES), probs(Economy.PACHI_AT_ROLES)
    mult = {"big": 80, "reg": 25, "suika": 4 * 1.1, "bell": 2 * 1.1,
            "cherry": 1 * 1.1, "replay": 0, "miss": 0}

    def pay_ev(p):
        return sum(p[r] * mult[r] for r in p) / (1 - p["replay"])

    def q(p, r):
        return p[r] / (1 - p["replay"])

    extra = (q(pa, "suika") * Economy.PACHI_AT_UWANOSE["suika"][0]
             * Economy.PACHI_AT_UWANOSE["suika"][1]
             + q(pa, "cherry") * Economy.PACHI_AT_UWANOSE["cherry"][0]
             * Economy.PACHI_AT_UWANOSE["cherry"][1]
             + q(pa, "big") * Economy.PACHI_AT_BONUS_UWANOSE["big"]
             + q(pa, "reg") * Economy.PACHI_AT_BONUS_UWANOSE["reg"])
    v_at_g = (pay_ev(pa) - 1) / (1 - extra)
    paid_at_g = 1 / (1 - extra)

    # AT終了保証 expected cost per entry by initial games
    # (Monte Carlo 60k sessions per G, floor +5x / cap +20x).
    guar = {10: 1.535, 15: 0.894, 20: 0.520, 35: 0.121}

    def at_val(g):
        return g * v_at_g + guar.get(g, 0), g * paid_at_g

    def bonus_extra(kind):
        p_at, g = Economy.PACHI_BONUS_AT[kind]
        n, pd = at_val(g)
        return p_at * n, p_at * pd

    tiers = Economy.PACHI_BATTLE_TIERS
    tw = sum(t[1] for t in tiers)
    win_p = sum(t[1] / tw * t[2] for t in tiers)
    b_net = sum(t[1] / tw * t[2] * at_val(t[3])[0] for t in tiers)
    b_paid = sum(t[1] / tw * t[2] * at_val(t[3])[1] for t in tiers)
    cz = [(0.0, 0.0)] * (Economy.PACHI_CZ_GAMES + 1)
    for i in range(1, Economy.PACHI_CZ_GAMES + 1):
        net, paid = pay_ev(pn) - 1, 1.0
        for r in ("big", "reg"):
            bn, bp = bonus_extra(r)
            net += q(pn, r) * bn
            paid += q(pn, r) * bp
        p_battle = sum(q(pn, r) * Economy.PACHI_BATTLE_P[r]
                       for r in Economy.PACHI_BATTLE_P)
        net += p_battle * b_net
        paid += p_battle * b_paid
        p_cont = 1 - p_battle * win_p
        net += p_cont * cz[i - 1][0]
        paid += p_cont * cz[i - 1][1]
        cz[i] = (net, paid)
    net, paid = pay_ev(pn) - 1, 1.0
    cz_entry = sum(q(pn, r) * Economy.PACHI_CZ_ENTRY_P[r]
                   for r in Economy.PACHI_CZ_ENTRY_P)
    net += cz_entry * cz[Economy.PACHI_CZ_GAMES][0]
    paid += cz_entry * cz[Economy.PACHI_CZ_GAMES][1]
    for r in ("big", "reg"):
        bn, bp = bonus_extra(r)
        net += q(pn, r) * bn
        paid += q(pn, r) * bp
    rtp = 1 + net / paid
    # 天井 term: bonus prob per game is 60/8000 in every mode,
    # so an interval reaches the 500th game with prob
    # (1-60/8000)^499 ~= 2.34%. Paid games per interval ~116.5
    # (sim-measured bonuses/paid). Extra per ceiling hit =
    # E[bonus] 52.5x (BIG/REG 50/50) - replaced game EV
    # + bonus->AT lottery EV (15% x AT 17.5G net incl. guarantee).
    p_reach = (1 - 60 / 8000) ** (Economy.PACHI_CEILING_GAMES - 1)
    replaced_ev = sum(pn[r] * mult[r] for r in pn)
    extra_hit = (0.5 * 80 + 0.5 * 25 - replaced_ev
                 + 0.15 * at_val(17.5)[0])
    ceiling_addon = p_reach / 116.5 * extra_hit
    print(f"CEILING reach {p_reach*100:.2f}% of intervals, "
          f"addon +{ceiling_addon*100:.3f}pt")
    return rtp + ceiling_addon


rtp = analytic_rtp()
check(f"analytic RTP ~= 97.0% (got {rtp*100:.3f}%)",
      abs(rtp - 0.97) < 0.0005)

# --- AT must be clearly profitable, incl. without a bonus ---
def at_pay_rate(excl_bonus=False):
    tot = sum(w for _, w, _ in Economy.PACHI_AT_ROLES)
    mult = {"big": 80, "reg": 25, "suika": 4.4, "bell": 2.2,
            "cherry": 1.1, "replay": 0, "miss": 0}
    p = {r: w / tot for r, w, _ in Economy.PACHI_AT_ROLES}
    return sum(p[r] * (0 if excl_bonus and r in ("big", "reg")
                       else mult[r]) for r in p) / (1 - p["replay"])


check(f"AT payout rate incl bonus 160-175% "
      f"(got {at_pay_rate()*100:.1f}%)",
      1.60 <= at_pay_rate() <= 1.75)
check(f"AT payout rate excl bonus > 130% "
      f"(got {at_pay_rate(True)*100:.1f}%)",
      at_pay_rate(True) > 1.30)

# --- CZ / battle frequency: battles must actually happen ---
_pn_tot = sum(w for _, w, _ in Economy.PACHI_ROLES)
_pn = {r: w / _pn_tot for r, w, _ in Economy.PACHI_ROLES}
_q = {r: _pn[r] / (1 - _pn["replay"]) for r in _pn}
_p_battle = sum(_q[r] * Economy.PACHI_BATTLE_P[r]
                for r in Economy.PACHI_BATTLE_P)
_p_battle_in_cz = 1 - (1 - _p_battle) ** Economy.PACHI_CZ_GAMES
_cz_entry = sum(_q[r] * Economy.PACHI_CZ_ENTRY_P[r]
                for r in Economy.PACHI_CZ_ENTRY_P)
print(f"FREQ CZ entry {_cz_entry*1000:.1f}/1000 normal paid G, "
      f"battle {_p_battle*100:.1f}%/CZ paid G, "
      f">=1 battle in CZ {_p_battle_in_cz*100:.0f}%")
check("battle in a CZ is likely (>60%)", _p_battle_in_cz > 0.60)
_tiers = Economy.PACHI_BATTLE_TIERS
_win_p = sum(t[1] * t[2] for t in _tiers) / sum(t[1] for t in _tiers)
_cz_success = 1 - (1 - _p_battle * _win_p) ** Economy.PACHI_CZ_GAMES
print(f"FREQ battle win rate avg {_win_p*100:.0f}%, "
      f"CZ success {_cz_success*100:.0f}%")
check("CZ success rate is fair (>45%)", _cz_success > 0.45)
check("CZ entry at least 15/1000 normal paid games",
      _cz_entry >= 0.015)

# --- basic paid game / small roles ---
eco, _ = fresh(ScriptRng(["bell"], rand=0.99))
eco.user("1", "t")["balance"] = 1000
r = eco.pachislot_spin("1", "t", 100)
check("bell pays 2x", r["ok"] and r["role"] == "bell" and r["payout"] == 200
      and r["balance"] == 1100)
check("bell single line, grid matches",
      len(r["lines"]) == 1 and not r["doubleLine"]
      and Economy.pachi_evaluate(r["columns"])
      == [(r["lines"][0]["id"], "bell")])
check("bell counter + diff",
      r["state"]["counts"]["bell"] == 1 and r["state"]["diff"] == 100
      and r["state"]["diffHist"] == [100])
check("columns are 3x3", len(r["columns"]) == 3
      and all(len(c) == 3 for c in r["columns"]))

eco, _ = fresh(ScriptRng(["miss"]))
eco.user("1", "t")["balance"] = 1000
r = eco.pachislot_spin("1", "t", 100)
check("miss pays 0, no line matches", r["payout"] == 0
      and r["lines"] == []
      and Economy.pachi_evaluate(r["columns"]) == []
      and r["balance"] == 900)

# --- replay: bet refunded on the replay game itself ---
eco, _ = fresh(ScriptRng(["replay", "bell"], rand=0.99))
eco.user("1", "t")["balance"] = 1000
r1 = eco.pachislot_spin("1", "t", 100)
check("replay refunds bet, net unchanged", r1["role"] == "replay"
      and len(r1["lines"]) == 1
      and Economy.pachi_evaluate(r1["columns"])
      == [(r1["lines"][0]["id"], "replay")]
      and r1["paidBet"] == 0 and r1["payout"] == 0
      and r1["state"]["replayBet"] == 0 and r1["balance"] == 1000
      and r1["state"]["diff"] == 0)
r2 = eco.pachislot_spin("1", "t", 100)
check("game after replay is a normal paid game",
      not r2["free"] and r2["paidBet"] == 100
      and r2["payout"] == 200 and r2["balance"] == 1100)
# legacy pending free game (old model state) still honoured
eco, _ = fresh(ScriptRng(["bell"], rand=0.99))
eco.user("1", "t")["balance"] = 1000
eco._pachi_machines()[0]["replay_bet"] = 100
r = eco.pachislot_spin("1", "t", 5000)
check("legacy replay free game honoured at locked bet",
      r["free"] and r["bet"] == 100 and r["paidBet"] == 0
      and r["payout"] == 200 and r["balance"] == 1200)

# --- double-line small role: pays both lines ---
eco, _ = fresh(ScriptRng(["bell"], rand=0.0))  # rand<0.1 -> double
eco.user("1", "t")["balance"] = 1000
r = eco.pachislot_spin("1", "t", 100)
check("double bell pays 4x total", r["doubleLine"]
      and len(r["lines"]) == 2 and r["mult"] == 4
      and r["payout"] == 400 and r["balance"] == 1300)
check("double bell grid matches both lines",
      Economy.pachi_evaluate(r["columns"])
      == [(l["id"], "bell") for l in r["lines"]])

# --- every role/line combo: display == judgement ---
line_ids = [lid for lid, _ in Economy.PACHI_LINES]
combos = []
for role in ("big", "reg", "suika", "bell", "cherry", "replay",
             "bonus_game"):
    combos += [(role, [lid]) for lid in line_ids]
for role in Economy.PACHI_DOUBLE_ROLES:
    combos += [(role, list(pair))
               for pair in itertools.combinations(line_ids, 2)]
combos.append(("miss", []))
grid_bad = 0
for role, lines in combos:
    for seed in range(60):
        eco_g, _ = fresh(random.Random(seed * 977 + len(lines)))
        cols = eco_g._pachi_columns(role, lines)
        expect = [(lid, Economy.PACHI_ROLE_SYMBOL[role])
                  for lid in lines] if role != "miss" else []
        if Economy.pachi_evaluate(cols) != expect:
            grid_bad += 1
        if any(len(set(c)) == 1 for c in cols):
            grid_bad += 1
        # filler cherry never on the left reel
        left_cherry = cols[0].count("cherry")
        forced_cherry = len({
            (c, _r) for lid in lines
            for (c, _r) in dict(Economy.PACHI_LINES)[lid] if c == 0}) \
            if role == "cherry" else 0
        if left_cherry != forced_cherry:
            grid_bad += 1
check(f"all role/line grids match judgement ({len(combos)} combos)",
      grid_bad == 0)

# --- BIG bonus: 8 free games x 10x = 80x ---
eco, _ = fresh(ScriptRng(["big"], rand=0.0))
eco.user("1", "t")["balance"] = 1000
r = eco.pachislot_spin("1", "t", 100)
check("BIG single line, grid matches",
      len(r["lines"]) == 1
      and Economy.pachi_evaluate(r["columns"])
      == [(r["lines"][0]["id"], "seven")])
check("BIG starts bonus, blackout", r["role"] == "big" and r["blackout"]
      and r["payout"] == 0 and r["state"]["bonusLeft"] == 8
      and r["state"]["big"] == 1 and r["balance"] == 900)
paid = 0
for i in range(8):
    rb = eco.pachislot_spin("1", "t", 99999)  # locked bet
    paid += rb["payout"]
    assert rb["role"] == "bonus_game" and rb["paidBet"] == 0
check("BIG bonus pays 80x total", paid == 8000 and rb["bonusDone"]
      and rb["bonusTotalPaid"] == 8000 and rb["balance"] == 8900)
check("bonus state cleared, AT lottery won at rand=0",
      rb["state"]["bonusLeft"] == 0
      and rb["state"]["bonusType"] is None
      and rb["events"]["atEntry"] == {"games": 20, "via": "bonus"}
      and rb["state"]["mode"] == "at" and rb["state"]["atLeft"] == 20
      and rb["state"]["stateBet"] == 100)

# --- REG bonus: 5 free games x 5x = 25x ---
eco, _ = fresh(ScriptRng(["reg"], rand=0.99))
eco.user("1", "t")["balance"] = 1000
r = eco.pachislot_spin("1", "t", 100)
check("REG starts bonus, no blackout at 0.99", r["role"] == "reg"
      and not r["blackout"] and r["state"]["bonusLeft"] == 5)
paid = sum(eco.pachislot_spin("1", "t", 100)["payout"] for _ in range(5))
check("REG bonus pays 25x total", paid == 2500)

# --- blackout only on bonus ---
eco, _ = fresh(ScriptRng(["bell", "bell", "bell"], rand=0.0))
eco.user("1", "t")["balance"] = 10000
flags = [eco.pachislot_spin("1", "t", 100)["blackout"] for _ in range(3)]
check("no blackout on small roles", flags == [False, False, False])

# --- insufficient balance / invalid bet ---
eco, _ = fresh(ScriptRng([]))
eco.user("1", "t")["balance"] = 50
r = eco.pachislot_spin("1", "t", 100)
check("insufficient balance rejected", not r["ok"]
      and r["error"] == "insufficient_balance")
r = eco.pachislot_spin("1", "t", 0)
check("invalid bet rejected", not r["ok"])

# --- data counters ---
eco, _ = fresh(ScriptRng(["miss", "miss", "big"], rand=0.99))
eco.user("1", "t")["balance"] = 10000
eco.pachislot_spin("1", "t", 100)
eco.pachislot_spin("1", "t", 100)
r = eco.pachislot_spin("1", "t", 100)
check("since_bonus resets on BIG", r["state"]["sinceBonus"] == 0
      and r["state"]["games"] == 3)

# --- Discord slot unchanged ---
check("discord slot table unchanged",
      Economy.SLOT_PAYOUTS == {"1": 12, "2": 16, "3": 25, "4": 48,
                               "5": 120, "6": 400, "7": 1000})

# --- CZ entry + inheritance of locked bet by another player ---
weak_tier = Economy.PACHI_BATTLE_TIERS[0]
eco, _ = fresh(SeqRng(["suika", weak_tier, "miss"], [0.99, 0.0, 0.99]))
eco.user("1", "alice")["balance"] = 10000
eco.user("2", "bob")["balance"] = 10000
r = eco.pachislot_spin("1", "alice", 100, machine=1)
check("suika enters CZ, lamp red",
      r["events"]["czEntry"] and r["events"]["lamp"] == 2
      and r["state"]["mode"] == "cz" and r["state"]["czLeft"] == 5
      and r["state"]["stateBet"] == 100
      and r["state"]["lastPlayer"] == "alice")
check("CZ opponent decided at entry and shown in state/event",
      r["state"]["czEnemy"] == {"tier": "weak",
                                "enemy": "巡回ドローン",
                                "winRate": 0.70, "atGames": 10}
      and r["events"]["czEnemy"] == r["state"]["czEnemy"])
r = eco.pachislot_spin("2", "bob", 9999, machine=1)  # inherits
check("CZ inherited at locked bet by another player",
      r["paidBet"] == 100 and r["bet"] == 100
      and r["state"]["czLeft"] == 4
      and r["state"]["lastPlayer"] == "bob")
check("CZ opponent persists across games and players",
      r["state"]["czEnemy"]["enemy"] == "巡回ドローン"
      and eco.pachi_machines_public()[1]["czEnemy"]["tier"]
      == "weak")
check("other machines untouched",
      eco.pachi_machines_public()[0]["games"] == 0
      and eco.pachi_machines_public()[2]["games"] == 0)

# --- battle win in CZ -> AT, AT digestion at locked bet ---
weak = Economy.PACHI_BATTLE_TIERS[0]
eco, _ = fresh(ScriptRng(["suika", weak, "bell", "bell"], rand=0.0))
eco.user("1", "t")["balance"] = 10000
eco.pachislot_spin("1", "t", 100)  # CZ entry
r = eco.pachislot_spin("1", "t", 100)  # bell -> battle -> win
check("battle win enters AT 10G",
      r["events"]["battle"]["win"]
      and r["events"]["battle"]["tier"] == "weak"
      and r["events"]["atEntry"] == {"games": 10, "via": "battle"}
      and r["state"]["mode"] == "at" and r["state"]["atLeft"] == 10
      and r["events"]["lamp"] == 3
      and r["state"]["czEnemy"] is None)
r = eco.pachislot_spin("1", "t", 9999)  # AT game, locked bet
check("AT game paid at locked bet, AT left decrements",
      r["paidBet"] == 100 and r["state"]["atLeft"] == 9
      and r["state"]["atSessionNet"] == r["payout"] - 100)

# --- battle lose / CZ expiry ---
strongest = Economy.PACHI_BATTLE_TIERS[3]
eco, _ = fresh(ScriptRng(
    ["suika", "bell", strongest] + ["miss"] * 4, rand=0.99))
# rand 0.99: suika CZ entry needs rand<0.30 -> use state injection
eco.user("1", "t")["balance"] = 10000
st = eco._pachi_machines()[0]
st["mode"] = "cz"
st["cz_left"] = 5
st["state_bet"] = 100
eco.rng = ScriptRng(["bell", strongest] + ["miss"] * 4, rand=0.0)
# rand=0: battle triggers, but win needs rand<0.15 -> would win;
# use a rng whose random() sequence forces the loss
eco.rng = SeqRng([strongest, "bell", weak_tier] + ["miss"] * 4,
                 [0.99, 0.0, 0.99])  # double? no; battle yes; win no
r = eco.pachislot_spin("1", "t", 100)
check("battle lose keeps CZ",
      r["events"]["battle"] and not r["events"]["battle"]["win"]
      and r["events"]["battle"]["enemy"] == "中枢暴走体ノクス"
      and r["state"]["mode"] == "cz" and r["state"]["czLeft"] == 4)
check("next opponent drawn after a lost battle",
      r["events"]["czEnemy"]["enemy"] == "巡回ドローン"
      and r["state"]["czEnemy"]["enemy"] == "巡回ドローン")
for _ in range(4):
    r = eco.pachislot_spin("1", "t", 100)
check("CZ expiry returns to normal",
      r["events"]["czDone"] and r["state"]["mode"] == "normal"
      and r["state"]["stateBet"] == 0
      and r["state"]["czEnemy"] is None)

# --- AT uwanose + AT expiry + locked-bet reduction ---
eco, _ = fresh(ScriptRng(["suika"], rand=0.0))
eco.user("1", "t")["balance"] = 10000
st = eco._pachi_machines()[2]
st["mode"] = "at"
st["at_left"] = 10
st["state_bet"] = 100
r = eco.pachislot_spin("1", "t", 100, machine=2)
check("AT suika uwanose +10G",
      r["events"]["atUwanose"] == 10 and r["state"]["atLeft"] == 19)
eco.rng = ScriptRng(["miss"], rand=0.99)
st["at_left"] = 1
r = eco.pachislot_spin("1", "t", 100, machine=2)
check("AT expiry returns to normal with session net",
      r["events"]["atDone"] and r["state"]["mode"] == "normal"
      and "atSessionNet" in r["events"])
st["mode"] = "at"
st["at_left"] = 5
st["state_bet"] = 10000
eco.user("3", "poor")["balance"] = 500
eco.rng = ScriptRng(["miss"], rand=0.99)
r = eco.pachislot_spin("3", "poor", 500, machine=2)
check("locked bet can only be lowered when balance is short",
      r["ok"] and r["paidBet"] == 500
      and r["state"]["stateBet"] == 500)
eco.rng = ScriptRng(["miss"], rand=0.99)
r = eco.pachislot_spin("3", "poor", 99999, machine=2)
check("locked bet cannot be raised mid-AT",
      not r["ok"] and r["error"] == "insufficient_balance")

# --- replay in AT/CZ: no bet, no game consumption, net flat ---
eco, _ = fresh(ScriptRng(["replay"], rand=0.99))
eco.user("1", "t")["balance"] = 10000
st = eco._pachi_machines()[0]
st["mode"] = "at"
st["at_left"] = 5
st["state_bet"] = 100
st["at_session_paid"] = 500
st["at_session_payout"] = 300
r = eco.pachislot_spin("1", "t", 100)
check("replay in AT: refunded, AT games and net unchanged",
      r["role"] == "replay" and r["paidBet"] == 0
      and r["balance"] == 10000 and r["state"]["atLeft"] == 5
      and r["state"]["atSessionNet"] == -200
      and r["state"]["diff"] == 0)
eco.rng = ScriptRng([Economy.PACHI_BATTLE_TIERS[0], "replay"], rand=0.99)
st["mode"] = "cz"
st["cz_left"] = 3
st["at_left"] = 0
r = eco.pachislot_spin("1", "t", 100)
check("replay in CZ: refunded, CZ games unchanged, no battle",
      r["role"] == "replay" and r["paidBet"] == 0
      and r["balance"] == 10000 and r["state"]["czLeft"] == 3
      and r["events"]["battle"] is None
      and r["state"]["mode"] == "cz")

# --- AT終了保証: session net floored at +5x bet (cap +20x) ---
eco, _ = fresh(ScriptRng(["miss"], rand=0.99))
eco.user("1", "t")["balance"] = 10000
st = eco._pachi_machines()[0]
st["mode"] = "at"
st["at_left"] = 1
st["state_bet"] = 100
st["at_session_paid"] = 1200
st["at_session_payout"] = 700  # net -500 before last game
r = eco.pachislot_spin("1", "t", 100)
check("AT guarantee tops session net up to +5x bet",
      r["events"]["atDone"] and r["events"]["atGuarantee"] == 1100
      and r["events"]["atSessionNet"] == 500
      and r["payout"] == 1100 and r["balance"] == 10000 - 100 + 1100
      and r["state"]["mode"] == "normal")
eco.rng = ScriptRng(["miss"], rand=0.99)
st["mode"] = "at"
st["at_left"] = 1
st["state_bet"] = 100
st["at_session_paid"] = 100000
st["at_session_payout"] = 0  # deep minus: cap applies
r = eco.pachislot_spin("1", "t", 100)
check("AT guarantee capped at +20x bet",
      r["events"]["atGuarantee"] == 2000)
eco.rng = ScriptRng(["miss"], rand=0.99)
st["mode"] = "at"
st["at_left"] = 1
st["state_bet"] = 100
st["at_session_paid"] = 1000
st["at_session_payout"] = 2000  # already above floor
r = eco.pachislot_spin("1", "t", 100)
check("no AT guarantee when session already above floor",
      r["events"]["atGuarantee"] == 0
      and r["events"]["atSessionNet"] == 900)

# --- bonus inheritance: another player digests free bonus ---
eco, _ = fresh(ScriptRng(["big"], rand=0.99))
eco.user("1", "alice")["balance"] = 1000
eco.user("2", "bob")["balance"] = 0
eco.pachislot_spin("1", "alice", 100, machine=0)
r = eco.pachislot_spin("2", "bob", 9999, machine=0)
check("bonus inherited free at locked bet",
      r["role"] == "bonus_game" and r["paidBet"] == 0
      and r["payout"] == 1000 and r["balance"] == 1000)

# --- 天井 (ceiling): guaranteed bonus at 500G since bonus ---
eco, _ = fresh(ScriptRng([], rand=0.0))  # rand<0.5 -> ceiling BIG
eco.user("1", "t")["balance"] = 10**9
st = eco._pachi_machines()[2]
st["since_bonus"] = 359
st["games"] = 493
pub = eco.pachi_machines_public()[2]
check("drought machine shows ceiling left 141G",
      pub["ceilingLeft"] == 141 and pub["ceilingGames"] == 500)
st["since_bonus"] = 499
st["ceil_bet_sum"] = 10000 * 499
st["ceil_bet_games"] = 499
pub = eco.pachi_machines_public()[2]
check("ceiling pending shows left 1G and average bet",
      pub["ceilingLeft"] == 1 and pub["ceilingBet"] == 10000)
r = eco.pachislot_spin("1", "t", 1, machine=2)  # snipe attempt
check("ceiling game charged at interval average, not 1 coin",
      r["ceiling"] and r["role"] == "big" and r["paidBet"] == 10000
      and r["ceilingBet"] == 10000 and r["blackout"]
      and r["state"]["bonusBet"] == 10000
      and r["state"]["ceilingCount"] == 1
      and r["state"]["sinceBonus"] == 0
      and r["state"]["ceilingLeft"] == 500)
paid = sum(eco.pachislot_spin("1", "t", 99999, machine=2)["payout"]
           for _ in range(8))
check("ceiling BIG pays 80x the average bet", paid == 800000)

eco, _ = fresh(ScriptRng([], rand=0.99))  # rand>=0.5 -> ceiling REG
eco.user("1", "t")["balance"] = 10**9
st = eco._pachi_machines()[0]
st["since_bonus"] = 499
st["ceil_bet_sum"] = 10000 * 499
st["ceil_bet_games"] = 499
r = eco.pachislot_spin("1", "t", 10_000_000, machine=0)  # raise
check("raising bet at ceiling gains nothing (avg fixed)",
      r["ceiling"] and r["role"] == "reg" and r["paidBet"] == 10000
      and r["ceilingBet"] == 10000
      and r["state"]["bonusBet"] == 10000)

# ceiling inside CZ: bonus bet = min(average, locked state bet)
eco, _ = fresh(ScriptRng([Economy.PACHI_BATTLE_TIERS[0]], rand=0.0))
eco.user("1", "t")["balance"] = 10**9
st = eco._pachi_machines()[1]
st["mode"] = "cz"
st["cz_left"] = 3
st["state_bet"] = 100
st["since_bonus"] = 499
st["ceil_bet_sum"] = 10000 * 499
st["ceil_bet_games"] = 499
r = eco.pachislot_spin("1", "t", 99999, machine=1)
check("ceiling in CZ capped at locked bet",
      r["ceiling"] and r["paidBet"] == 100
      and r["ceilingBet"] == 100
      and r["state"]["bonusBet"] == 100)

# ceiling on a replay game: free, capped at replay bet
eco, _ = fresh(ScriptRng([], rand=0.0))
eco.user("1", "t")["balance"] = 10**9
st = eco._pachi_machines()[0]
st["replay_bet"] = 500
st["since_bonus"] = 499
st["ceil_bet_sum"] = 10000 * 499
st["ceil_bet_games"] = 499
r = eco.pachislot_spin("1", "t", 99999, machine=0)
check("ceiling on replay is free, capped at replay bet",
      r["ceiling"] and r["free"] and r["paidBet"] == 0
      and r["ceilingBet"] == 500)

# interval tracking accumulates and resets on a normal bonus
eco, _ = fresh(ScriptRng(["miss", "miss", "big"], rand=0.99))
eco.user("1", "t")["balance"] = 10**9
eco.pachislot_spin("1", "t", 100)
r = eco.pachislot_spin("1", "t", 300)
check("ceiling average tracks interval bets",
      r["state"]["ceilingBet"] == 200
      and r["state"]["ceilingLeft"] == 498)
r = eco.pachislot_spin("1", "t", 100)
check("normal bonus resets ceiling tracking",
      r["role"] == "big" and not r["ceiling"]
      and r["state"]["ceilingBet"] == 0
      and r["state"]["ceilingLeft"] == 500)

# balance-short ceiling: lowering scales the bonus down too
eco, _ = fresh(ScriptRng([], rand=0.0))
eco.user("1", "poor")["balance"] = 500
st = eco._pachi_machines()[0]
st["since_bonus"] = 499
st["ceil_bet_sum"] = 10000 * 499
st["ceil_bet_games"] = 499
r = eco.pachislot_spin("1", "poor", 500, machine=0)
check("ceiling bet can only be lowered when balance is short",
      r["ok"] and r["paidBet"] == 500 and r["ceilingBet"] == 500)

# --- simulation: 500k paid games incl. CZ/AT/bonus ---
eco, _ = fresh(random.Random(20261218))
eco.user("1", "t")["balance"] = 10**12
eco.save = lambda: None  # sim speed
eco._log = lambda *a, **k: None
bet = 100
paid_games = 0
total_bet = 0
total_payout = 0
roles = Counter()
blackouts = 0
ceiling_hits = 0
at_session_nets = []
at_guarantees = 0
games = 0
double_hits = 0
small_hits = 0
line_hits = Counter()
grid_mismatch = 0
while paid_games < 500000:
    r = eco.pachislot_spin("1", "t", bet)
    assert r["ok"]
    games += 1
    total_bet += r["paidBet"]
    total_payout += r["payout"]
    if r["paidBet"] > 0:
        paid_games += 1
    if r["role"] != "bonus_game":
        roles[r["role"]] += 1
    if r["role"] in Economy.PACHI_DOUBLE_ROLES:
        small_hits += 1
        double_hits += 1 if r["doubleLine"] else 0
    for l in r["lines"]:
        line_hits[l["id"]] += 1
    if games % 97 == 0:  # sampled display==judgement check
        ev = Economy.pachi_evaluate(r["columns"])
        sym = Economy.PACHI_ROLE_SYMBOL.get(r["role"])
        expect = [(l["id"], sym) for l in r["lines"]] \
            if sym else []
        if ev != expect:
            grid_mismatch += 1
    blackouts += 1 if r["blackout"] else 0
    ceiling_hits += 1 if r.get("ceiling") else 0
    if r["events"].get("atDone"):
        at_session_nets.append(r["events"]["atSessionNet"] / bet)
        at_guarantees += 1 if r["events"].get("atGuarantee") else 0
sim_rtp = total_payout / total_bet
print(f"SIM paid={paid_games} total_games={games} "
      f"RTP={sim_rtp*100:.2f}% roles={dict(roles)} "
      f"blackout={blackouts} ({blackouts/games*100:.3f}% of games)")
print(f"SIM ceiling hits={ceiling_hits} "
      f"({ceiling_hits/paid_games*1000:.2f}/1000 paid games)")
check("sim RTP within 95-99%", 0.95 < sim_rtp < 0.99)
check("sim ceiling hits ~0.2/1000 paid games",
      0.08 < ceiling_hits / paid_games * 1000 < 0.40)
st_sim = eco.pachi_machines_public()[0]
print(f"SIM cz={st_sim['czCount']} at={st_sim['atCount']} "
      f"battles={st_sim['battleCount']} wins={st_sim['battleWins']}")
check("sim CZ/AT/battles all occurred",
      st_sim["czCount"] > 1000 and st_sim["atCount"] > 1000
      and st_sim["battleCount"] > 1000
      and 0 < st_sim["battleWins"] < st_sim["battleCount"])
print(f"SIM per 1000 paid: CZ {st_sim['czCount']/paid_games*1000:.1f} "
      f"AT {st_sim['atCount']/paid_games*1000:.1f} "
      f"battles {st_sim['battleCount']/paid_games*1000:.1f}")
check("sim AT entry not rare (>4/1000 paid)",
      st_sim["atCount"] / paid_games * 1000 > 4)
_at_plus = (sum(1 for n in at_session_nets if n > 0)
            / len(at_session_nets))
_at_mean = sum(at_session_nets) / len(at_session_nets)
_at_sorted = sorted(at_session_nets)
_at_median = _at_sorted[len(_at_sorted) // 2]
print(f"SIM AT sessions={len(at_session_nets)} plus={_at_plus*100:.1f}% "
      f"mean net={_at_mean:.2f}x median={_at_median:.0f}x "
      f"guarantee used in {at_guarantees} sessions")
check("sim AT sessions essentially always end plus (>99%)",
      _at_plus > 0.99)
check("sim AT mean net clearly positive (>8x bet)", _at_mean > 8)
check("sim AT median net at least +5x bet", _at_median >= 5)
print(f"SIM double-line {double_hits}/{small_hits} "
      f"({double_hits/small_hits*100:.2f}% of small hits) "
      f"lines={dict(line_hits)}")
check("sim double-line rate ~10% of small hits",
      abs(double_hits / small_hits - 0.10) < 0.01)
total_line_hits = sum(line_hits.values())
for lid in line_ids:
    share = line_hits[lid] / total_line_hits
    check(f"sim line {lid} share {share*100:.1f}% ~ 20%",
          abs(share - 0.20) < 0.02)
check("sim sampled grids match judgement", grid_mismatch == 0)
failed = [n for n, ok in PASS if not ok]
print(f"\n{len(PASS) - len(failed)}/{len(PASS)} PASS")
sys.exit(1 if failed else 0)
