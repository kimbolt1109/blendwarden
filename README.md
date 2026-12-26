# BlendWarden

**A bot key that can save your Blend loan, and can move your money nowhere but into that loan.**

If you borrow on [Blend](https://blend.capital) and prices fall, your loan can be liquidated,
day or night. A bot can watch it for you, but the bot needs a key, and keys leak. Under a
normal smart account rule that key can call *every* function of the pool, including
"withdraw my collateral and send it to someone else".

BlendWarden is a policy contract for OpenZeppelin smart accounts on Stellar. It opens each
Blend call, reads the list of requests inside, and lets the key do three things, within
limits you set: repay your debt from your own account, add your own tokens as collateral, and
cancel a liquidation that has already started. (It can also collect your BLND rewards into your
account, if you allow that.)

**[Try to rob a loan yourself](https://kimbolt1109.github.io/blendwarden/)**. The page opens a loan
on Stellar's test network in about a minute, gives you the bot's key, and lets you steal with it. No
wallet needed.

![The page after seven tries with the bot's key. Five harmful calls go through under the plain rule, and BlendWarden refuses them. Repaying the debt works under both rules](docs/img/two-rules.png)

It also ran from start to end on the test network, on 26 December 2026. Every line is on the public
ledger:

| | |
|---|---|
| The bot's key takes 500 XLM of collateral under a plain rule | [went through](https://stellar.expert/explorer/testnet/tx/0ef8527de88ac9da3c8179dfd54fe9404399f67ab0cbf9439867cf7d84741a7b) |
| The same call under BlendWarden | [failed](https://stellar.expert/explorer/testnet/tx/37eb5dfa1278f2c16920980e09be96437d5ba10d297564e4f065370594849f55), because the money would leave the account |
| [XLM falls](https://stellar.expert/explorer/testnet/tx/b717c95ba1fd09d0057098287a6e6c44ffbe3094e2ba9b92c288bcc1731bfcbf) from $0.120 to $0.105. The bot repays 111.14 USDC | [health 1.002 → 1.250](https://stellar.expert/explorer/testnet/tx/6d0e72752f87808b044a771b2b71718bc52c3454c0d2edb117e7baed45df0340) |
| [XLM falls](https://stellar.expert/explorer/testnet/tx/57ab71a7ea969e5b0bdff40d3d8763e7cd7c5c834e4ba3307d6c6a0a2ea93a8b) to $0.095, and somebody [starts a liquidation](https://stellar.expert/explorer/testnet/tx/8811027133ec99bccbd6237ea95669addf29f8c43449edfa9f3c8fc5b96be9de). The bot repays 126.81 USDC and cancels it in one call | [health 0.967 → 1.250](https://stellar.expert/explorer/testnet/tx/8f8ef12b1e051f2102d505ecdf4f98dd445d4934119adbcb664ec6ddc610d0dd) |

`cd keeper && npm ci && npm run verify` looks up each of these. It also checks that
[the guard](https://stellar.expert/explorer/testnet/contract/CBQLCTLCGEQZGWBW2QEUGSL3SDAVTKI6FJU665XC4N7WIBCJY22RUBCW)
and Blend's contracts there run the files in `wasm/`.

This is what a thief with the bot's key gets in our tests. The plain rule only says "this key may
call the Blend pool":

| He tries to | Plain rule | BlendWarden |
|---|---|---|
| Withdraw as much of your collateral as Blend gives out | he leaves with 5,822 XLM, worth $699 | refused |
| Borrow, flash-loan, lend, or collect a refund elsewhere | works | refused |
| Pay your spare tokens into a loan that has already crashed, then liquidate it himself | gains $162.75, you lose $275.00 | Blend refuses, unless the payment makes the loan healthy again |

**He can still do harm.** While Blend calls the loan healthy, he can move your spare tokens into
it. If the price then crashes, whoever liquidates the loan gets part of them. In the worst of our
tests that cost the owner $320. In another one the thief made a sinking loan just healthy enough
for one moment, and one percent later he gained $63.68 and the owner lost $234.04. You set the
ceiling: he can move no more than the allowance you give the pool, 300 USDC and 500 XLM in these
tests. [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) has every attempt and what is left.

This is a prototype. It is not audited, the bot refuses to send anything on the main network,
and [nobody there could use it yet](#who-it-is-for).

## See it work

This runs Blend v2's mainnet contract code on your machine, with real signatures, and plays the
rescues below and the thefts above. The first time, it compiles for several minutes, up to ten on
a slow machine. The tests take half a minute.

```sh
cargo test -p harness --test all -- --nocapture
```

Below a health of 1.0 a loan can be liquidated: anyone may pay its debt and gets collateral worth
more than that.

| | What happens | Loan health |
|---|---|---|
| **Early rescue** (P1) | XLM falls from $0.120 to $0.105. The bot repays 110 USDC. | 1.221 → 1.069 → **1.268** |
| **Late rescue** (P2) | XLM falls to $0.095 and a liquidation auction opens. The bot repays 150 USDC and cancels the auction in one call. | 0.967 → **1.231** |

The late rescue has to be a single call. Once an auction is open, Blend refuses a repay on its
own (error 1212), and it refuses to cancel while the loan is unhealthy (error 1205).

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

For a smart account you already have, `npm run install-guard` adds a guarded bot key to it,
and `npm run remove-guard` takes a stolen one away and looks for other rules with the same key. Both
ran on the test network on 26 December 2026. The top of
[install-guard.ts](keeper/demo/install-guard.ts) and [remove-guard.ts](keeper/demo/remove-guard.ts)
list what they need.

The bot prints one JSON line per round: the loan's health, what it decided and why. It
simulates each call first, then sends exactly what it simulated. It warns when its rule is about
to end, when it cannot spend its full limit any more, and when its fee money runs low. With
`--once` the exit code is 1 if the loan needs help that the bot cannot give.

Stellar wipes the test network a few times a year. If that has happened, `npm run demo` sets
everything up again, with new addresses. `npm run keep-live` keeps the contracts from being archived.

## What is proven, and what is not

| Claim | Status | Check it |
|---|---|---|
| The guard's rules | 23 tests, one of them against a second implementation | `cargo test -p blend-guard` |
| Rescues and attacks: our built contract files against Blend's mainnet code | 52 tests. Two of them play the testnet demo, with the same contracts, order and amounts | `cargo test -p harness --test all` |
| 600 random signed calls: 282 went through, the guard refused 216, Blend or a token refused 102. No value left the account, and no loan was left unhealthy | 1 of these tests | same |
| The bot's decisions, signatures and recovery from network faults | 149 tests. The signature bytes match ones the Stellar host accepted | `cd keeper && npm test` |
| Runs on the public test network | since 26 December 2026: 7 transactions and 10 contracts in [testnet.json](deployments/testnet.json) | `cd keeper && npm run verify`. `npm run demo` deploys everything again |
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

**Every call that changes the loan must also leave it healthy.** The guard cannot simply ask
Blend, because Stellar lets no contract be called while it is still running. And Blend does not
check a loan after a repayment or after added collateral, but it does after a withdrawal and after
a cancelled liquidation. So the guard wants one of these at the end of the call: cancel the
liquidation, or withdraw one unit of collateral, a ten-millionth of a token, back into your own
account. If the loan is not healthy at that point, Blend refuses the whole call.

- **`contracts/blend-guard`** is the policy, about 320 lines with comments. `rules.rs` holds the
  decision as plain functions without storage or signatures.
- **`contracts/warden-account`** is a thin contract around OpenZeppelin's unchanged library,
  `stellar-accounts` 0.8.0, so the tests and the demo have an account to use. The policy is
  written for any account built on that version. This is the one it is tested with, not
  OpenZeppelin's own published account.
- **`contracts/demo-oracle`** is a price feed set by hand, only for tests and demo.
- **`keeper`** is the bot. `plan.ts` decides, without network or key. `keeper/web` is the
  page and `keeper/demo` the test network scripts. Both use the bot's own code.
- **`tests/harness`** deploys all of Blend v2 on the Stellar test host.
- **`wasm`** holds Blend's published contract files and our own built ones, with checksums.

## Who it is for

Wallets that give people OpenZeppelin smart accounts on Stellar. The first of them that offers a
loan will want a bot to watch it, and will have to give that bot a key. The plain rule is the
wrong one to hand out.

**Nobody can use it today, and we counted to be sure.** In the week to 24 December 2026, on the
main network ([full result](keeper/research/result-2026-12-24.txt)):

- 43 accounts borrowed, repaid or added collateral in Blend's pool "Fixed v2.1". None was a
  smart account. An ordinary account cannot use policies, so its owner would first have to
  move the loan.
- 285 OpenZeppelin smart accounts changed their rules or signers. None had a loan in the three
  Blend pools we looked at. We know that 7 of them run OpenZeppelin's v0.8.0 account. Some of
  the others may too.
- Three loans were liquidated, for $5.17, $3.03 and $2.08 of debt.
- On 24 December the pool was owed $12.5 million. One ordinary account owed all but about
  $170,000 of it.

Count again: `cd keeper && node research/borrowers.ts`, then `node research/smart-accounts.ts`

## What is new here

Other projects protect Blend loans too. With [Leash](https://github.com/scottof/leash) and
[Aegis](https://github.com/societyhatematt/aegis), the loan belongs to the project's own
contract. That has a real advantage: such a contract can measure the loan's health before it
acts. Leash refuses to touch a healthy loan, and it has limits per period. A policy cannot
measure that, so with BlendWarden a stolen key can still move your spare tokens into a healthy
loan, up to the allowance. [policyci](https://github.com/neweraXX/policyci) has a policy for
standard OpenZeppelin smart accounts, as we do. It checks the function, the receiver and the
kind of request.

What BlendWarden adds:

- **The loan stays where it is**, in the owner's own smart account. The owner signs once for the
  rule and once for each token the pool may take. One signature takes the rule away.
- **Blend itself confirms every rescue**, through the closing request. No second formula for the
  loan's health has to agree with Blend's.
- **It can stop a liquidation that is already running**, by repaying and cancelling in one call.

We found no other policy made for saving a loan.

## Limits

- The account needs spare tokens. The bot cannot rescue a loan with nothing.
- There are no partial rescues. A call that would leave the loan unhealthy fails as a whole.
- Limits are per call. The total ceiling is the token allowance you give the pool. The
  scripts set it to one full call, so a rescue that uses it up has to be topped up by you.
- In our scripts the rule and the allowance end after 1,000,000 ledgers, about two months.
- A loan with less collateral than the pool's minimum, $5 on the three mainnet pools we
  read on 24 December, can only be paid off or topped up.
- On a pool that is "on ice", Blend blocks a rescue once an auction is open, so the bot has
  to act early.

[docs/ERRORS.md](docs/ERRORS.md) explains the refusals you can run into.

## Licence

Apache-2.0. The Blend files in `wasm/` come from `blend-contract-sdk` 2.25.0 (MIT,
[licence](wasm/LICENSE-blend-contract-sdk)).
