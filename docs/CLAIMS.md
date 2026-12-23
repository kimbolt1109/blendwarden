# Claims and how to check them

Harness tests run Blend v2's published contract files (`wasm/SHA256SUMS`) on the
Stellar test host with real signatures. Prices come from `demo-oracle`.

| # | Claim | Test |
|---|---|---|
| 1 | Without the guard, a keeper key can take the collateral | `attacks::a0_…` |
| 2 | With it, the same call is refused | `attacks::a1_…` |
| 3 | The keeper can only repay, add collateral, cancel the owner's own auction, and claim to the account | `attacks::a2_…` to `a14_…`, `rescue::p1_…`, `p2_…`, `p4_…` |
| 4 | A repay alone fails during an auction; repay plus cancel in one call works | `rescue::p2_…` |
| 5 | On an "on ice" pool only an early repay works | `rescue::p3_…` |
| 6 | Unsigned, forged, replayed and altered calls fail | `attacks::a15_…`, `a16_…` |
| 7 | The owner can change limits and remove the keeper; the keeper can do neither | `attacks::a9_…`, `a10_…` |
| 8 | Whatever the guard lets through, no value leaves the account, apart from a few units in the seventh decimal that Blend rounds in its own favour | `conservation::…`: 480 random calls, fixed seed |
| 9 | The rules agree with a second, separately written version | `blend-guard`, `random_request_lists_agree_with_the_second_implementation` |
| 10 | The TypeScript keeper signs exactly the bytes the host accepted | `keeper/test/authorize.test.ts` |
| 11 | The keeper stays within balance, allowance and limits, and never makes a loan worse | `keeper/test`: 20,000 random loans |

## Not claimed

- That this has run on testnet or mainnet. When the testnet demo has run, its
  transactions will be in `deployments/testnet.json`, and `npm run verify` will look
  each one up.
- That it is audited or safe for real money.
- That it can rescue every loan. It needs spare tokens, an allowance and a keeper
  that is awake.
- That Blend accepts every call the guard lets through. The pool has its own rules.
