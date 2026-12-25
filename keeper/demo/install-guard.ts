/**
 * Gives a new bot key a BlendWarden rule on an OpenZeppelin smart account you already
 * have, and prints the bot's settings. Test network only. Reads the environment:
 *
 *   OWNER_SECRET   secret key of an owner. It signs the change and pays the fees. It is never printed.
 *   ACCOUNT_ID     the smart account
 *   POOL_ID        the Blend v2 pool it borrowed from
 *   GUARD_ID       the BlendWarden contract
 *   REPAY          most the bot may repay in one call, such as "<token contract>:300"
 *   COLLATERAL     most the bot may add as collateral in one call, such as "<token contract>:500"
 *   OWNER_RULE_ID  the account's rule that the owner signs under, if it is not 0
 *
 * REPAY and COLLATERAL take several tokens with commas between them, and one of the two
 * can be left out. The pool's allowance for each token is set to these limits, in place
 * of the allowance it had. The owner has to be a "Delegated" signer, which means an
 * ordinary Stellar key.
 *
 *   npm run install-guard
 */

import { run } from "./files.ts";
import { guardAccount } from "./setup.ts";
import { testNetwork } from "./testnet.ts";

await run(async () => {
  const settings = await guardAccount(testNetwork(process.env.RPC_URL), process.env, console.log);
  console.log(`\nDone. Put these lines into keeper/.env, then start the bot with: npm start\n\n${settings}`);
  console.log("The rule and the allowances end after about two months. The bot warns a week before. To go on after that, run this");
  console.log("again. It adds a new key with a new rule, and the old key keeps working until its rule ends or is taken away.");
  console.log("To take a rule away, for example because its key may be stolen: npm run remove-guard");
}, "The top of demo/install-guard.ts lists what it needs.");
