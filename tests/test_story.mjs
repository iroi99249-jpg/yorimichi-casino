// Offline tests for slot story progress in worker/src/index.js.
// Run: node tests/test_story.mjs
import { readFileSync } from "node:fs";
import {
  STORY_CHAPTERS, STORY_SCENES, STORY_ADVANCE,
  storyNormalize, storyAdvance,
} from "../worker/src/index.js";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}

check("4 chapters x 14 scenes", STORY_CHAPTERS === 4 && STORY_SCENES === 14);
check("advance steps", STORY_ADVANCE.miss === 1 && STORY_ADVANCE.near === 1 &&
  STORY_ADVANCE.win === 2 && STORY_ADVANCE.blackout === 3 &&
  STORY_ADVANCE.bigwin === 4 && STORY_ADVANCE.jackpot === 6);

// The LCD story is an unrelated original work, drawn as 8bit pixel art.
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const storyHtml = html.slice(html.indexOf('id="slotLcd"'), html.indexOf('class="reels"'));
const storyJs = html.slice(html.indexOf("// ---- slot story"),
  html.indexOf("// ---- lottery ----"));
check("story is unrelated to bear/group",
  !storyHtml.includes("クマ") && !storyJs.includes("クマ") &&
  !storyHtml.includes("よりみち") && !storyJs.includes("よりみち") &&
  storyJs.includes("星屑航路のミラ"));
check("story data has 4 chapters and 56 scenes",
  (storyJs.match(/title: "/g) || []).length === 4 &&
  (storyJs.match(/^\s+\["/gm) || []).length === 56);
check("story art is a pixelated low-res canvas",
  storyHtml.includes('id="storyCanvas" width="192" height="72"') &&
  html.includes("image-rendering:pixelated") &&
  storyJs.includes("STORY_HERO_SPRITE") &&
  storyJs.includes("STORY_ENEMY_SPRITE") &&
  storyJs.includes("ctx.imageSmoothingEnabled = false"));
// Spin button sits right under the reels/result message (one-screen layout),
// exactly once, above the bet input.
check("spin button under reels, single, above bet input",
  (html.match(/id="spinBtn"/g) || []).length === 1 &&
  html.indexOf('id="reels"') < html.indexOf('id="slotMsg"') &&
  html.indexOf('id="slotMsg"') < html.indexOf('id="spinBtn"') &&
  html.indexOf('id="spinBtn"') < html.indexOf('id="slotBetInput"'));

const fresh = storyNormalize(null);
check("fresh progress", fresh.chapter === 0 && fresh.scene === 0 &&
  fresh.loop === 1 && fresh.spins === 0 && fresh.clears === 0);
check("normalize clamps garbage",
  storyNormalize({ chapter: 99, scene: -3, loop: 0 }).chapter === 3 &&
  storyNormalize({ chapter: 99, scene: -3, loop: 0 }).scene === 0 &&
  storyNormalize({ chapter: 99, scene: -3, loop: 0 }).loop === 1);

let r = storyAdvance(fresh, "miss");
check("miss advances 1", r.progress.scene === 1 && r.progress.spins === 1 &&
  r.cleared.length === 0);
r = storyAdvance(r.progress, "win");
check("win advances 2", r.progress.scene === 3);
r = storyAdvance({ chapter: 0, scene: 12, loop: 1, spins: 9, clears: 0 }, "bigwin");
check("chapter clear wraps to next chapter",
  r.progress.chapter === 1 && r.progress.scene === 2 &&
  r.cleared.length === 1 && r.cleared[0] === 0 && r.progress.clears === 1);
r = storyAdvance({ chapter: 3, scene: 10, loop: 1, spins: 40, clears: 3 }, "jackpot");
check("final chapter loops to chapter 1, loop 2",
  r.progress.chapter === 0 && r.progress.scene === 2 &&
  r.progress.loop === 2 && r.cleared[0] === 3);
check("bad kind rejected", storyAdvance(fresh, "cheat") === null);
check("advance does not mutate input", (() => {
  const p = { chapter: 0, scene: 5, loop: 1, spins: 5, clears: 0 };
  storyAdvance(p, "jackpot");
  return p.scene === 5 && p.spins === 5;
})());

// Long run: progress always stays in range, story never ends.
let p = fresh, clears = 0;
const kinds = ["miss", "near", "win", "blackout", "bigwin", "jackpot"];
for (let i = 0; i < 5000; i++) {
  const out = storyAdvance(p, kinds[i % kinds.length]);
  p = out.progress;
  clears += out.cleared.length;
  if (!(p.chapter >= 0 && p.chapter < 4 && p.scene >= 0 && p.scene < 14)) break;
}
check("5000 spins stay in range", p.spins === 5000 && p.loop > 10 && clears === p.clears);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
