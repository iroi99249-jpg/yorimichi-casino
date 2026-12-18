// Offline tests for the blackjack engine in worker/src/index.js.
// Run: node tests/test_blackjack.mjs
import { bjHandValue, bjIsBlackjack, bjPayoutFor } from "../worker/src/index.js";

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}
const C = (r, s = 0) => ({ r, s });

check("value plain", bjHandValue([C(10), C(7)]) === 17);
check("value soft ace", bjHandValue([C(1), C(6)]) === 17);
check("value ace demoted", bjHandValue([C(1), C(6), C(10)]) === 17);
check("value two aces", bjHandValue([C(1), C(1), C(9)]) === 21);
check("value face cards", bjHandValue([C(13), C(12)]) === 20);
check("blackjack", bjIsBlackjack([C(1), C(13)]));
check("21 in 3 cards not bj", !bjIsBlackjack([C(7), C(7), C(7)]));

const seat = (bet, cards) => ({ bet, cards });
check("bj pays 2.5x", bjPayoutFor(seat(100, [C(1), C(10)]), [C(10), C(7)]).payout === 250);
check("bj odd bet floors", bjPayoutFor(seat(101, [C(1), C(10)]), [C(10), C(7)]).payout === 252);
check("bj vs bj push", bjPayoutFor(seat(100, [C(1), C(10)]), [C(1), C(12)]).payout === 100);
check("dealer bj beats 21", bjPayoutFor(seat(100, [C(7), C(7), C(7)]), [C(1), C(10)]).payout === 0);
check("win pays 2x", bjPayoutFor(seat(100, [C(10), C(9)]), [C(10), C(7)]).payout === 200);
check("dealer bust pays 2x", bjPayoutFor(seat(100, [C(10), C(2)]), [C(10), C(6), C(9)]).payout === 200);
check("push refunds", bjPayoutFor(seat(100, [C(10), C(8)]), [C(9), C(9)]).payout === 100);
check("lose pays 0", bjPayoutFor(seat(100, [C(10), C(7)]), [C(10), C(8)]).payout === 0);
check("bust pays 0", bjPayoutFor(seat(100, [C(10), C(6), C(9)]), [C(10), C(6), C(10)]).payout === 0);

console.log(`\n${pass}/${pass + fail} PASS`);
process.exit(fail ? 1 : 0);
