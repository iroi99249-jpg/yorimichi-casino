// Regression tests: slot play must not scroll the page by itself.
// Causes were layout shifts (variable-height message / banner /
// caption / machine cards) and DOM rebuilds above the viewport.
// Run: node tests/test_scroll_layout.mjs
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}

const html = readFileSync(new URL("../public/index.html", import.meta.url),
  "utf8");
const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));

check("no programmatic scrolling or focus",
  !/scrollIntoView|scrollTo\(|scrollBy\(|\.focus\(/.test(html));
check("scroll anchoring disabled",
  css.includes("overflow-anchor:none"));
check("no 100dvh (iOS toolbar resize)",
  !css.includes("100dvh") && css.includes("100svh"));

const rule = (sel) => {
  const i = css.indexOf(sel + "{");
  return i < 0 ? "" : css.slice(i, css.indexOf("}", i));
};
check("slot message height fixed (4 lines)",
  /height:\d+px/.test(rule(".slot-msg"))
  && rule(".slot-msg").includes("overflow:hidden"));
check("mode banner height fixed (2 lines)",
  /height:\d+px/.test(rule(".mode-banner")));
check("lcd caption height fixed (2 lines)",
  /height:\d+px/.test(rule(".lcd-caption")));
check("machine card height fixed",
  /height:\d+px/.test(rule(".machine-card")));
check("machine card lines single-line fixed",
  rule(".machine-card .mc-line").includes("white-space:nowrap")
  && /height:\d+px/.test(rule(".machine-card .mc-line")));
check("subdata grid height fixed",
  /height:\d+px/.test(rule(".pachi-subdata"))
  && rule(".pachi-subdata").includes("grid-template-rows"));
check("spin button height fixed",
  /height:\d+px/.test(rule(".spin-btn")));
check("header height fixed",
  /height:\d+px/.test(rule("header")));
check("seat bar height fixed + leave button space reserved",
  /height:\d+px/.test(rule(".seat-bar"))
  && css.includes(".seat-bar button[hidden]{display:block;visibility:hidden}"));

check("machine cards updated in place, not rebuilt each refresh",
  html.includes("wrap.children.length !== 3")
  && html.includes("setLine(\".mc-games\"")
  && html.includes("setLine(\".mc-ceiling\""));
check("spin button blurs after tap (no focus scroll)",
  html.includes("clickEv.currentTarget.blur()"));

console.log(`\n${pass}/${pass + fail} PASS`);
process.exit(fail ? 1 : 0);
