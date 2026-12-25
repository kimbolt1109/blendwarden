/**
 * Takes the bot's rule off your smart account, for example because its key may be stolen.
 * Test network only. Reads the environment:
 *
 *   OWNER_SECRET   secret key of an owner. It signs the change and pays the fee. It is never printed.
 *   ACCOUNT_ID     the smart account
 *   RULE_ID        the number of the bot's rule, as in keeper/.env
 *   OWNER_RULE_ID  the account's rule that the owner signs under, if it is not 0
 *
 * The pool's allowance stays, but without a rule nobody except the owner can make use of it.
 *
 *   npm run remove-guard
 */

import { run } from "./files.ts";
import { removeGuard } from "./setup.ts";
import { testNetwork } from "./testnet.ts";

await run(() => removeGuard(testNetwork(process.env.RPC_URL), process.env, console.log), "The top of demo/remove-guard.ts lists what it needs.");
