// Worker entry point. index.js also exports pure helpers/constants
// for the offline node tests; workerd rejects non-function named
// exports ("Incorrect type for map entry ..."), so the deployed
// entry re-exports only the handler and the Durable Object class.
import worker, { CasinoHub } from "./index.js";

export { CasinoHub };
export default worker;
