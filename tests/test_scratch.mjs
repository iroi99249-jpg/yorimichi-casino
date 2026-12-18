// Scratch card UI: 4x4 grid, swipe-to-erase coating, result hidden
// (cells + balance) until revealed.
// Run: node tests/test_scratch.mjs
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}

const html = readFileSync(new URL("../public/index.html", import.meta.url),
  "utf8");
const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));

check("grid is 4 columns",
  css.includes(".sc-grid{display:grid;grid-template-columns:repeat(4,1fr)"));
check("16 cells", html.includes("const SC_CELLS = 16;"));
check("coating canvas present",
  html.includes('id="scCoat"') && html.includes('class="sc-stage"'));
check("coating blocks scroll while swiping (touch-action:none)",
  /\.sc-coat\{[^}]*touch-action:none/.test(css));
check("pointer swipe erase wired",
  html.includes('addEventListener("pointerdown"')
  && html.includes('addEventListener("pointermove"')
  && html.includes("destination-out")
  && html.includes("setPointerCapture"));
check("auto-reveal threshold", html.includes("SC_REVEAL_RATIO = 0.55"));
check("open-all button kept",
  html.includes('id="scOpenAll"')
  && html.includes('$("scOpenAll").addEventListener("click"'));
check("balance held while unscratched",
  html.includes("function scBalanceHold()")
  && html.includes("!scBalanceHold()) setBalance(data.balance, false)")
  && html.includes("result.balance - result.payout"));
check("buy locked while unscratched",
  html.includes("const lockBuy = scBusy || scBalanceHold();"));
check("rule text says quad",
  html.includes("同じ金額が4つ揃ったら"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
