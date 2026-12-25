# Threat model

**What is protected:** the collateral, the wallet and the debt of one OpenZeppelin
smart account that borrows from one Blend v2 pool.

**Who attacks:** someone who has copied the keeper's secret key. That key sits on a
server that is always online, so we treat losing it as normal.

**In short:** the guard lets no call through that pays anyone but the account. It also
makes Blend refuse every repayment, top-up or cancel that leaves the loan unhealthy. A
thief can still move the account's spare tokens into its own loan while the loan is
healthy, or when the tokens make it healthy. If the price falls after that, part of them
can be lost, and part can end up with the thief. The most this can cost is the token
allowance that the owner gave the pool. In the tests and the demo that is 300 USDC and
500 XLM.

## The closing request

A loan that is worth less than its debt goes to auction, and whoever buys it gets what
is inside. So a thief could repay with the owner's USDC, make a lost loan just worth
buying, and buy it himself. Repaying is what the key is for. A guard that only reads the
list of requests has no reason to refuse.

The guard cannot ask Blend whether the loan is healthy, because Blend is already in the
middle of the call, and Stellar lets no contract be called while it is still running
(`blend_facts::a_policy_cannot_ask_the_pool_about_the_loan`). So it makes Blend answer.
Every call has to end with one of two requests:

- withdraw one unit of collateral, a ten-millionth of a token, to the account itself, or
- cancel the account's own liquidation auction.

After either of these Blend checks the health of the loan. If a debt is left and the loan
is not healthy, Blend refuses the whole call with code 1205, and nothing moves. A repay or
a top-up alone never makes Blend check.

`tests/harness/tests/all/crash.rs` plays the theft through. The thief pushes tokens into
the loan, opens the auction, buys the loan 240 ledgers (about 20 minutes) later and cashes
in. The collateral is 10,000 XLM, the debt is 700 USDC:

| XLM at | He pushes | Plain rule: he gains | Plain rule: the owner loses | With BlendWarden |
|---|---|---|---|---|
| $0.05 | nothing | -$63.50 | $0 | |
| $0.05 | 300 USDC repaid | +$104.33 | $300.00 | refused, 1205 |
| $0.05 | 250 USDC repaid and 500 XLM | +$162.75 | $275.00 | refused, 1205 |
| $0.05 | 300 USDC as collateral | +$190.97 | $300.00 | refused, 4210 |
| $0.04 | nothing | -$163.50 | $0 | |
| $0.04 | 300 USDC repaid | +$78.00 | $300.00 | refused, 1205 |
| $0.04 | 300 USDC repaid and 500 XLM | +$98.00 | $320.00 | refused, 1205 |
| $0.04 | 300 USDC as collateral | +$136.50 | $300.00 | refused, 4210 |

A minus means that buying the loan costs him more than it brings. The guard itself refuses
USDC as collateral, because each token has one job and USDC is listed for repaying only.

The price of this rule: a rescue that is too small to make the loan healthy fails as a
whole. There are no partial rescues.

## What the thief can try

Each line is a test in `tests/harness/tests/all/attacks.rs`. It signs the call with the
real keeper key and sends it to Blend's mainnet contract code, once under a plain rule
and once under a rule with the guard. "Works" means that the same call went through
under the plain rule, so nothing but the guard stops it. The test also checks who
refused the call, and with which [code](ERRORS.md).

| | Attempt | Plain rule | With the guard |
|---|---|---|---|
| A0 | Take all that Blend gives out | the thief gets 5,822 XLM, worth $699 | see A1 to A4 |
| A1 | Withdraw collateral, to himself or to the account | works | refused, 4206 and 4209 |
| A2 | Borrow more, to himself or to the account | works | refused, 4206 and 4209 |
| A3 | Take a flash loan and keep it | works | refused, 4204 |
| A4 | Use Blend's plain `submit` function | works | refused, 4204 |
| A5 | Transfer or approve the tokens directly | the account refuses, 3002 | the same |
| A6 | Overpay the debt and collect the refund | works | refused, 4206 and 4204 |
| A7 | Lend tokens, or take lent ones back | works | refused, 4209 and 4206 |
| A8 | Make the account fill an auction and take over other people's debt | works | refused, 4209 |
| A9 | Raise its own limits | there are none | the account refuses, 3002 |
| A10 | Add a rule to the account, or remove its own | the account refuses, 3002 | the same |
| A11 | Send the BLND rewards to himself | works | refused, 4206 |
| A12 | Use a token for something it is not listed for | works | refused, 4210 |
| A13 | Go over a limit, even split in two, or send too many requests | works | refused, 4211 and 4208 |
| A14 | Send the cancel request in another form or place | works, does no harm | refused, 4212 and 4209 |
| A15 | Send a call that nobody signed | works if a policy forgets to check | refused, 4202 |
| A15 | Sign with another key | the network or the account refuses | the same |
| A16 | Replay a signature, or change the amount under it | the network refuses | the same |
| A17 | Go on after the rule has expired | the account refuses, 3002 | the same |
| A18 | Leave out the closing request | works | refused, 4214 |
| A18 | Withdraw 2 units or 500 XLM with it, move it to the middle, or send it twice | works | refused, 4209 |
| A18 | Send its one unit to himself | works | refused, 4206 |
| A19 | Send nothing but the closing request | works | allowed. 100 of these calls moved 0.00001 XLM from the loan into the account's own wallet |
| A20 | Make the account pay into the thief's own loan | works. One call takes the whole allowance | refused, 4206 |

A0 is a careful thief. He first repays 300 USDC with the account's own money, because
that frees more collateral, and then withdraws until Blend refuses. He gets 53.2% of the
collateral and the 500 XLM that the wallet had released. What is left of the loan is at
health 1.00001, one small price move away from liquidation.

## What a stolen key can still do

**Push your spare tokens into your own loan while Blend calls it healthy.** They are
still yours, as collateral or as paid-off debt, until the price falls. The guard's limits
count per call, and a call can be repeated. The allowance ends it. In
`repeated_pushes_stop_at_the_allowance` the thief goes on until the token contract
refuses, with 300 USDC and 500 XLM moved.

He gains from this in two cases.

*He pushes before a crash.* The loan is healthy at $0.12, he pushes, and then XLM falls in
one step to $0.05 or $0.04. The crash table then plays out as under the plain rule. His
best results are +$162.75 at $0.05, where the owner loses $275.00, and +$98.00 at $0.04,
where the owner loses $320.00. The test tries 14 mixes for each price. The owner never lost
more than what was pushed. For this the thief has to know about the crash before the pool's
price feed shows it, or bet on one.

*He pushes late in a slide.* A large push can make a loan healthy that is already worth
less than its debt, and then Blend says yes. In the test loan 300 USDC and 500 XLM do that
down to an XLM price of 5.35 cents, where $535 of collateral stands against 700 USDC of
debt. If XLM then falls by one more percent, the loan can be liquidated. The thief gains
$63.68, and the owner loses $234.04 of the $326.48 pushed. Without the push, buying that
loan would have cost the thief $33.85.

A smaller limit per call prevents the second case. At $0.07 the test loan is worth exactly
its debt. There Blend accepts 500 XLM together with 177 USDC or more, and refuses less. One
call with a quarter of the debt, 175 USDC, is not enough.

**Smaller things.**

- He can collect your BLND rewards for you, if you allow claiming. They go to your account.
- He can do nothing. If he also stops the real keeper, nobody watches the loan.
- The keeper's own account holds a little XLM for fees. Whoever has the key has that too.

## How to keep the damage small

1. Keep the allowance as small as one rescue needs. It is the ceiling for everything above.
2. Keep the limit for one call small too. For an XLM loan against USDC, stay at a quarter
   of the debt or less, if your rescues fit into that. The two rescues in the tests take 110
   and 150 USDC of a debt of 700. For other tokens the share is different, because Blend
   gives every token its own factors.
3. List the token you owe under `repay` and the token you lent under `collateral`. Do not
   list one token under both. USDC pays the thief more as collateral than as a repayment.
4. Remove older rules that let the keeper's key call the pool without a guard. The guard
   belongs to one rule, not to the account (`one_key_with_a_plain_rule_and_a_guarded_rule`).
5. Put one key on a guarded rule. If it lists two, either one is enough to act, because
   OpenZeppelin's account leaves that question to the policy. Without a policy it asks for
   both (`either_of_two_keys_on_a_guarded_rule_is_enough`).
6. Give the rule an end date (A17). `npm run install-guard` sets one, about two months ahead,
   and the bot warns a week before.
7. If the key may be stolen, remove the rule. One signature with your own key does it (A10):
   `cd keeper && npm run remove-guard`. It also names other rules that have the same key.

## What we trust

- The Stellar network, Blend v2 and OpenZeppelin's `stellar-accounts` 0.8.0. The closing
  request rests on Blend's own health check.
- The owner's own key. Whoever holds it controls the account.
- The pool's price oracle. The guard never reads prices. Blend's health check and the
  keeper do. A wrong price can make the keeper act early or late, and can make Blend
  accept or refuse a push.

## Known gaps

- **Unaudited.** The keeper refuses to send anything on mainnet.
- A rescue needs spare tokens in the account, an allowance for the pool, and enough of both
  to make the loan healthy in one call.
- **Small loans.** Each pool sets a least collateral for a loan. In the test pool it is $1,
  counted after the collateral factor. The three mainnet pools we looked at ask for $5
  ([how to check](CLAIMS.md)). A loan below that is refused with 1224 even if it is healthy.
  Paying off the whole debt still works, and so does adding enough collateral
  (`blend_facts::a_loan_below_the_pools_least_collateral_must_be_paid_off_or_topped_up`).
- **A token that is lent out to the last unit.** Blend then refuses the one-unit withdrawal
  with 1207. The call works if it first adds some of that token, if it withdraws the unit
  from another collateral token, or if it cancels an open auction
  (`rescue::p5_when_all_of_the_collateral_token_is_lent_out`).
- **A pool on ice or frozen.** Once an auction is open there, Blend refuses both the repay
  and the cancel. The keeper has to act before that
  (`rescue::p3_on_an_on_ice_or_frozen_pool_only_an_early_repay_works`).
