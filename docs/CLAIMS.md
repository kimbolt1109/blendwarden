# Claims and how to check them

Harness tests run Blend v2's published contract files (`wasm/SHA256SUMS`) and our own
built ones on the Stellar test host, with real signatures. Prices come from `demo-oracle`.

```sh
cargo test -p blend-guard -- --nocapture
cargo test -p harness --test all -- --nocapture
cd keeper && npm ci && npm test
```

To run one harness test, put its name at the end, for example
`cargo test -p harness --test all p2_ -- --nocapture`.

`wasm/pool.wasm` is the code that Blend's mainnet pools run. On 24 December 2026 it was
the same, byte for byte, as the code of "Fixed (V2)", "Fixed v2.1" and "YieldBlox (V2)".
To check "Fixed v2.1" yourself:

```sh
stellar contract fetch --id CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO \
  --rpc-url https://mainnet.sorobanrpc.com \
  --network-passphrase "Public Global Stellar Network ; September 2015" \
  --out-file mainnet-pool.wasm
sha256sum mainnet-pool.wasm wasm/pool.wasm
```

## What the keeper's key can do for the loan

The bot does 1, 2, 3, 4 and 7. The guard also lets the key do 5 and 6, which this bot leaves out.

Every rescue ends with a closing request, which makes Blend check the health of the loan.
[THREAT_MODEL.md](THREAT_MODEL.md) explains why.

| # | Claim | Test |
|---|---|---|
| 1 | It rescues a loan early. XLM falls from $0.120 to $0.105, the keeper repays 110 USDC, and health goes 1.221, 1.069, 1.268 | `rescue::p1_repays_before_the_loan_can_be_liquidated` |
| 2 | It adds collateral | `rescue::p1_adds_collateral_too` |
| 3 | It stops a liquidation. With an auction open, a repay alone fails (1212) and a cancel alone fails (1205). Repaying 150 USDC and cancelling in one call takes health from 0.967 to 1.231 | `rescue::p2_repays_and_cancels_a_running_liquidation_in_one_call` |
| 4 | On a pool that is on ice or frozen only an early repay works | `rescue::p3_on_an_on_ice_or_frozen_pool_only_an_early_repay_works` |
| 5 | It collects the BLND rewards, to the account and nowhere else | `rescue::p4_claims_emissions_to_the_account_and_nowhere_else` |
| 6 | It still has a way when the collateral token is lent out to the last unit: add some of it first, withdraw the one unit from another collateral token, or cancel an open auction | `rescue::p5_when_all_of_the_collateral_token_is_lent_out` |
| 7 | It pays off a small rest of the debt completely, even in a crash. It offers 300 USDC, and Blend takes the 250 that are owed | `rescue::p6_pays_a_small_rest_of_the_debt_completely` |

## What a thief with the keeper's key can do

| # | Claim | Test |
|---|---|---|
| 8 | Without the guard a careful thief gets 5,822 XLM, worth $699: 53.2% of the collateral, and 500 XLM from the wallet | `attacks::a0_without_the_guard_a_careful_thief_takes_about_half_of_the_collateral` |
| 9 | The guard itself refuses these: withdraw, borrow, flash loan, plain `submit`, a refund or rewards sent elsewhere, lending, filling auctions, a token not listed for the action, more than the limit, a cancel in another form, a closing request that is missing, doubled, moved or too large, a payment into the thief's own loan. The same signed calls go through under a plain rule. Blend refuses three more kinds on its own as well: an amount of zero, a negative amount, a token the pool does not know | `attacks::a1_` to `a4_`, `a6_` to `a8_`, `a11_` to `a14_`, `a18_`, `a20_` |
| 10 | The guard refuses a call that nobody signed. A policy that forgets to check lets it through | `attacks::a15_send_a_call_nobody_signed` |
| 11 | Other attempts never reach the guard, because the account or the network refuses them first: moving tokens directly, changing limits or rules, foreign, replayed and altered signatures, an expired rule | `attacks::a5_`, `a9_`, `a10_`, `a15_sign_with_another_key`, `a16_`, `a17_` |
| 12 | One signature of the owner adds the guarded rule, and one takes it away. The allowance for each token needs one more | `attacks::the_owner_installs_the_guard_with_one_real_signature`, `a10_` |
| 13 | A closing request sent alone is allowed and harmless: 100 of them moved 0.00001 XLM from the loan into the account's own wallet | `attacks::a19_send_nothing_but_the_closing_request` |
| 14 | In a price crash, pushing the owner's tokens into the lost loan brings a thief up to $162.75 under a plain rule (XLM at $0.05) and costs the owner $275.00. With BlendWarden, Blend refuses the same push with 1205 and nothing moves | `crash::a_push_into_a_crashed_loan_is_refused` |
| 15 | USDC as collateral would bring him $190.97 at $0.05 and $136.50 at $0.04. The guard refuses it | `crash::adding_usdc_as_collateral_in_a_crash_is_refused` |
| 16 | **What is left:** he can push while the loan is healthy, before a crash. Then he gains up to $162.75 (XLM to $0.05, owner loses $275.00) or $98.00 (to $0.04, owner loses $320.00) | `crash::tokens_pushed_before_a_crash_to_5_cents`, `crash::tokens_pushed_before_a_crash_to_4_cents` |
| 17 | **What is left:** late in a slide, at 5.35 cents, a push of 300 USDC and 500 XLM makes the loan healthy again and is accepted. One percent lower he gains $63.68 and the owner loses $234.04 | `crash::tokens_pushed_at_the_last_moment_of_a_slide` |
| 18 | A smaller limit per call prevents 17: at $0.07, where the loan is worth its debt, Blend accepts 500 XLM with 177 USDC and refuses less | `crash::a_quarter_of_the_debt_cannot_make_a_lost_loan_healthy` |
| 19 | The most that can be pushed is the allowance, here 300 USDC and 500 XLM | `crash::repeated_pushes_stop_at_the_allowance` |
| 20 | If a guarded rule lists two keys, either one is enough | `attacks::either_of_two_keys_on_a_guarded_rule_is_enough` |

## What holds for any call

| # | Claim | Test |
|---|---|---|
| 21 | No call the guard lets through lowers what the account holds of any token, apart from rounding. That is its wallet, plus what it lent, minus what it owes. And none that changes the loan leaves it unhealthy. Checked with 600 random calls while the price changed 311 times and 37 auctions opened. 282 went through: 72 claims, 176 closed by the one-unit withdrawal and 34 by a cancel. The guard refused 216, of which 70 had no closing request. Blend or a token refused 102, of which 48 would have left the loan unhealthy. The largest rounding loss was 2 units of the seventh decimal | `conservation::no_random_call_lowers_what_the_account_holds_or_leaves_the_loan_unhealthy` |
| 22 | That test can fail: without the guard, 11 of 144 random calls are thefts and 1 leaves the loan unhealthy | `conservation::without_the_guard_some_random_calls_do_harm` |
| 23 | The rules agree with a second, separately written version on 20,000 random request lists: 2,788 accepted, 17,212 refused, no difference | `blend-guard`: `random_request_lists_agree_with_the_second_implementation` |
| 24 | A policy cannot ask the pool about the loan. That is why the guard makes Blend check | `blend_facts::a_policy_cannot_ask_the_pool_about_the_loan` |
| 25 | A healthy loan with less collateral than the pool's minimum can only be paid off or topped up. Blend refuses the closing request (1224) | `blend_facts::a_loan_below_the_pools_least_collateral_must_be_paid_off_or_topped_up` |

On 24 December 2026 that minimum was $5 on all three mainnet pools named above. This looks
it up, and sends no transaction. `min_collateral` has seven decimals:

```sh
stellar contract invoke --id CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO \
  --rpc-url https://mainnet.sorobanrpc.com \
  --network-passphrase "Public Global Stellar Network ; September 2015" \
  --source-account GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  --send=no -- get_config
```

## The keeper's own code

| # | Claim | Test |
|---|---|---|
| 26 | The TypeScript keeper signs exactly the bytes that the Stellar host accepted | `keeper/test/authorize.test.ts`, `vector::the_pool_accepts_the_entries_the_typescript_keeper_must_build` |
| 27 | The keeper stays within balance, allowance and limits, and always ends its call with a closing request | `keeper/test/plan.test.ts`: 20,000 random loans |
| 28 | It does not pass for a bot that could help when it cannot: it warns before its rule, allowance or fee money runs out. `--once` ends with exit code 1 when the loan needs help that the bot cannot give, and when the rule has ended | `keeper/test/ready.test.ts`, `keeper/test/start.test.ts` |
| 29 | A server that is a ledger behind does not stop the demo, and none of the faults we tried makes a call land twice | `keeper/test/send.test.ts` |
| 30 | The demo's deployment and both of its loans, with the same amounts and in the same order, work with Blend's mainnet code and stay within the network's limits on resources | `demo_run::the_first_loan_of_the_demo`, `demo_run::the_second_loan_of_the_demo` |
| 31 | `npm run remove-guard` names the account's other rules that still have the same key, and says so if it could not look | `keeper/test/demo.test.ts` |

## Not claimed

- That this has run on testnet or mainnet. When the testnet demo has run, its
  transactions will be in `deployments/testnet.json`, and `npm run verify` will look
  each one up.
- That it is audited or safe for real money.
- That a stolen key does no harm. See 16 to 19.
- That it can rescue every loan. It needs spare tokens, an allowance and a keeper
  that is awake. And one call has to be enough to make the loan healthy.
- That Blend accepts every call the guard lets through. The pool has its own rules.
