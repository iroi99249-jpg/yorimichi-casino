// Offline tests for the ルミ限定カジノ (CASINO_MODE=lumi, roulette
// only). Run: node tests/test_lumi.mjs
// Integration counterpart: tests/test_lumi.py (wrangler dev --env lumi).
import { readFileSync } from "node:fs";
import {
  isLumi, currencyUnit, lumiHtml, rlPayoutFor,
} from "../worker/src/index.js";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}

const root = new URL("..", import.meta.url).pathname;
const indexHtml = readFileSync(`${root}public/index.html`, "utf8");
const worker = readFileSync(`${root}worker/src/index.js`, "utf8");
const wrangler = readFileSync(`${root}wrangler.toml`, "utf8");

// --- mode switch ---
check("lumi only when CASINO_MODE=lumi",
  isLumi({ CASINO_MODE: "lumi" })
  && !isLumi({}) && !isLumi({ CASINO_MODE: "coin" })
  && !isLumi({ CASINO_MODE: "LUMI" }) && !isLumi(null));
check("currency unit",
  currencyUnit({ CASINO_MODE: "lumi" }) === "ルミ"
  && currencyUnit({}) === "コイン");

// --- served lumi HTML ---
const lumi = lumiHtml(indexHtml);
check("lumi HTML has no コイン", !lumi.includes("コイン"));
check("lumi HTML is ルミカジノ", lumi.includes("<title>ルミカジノ</title>")
  && lumi.includes("ルミカジノ"));
check("lumi HTML balance unit ルミ",
  lumi.includes("<small>ルミ</small>"));
check("lumi HTML footer ルミ/#新世界",
  lumi.includes("ルミはDiscordの「#新世界」と共通だよ"));
check("lumi HTML login guidance #新世界",
  lumi.includes("Discordの #新世界 のボタンから")
  && !lumi.includes("/カジノ") && !lumi.includes("株価ボード"));
check("lumi HTML injects mode marker",
  lumi.includes('window.__CASINO_MODE__="lumi"'));
const style = lumi.match(/<style id="lumiStyle">([\s\S]*?)<\/style>/)[1];
check("lumi HTML hides tab bar", style.includes(".tabs{display:none"));
for (const panel of ["panelSlot", "panelLottery", "panelBj", "panelHilo",
                     "panelChinchiro", "panelScratch", "panelPachinko",
                     "panelOthello"]) {
  check(`lumi HTML hides ${panel}`, style.includes(`#${panel}`));
}
check("lumi HTML does not hide roulette panel",
  !style.includes("#panelRoulette"));
check("lumi HTML keeps roulette panel + bets",
  lumi.includes('id="panelRoulette"') && lumi.includes('id="rlQuick"')
  && lumi.includes('data-kind="red"'));

// --- coin HTML unchanged (source page) ---
check("coin HTML still コイン + all tabs",
  indexHtml.includes("<small>コイン</small>")
  && indexHtml.includes('id="tabSlot"')
  && indexHtml.includes('id="tabOthello"')
  && indexHtml.includes("よりみちカジノ"));
check("coin HTML has no lumi marker",
  !indexHtml.includes('__CASINO_MODE__="lumi"'));

// --- client lumi behaviour (in shared page script) ---
check("client reads lumi marker",
  indexHtml.includes('window.__CASINO_MODE__ === "lumi"'));
check("client selectTab forced to roulette in lumi",
  indexHtml.includes('if (LUMI) which = "roulette"'));
check("client initial tab roulette in lumi",
  indexHtml.includes('if (LUMI) selectTab("roulette")'));
check("client lumi quick bets 1/5/10/50/100",
  indexHtml.includes("[1, 5, 10, 50, 100]")
  && indexHtml.includes("`${amt}ルミ`"));
check("client lumi default bet 10",
  indexHtml.includes('$("rlBetInput").value = "10"'));
check("client 403 shows login guidance",
  indexHtml.includes("res.status === 401 || res.status === 403"));

// --- amount parsing: kanji units + suffix, both modes ---
function extractParse(html) {
  const start = html.indexOf("function parseCoinInput");
  const end = html.indexOf("\nlet me", start);
  return eval(`(${html.slice(start, end).trim()})`);
}
const parseLumi = extractParse(lumi);
check("lumi parse 1ルミ = 1", parseLumi("1ルミ") === 1);
check("lumi parse 1万ルミ", parseLumi("1万ルミ") === 10000);
check("lumi parse 2.5万", parseLumi("2.5万") === 25000);
check("lumi parse 1億2000万", parseLumi("1億2000万") === 120000000);
check("lumi parse plain 50", parseLumi("50") === 50);
check("lumi parse 0 rejected", parseLumi("0") === null);
const parseCoin = extractParse(indexHtml);
check("coin parse 500万コイン unchanged",
  parseCoin("500万コイン") === 5000000 && parseCoin("100") === 100);

// --- roulette payouts unchanged ---
check("roulette red pays 2x (1ルミ bet)",
  rlPayoutFor({ kind: "red", value: null, amount: 1 }, 3) === 2);
check("roulette number pays 36x",
  rlPayoutFor({ kind: "number", value: 7, amount: 10 }, 7) === 360);
check("roulette 0 loses even-money",
  rlPayoutFor({ kind: "red", value: null, amount: 10 }, 0) === 0);

// --- server-side gates present in worker ---
check("worker w2 login gate",
  worker.includes("data.w2 !== true")
  && worker.includes("Discordの#新世界のボタンから入ってね"));
check("worker session keeps w2",
  worker.includes("w2: true") && worker.includes("w2_required"));
check("worker lumi action allowlist refusal",
  worker.includes("game_not_available")
  && worker.includes("ルミカジノではルーレットだけ遊べるよ"));
check("worker lumi ws only rl_",
  worker.includes('!msg.type.startsWith("rl_")'));

// --- wrangler env.lumi separation ---
check("wrangler lumi worker name",
  wrangler.includes("[env.lumi]")
  && wrangler.includes('name = "yorimichi-casino-lumi"'));
check("wrangler lumi CASINO_MODE var",
  wrangler.includes("[env.lumi.vars]")
  && wrangler.includes('CASINO_MODE = "lumi"'));
check("wrangler lumi own DO binding + migration",
  wrangler.includes("[[env.lumi.durable_objects.bindings]]")
  && wrangler.includes("[[env.lumi.migrations]]")
  && wrangler.includes("[env.lumi.assets]"));
check("wrangler page runs worker first (both envs)",
  (wrangler.match(/run_worker_first = \["\/", "\/index\.html"/g) || [])
    .length === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
