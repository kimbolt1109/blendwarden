# BlendWarden

**A bot key that can save your Blend loan, and can move your money nowhere but into that loan.**

If you borrow on [Blend](https://blend.capital) and prices fall, your loan can be liquidated,
day or night. A bot can watch it for you, but the bot needs a key, and keys leak. Under a
normal smart account rule that key can call *every* function of the pool, including
"withdraw my collateral and send it to someone else".

BlendWarden is a policy contract for OpenZeppelin smart accounts on Stellar. It opens each
Blend call, reads the list of requests inside, and lets the key do three things, within
limits you set:

1. repay your debt from your own account,
2. add your own tokens as collateral,
3. cancel a liquidation that has already started.

(It can also collect your BLND rewards into your account, if you allow that.)

**Every call that changes the loan must also leave it healthy.** The guard cannot ask Blend about that,
because Stellar lets no contract be called while it is still running. So it makes Blend
answer. Such a call has to end with a request after which Blend checks the loan: cancel the
liquidation, or withdraw one unit of collateral, a ten-millionth of a token, back into your
own account. If the loan is not healthy at that point, Blend refuses the whole call.

## See it work

This runs Blend v2's mainnet contract code on your machine, with real signatures:

```sh
cargo test -p harness --test all -- --nocapture
```

| | What happens | Loan health |
|---|---|---|
| **Early rescue** (P1) | XLM falls from $0.120 to $0.105. The bot repays 110 USDC. | 1.221 → 1.069 → **1.268** |
| **Late rescue** (P2) | XLM falls to $0.095 and a liquidation auction opens. The bot repays 150 USDC and cancels the auction in one call. | 0.967 → **1.231** |

Below 1.0 a loan can be liquidated. The late rescue has to be a single call. Once an auction
is open, Blend refuses a repay on its own (error 1212), and it refuses to cancel while the
loan is unhealthy (error 1205).

The same tests then play the thief, with the bot's real key:

| He tries to | Plain rule | BlendWarden |
|---|---|---|
| Take what he can get out of the loan | he leaves with 5,822 XLM, worth $699 | refused |
| Borrow, flash-loan, lend, or collect a refund elsewhere | works | refused |
| Raise the bot's limits, or add a rule | the account refuses | the account refuses |
| Fill a crashed loan with your money, then buy it cheaply | gains $162.75, you lose $275.00 | Blend refuses |

He cannot empty the account, but he can still do harm. If he moves your spare tokens into
the loan while it is healthy, and the price crashes after that, part of them is lost. The
most this can cost is the allowance you gave the pool, 300 USDC and 500 XLM in the tests.
[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) has every attempt and what is left.

## Try it on the test network

Node 22.18 or newer. No wallet needed: the scripts and the page make throwaway keys.

```sh
cd keeper && npm ci
npm run web                    # open a loan in your browser, then try to steal from it
```

Or from the command line:

```sh
npm run try                    # opens a loan with the guard, writes the bot's settings
npm start -- --once            # the bot looks at the loan and rescues it
npm start                      # keeps watching
```

For a smart account you already have, `npm run install-guard` adds a guarded bot key to it.
The top of [install-guard.ts](keeper/demo/install-guard.ts) lists what it needs.

The bot prints one JSON line per round: the loan's health, what it decided and why. It
simulates each call first, then sends exactly what it simulated.

## What is proven, and what is not

| Claim | Status | Check it |
|---|---|---|
| The guard's rules | 23 tests, one of them against a second implementation | `cargo test -p blend-guard` |
| Rescues and attacks: our built contract files against Blend's mainnet code | 50 tests | `cargo test -p harness --test all` |
| 600 random signed calls: 282 went through, the guard refused 216, Blend or a token refused 102. No value left the account, and no loan was left unhealthy | 1 of these tests | same |
| The bot's decisions, signatures and recovery from network faults | 128 tests. The signature bytes match ones the Stellar host accepted | `cd keeper && npm test` |
| Runs on the public test network | **not deployed yet**. Until then `npm run try` and the page's loan do not work | `npm run demo`, then `npm run verify` |
| Security audit | **none** | The bot refuses to send on mainnet |

[docs/CLAIMS.md](docs/CLAIMS.md) links every claim to its test.

## How it works

```
bot (your server)                       Stellar
─────────────────                       ──────────────────────────────────────────
read the loan, price, limits
decide: repay 150 USDC + cancel   ───►  Blend pool: submit_with_allowance(...)
sign with the bot's key                   └─ asks your smart account: is this allowed?
                                              └─ rule "BlendWarden": right key? not expired?
                                                  └─ guard: reads every request in the list
                                          └─ last request: Blend checks the loan's health
```

- **`contracts/blend-guard`** is the policy, about 320 lines with comments. `rules.rs` holds the
  decision as plain functions without storage or signatures.
- **`contracts/warden-account`** is OpenZeppelin's smart account, unchanged, so the tests
  and the demo have one to use. The policy is written for any account built on
  `stellar-accounts` 0.8.0. This is the one it is tested with.
- **`contracts/demo-oracle`** is a price feed set by hand, only for tests and demo.
- **`keeper`** is the bot. `plan.ts` decides, without network or key. `keeper/web` is the
  page and `keeper/demo` the test network scripts. Both use the bot's own code.
- **`tests/harness`** deploys all of Blend v2 on the Stellar test host.
- **`wasm`** holds Blend's published contract files and our own built ones, with checksums.

## Who it is for

People who borrow on Blend from an OpenZeppelin smart account and want a bot to watch the
loan. Wallets that give people such accounts can install it for them.

We looked for these borrowers on the main network and found none yet. In the week to
24 December 2026, 43 accounts borrowed, repaid or added collateral in Blend's pool
"Fixed v2.1". None was a smart account. In the same week 285 smart accounts changed their
rules or signers, and none had a Blend loan. The pool is owed $12.5 million, $12.3 million
of it by one ordinary account. An ordinary account cannot use policies, so today's borrowers
would first have to move their loan.

Count again: `cd keeper && node research/borrowers.ts`

## What is new here

Other projects protect Blend loans too. With [Leash](https://github.com/scottof/leash) and
[Aegis](https://github.com/societyhatematt/aegis), the loan belongs to the project's own
contract. Leash measures the loan's health itself before and after acting.
[policyci](https://github.com/neweraXX/policyci) has a policy for standard OpenZeppelin smart
accounts, as we do. It checks the function, the receiver and the kind of request.

BlendWarden is a policy too, so the loan stays in the owner's own smart account. We found no
other policy made for saving a loan. It limits tokens and amounts, it can cancel a
liquidation that has started, and it makes Blend itself confirm that the loan is healthy.

## Limits

- The account needs spare tokens. The bot cannot rescue a loan with nothing.
- There are no partial rescues. A call that would leave the loan unhealthy fails as a whole.
- Limits are per call. The total ceiling is the token allowance you give the pool.
- A loan with less collateral than the pool's minimum, $5 on the three mainnet pools we
  read on 24 December, can only be paid off or topped up.
- On a pool that is "on ice", Blend blocks a rescue once an auction is open, so the bot has
  to act early.

[docs/ERRORS.md](docs/ERRORS.md) explains every refusal.

## Licence

Apache-2.0. The Blend files in `wasm/` come from `blend-contract-sdk` 2.25.0 (MIT,
[licence](wasm/LICENSE-blend-contract-sdk)).
