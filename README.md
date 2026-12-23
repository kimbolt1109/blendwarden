# BlendWarden

**A bot key that can save your Blend loan, and cannot take your money.**

If you borrow on [Blend](https://blend.capital) and prices fall, your loan can be
liquidated in minutes, day or night. A bot can watch it for you, but the bot needs a
key. With a normal smart account rule, that key can call *every* function of the
pool, including "withdraw all my collateral and send it to someone else".

BlendWarden is a policy contract for OpenZeppelin smart accounts on Stellar. It opens
each Blend call, reads the list of requests inside, and lets the key do three things:

1. repay your debt from your own account,
2. add your own tokens as collateral,
3. cancel a liquidation that has already started, as the last step of a rescue.

(It can also collect your BLND rewards into your account, if you allow that.)
Everything else is refused on chain, whoever holds the key.

The [web page](keeper/web) opens a loan on the test network with keys made in your
browser, then lets you try to rob yourself: `cd keeper && npm ci && npm run web`.

## See it work

```sh
cargo test -p harness --test all -- --nocapture
```

This runs Blend v2's mainnet contract code with real signatures. Two results:

| | What happens | Loan health |
|---|---|---|
| **Early rescue** (P1) | XLM falls from $0.120 to $0.105. The keeper repays 110 USDC. | 1.221 → 1.069 → **1.268** |
| **Late rescue** (P2) | XLM falls to $0.095 and a liquidation auction opens. The keeper repays 150 USDC and cancels the auction in one call. | 0.967 → **1.231** |

Below 1.0 a loan can be liquidated.

The late rescue has to be a single call. Once an auction is open, Blend refuses a
repay on its own (error 1212), and it refuses to cancel while the loan is unhealthy.

The same test file then plays the thief. It takes the keeper's real key and tries to
withdraw, borrow, flash-loan, transfer, overpay with the refund going elsewhere,
raise its limits, replay a signature and more. All of it is refused. Without the
policy, the same key and signature walk away with the collateral.

## What is proven, and what is not

| Claim | Status | Check it |
|---|---|---|
| The policy's rules | 19 tests, one of them against a second implementation | `cargo test -p blend-guard` |
| Rescues and attacks: our built contract files against Blend's mainnet code | 25 tests | `cargo test -p harness --test all` |
| 480 random signed keeper calls: 289 went through, 191 were refused, no value left the account | 1 test | same |
| The keeper's decisions and signatures | 13 tests; the signature bytes match ones the Stellar host accepted | `cd keeper && npm test` |
| Runs on public testnet | **not deployed yet**, so the page's challenge is empty until then | `cd keeper && npm run demo` |
| Security audit | **none** | The keeper refuses to send on mainnet |

[docs/CLAIMS.md](docs/CLAIMS.md) links every claim to its test.

## Run the keeper

Node 22.18 or newer.

```sh
cd keeper
npm ci
cp .env.example .env      # fill in the pool, account, guard and rule
node --env-file=.env src/main.ts --dry-run
```

It prints one JSON line per round: the loan's health, what it decided and why. Without
`--dry-run` it simulates the call, then sends exactly what it simulated.

## How it works

```
keeper (your server)                    Stellar
────────────────────                    ──────────────────────────────────────────
read the loan, price, limits
decide: repay 150 USDC + cancel   ───►  Blend pool: submit_with_allowance(...)
sign with the keeper key                  └─ asks your smart account: is this allowed?
                                              └─ rule "BlendWarden": right key? not expired?
                                                  └─ guard: reads every request in the list
```

- **`contracts/blend-guard`** is the policy: about 300 lines with comments. `rules.rs` holds the
  decision as plain functions without storage or signatures.
- **`contracts/warden-account`** is OpenZeppelin's smart account, unchanged, so the
  tests and the demo have one to use. The policy is written for any account built on
  `stellar-accounts` 0.8.0; this is the one it is tested with.
- **`contracts/demo-oracle`** is a price feed set by hand, only for tests and demo.
- **`keeper`** is the bot. `plan.ts` decides, without network or key. `keeper/web` is the
  page and `keeper/demo` the testnet script; both use the bot's own signing code.
- **`tests/harness`** deploys all of Blend v2 on the Stellar test host.
- **`wasm`** holds Blend's published contract files and our own built ones, with checksums.

## Who it is for

- People who borrow on Blend from a smart account and want a bot to watch the loan.
- Wallets built on smart accounts that want to offer this.
- Teams that give an AI agent a key and need a hard limit on what it can do.

On 15 December 2026 the active pool "Fixed v2.1" had about $11.5 million borrowed.
Ordinary Stellar accounts cannot use policies. Those borrowers would have to move
their loan to a smart account first.

## Limits

- The account needs spare USDC or XLM. The keeper cannot rescue a loan with nothing.
- Limits are per call. The total ceiling is the token allowance you give the pool.
- On a pool that is "on ice", Blend blocks a rescue once an auction is open, so the
  keeper must act early.
- The guard does not re-check the loan's health after the call.

[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) says what a stolen key can still do.
[docs/ERRORS.md](docs/ERRORS.md) explains every refusal.

## Licence

Apache-2.0. The Blend files in `wasm/` come from `blend-contract-sdk` 2.25.0 (MIT,
[licence](wasm/LICENSE-blend-contract-sdk)).
