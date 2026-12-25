# Error codes

A refused transaction carries a code that says who refused it and why.

## The guard: 4201 to 4214

The guard stops at the first failure. It checks 4201 to 4206 in this order, then the length of the
list (4208). Then it goes through the list from the first request to the last, and checks 4207 and
4209 to 4212 for each. 4214 comes at the very end. 4213 only comes up when limits are saved.

| Code | Name | The guard refused because |
|---|---|---|
| 4201 | `NotInstalled` | this account and rule have no saved limits |
| 4202 | `NoSigner` | nobody signed |
| 4203 | `WrongContract` | the call is not to the one pool this rule covers |
| 4204 | `WrongFunction` | the function is not `submit_with_allowance`, or `claim` when claiming is on |
| 4205 | `WrongArity` | the number of arguments is wrong |
| 4206 | `NotSelf` | the money would come from, or go to, someone other than the account |
| 4207 | `BadRequests` | the request list cannot be read as Blend requests |
| 4208 | `RequestCount` | the list is empty or longer than allowed |
| 4209 | `TypeNotAllowed` | a request is not "add collateral", "repay" or a closing request. A withdrawal of collateral is a closing request only as the last one, with an amount of 1 |
| 4210 | `ReserveNotAllowed` | the token is not listed for this action. A token listed for repaying cannot be added as collateral, and the other way round |
| 4211 | `AmountOutOfRange` | the amount is not positive, or this call uses more of the token for this action than its limit |
| 4212 | `BadCancel` | the cancel is not the last step, carries an amount, or names another account |
| 4213 | `InvalidParams` | the limits themselves are not valid when saved |
| 4214 | `NoHealthCheck` | every request is fine, but the list does not end with a closing request, so Blend would not check the health of the loan |

A closing request is one of these two:

- request type 3, withdraw collateral, with amount 1. It needs a token that the loan holds
  as collateral. The one unit goes back to the account.
- request type 9, cancel the liquidation auction, with amount 0 and the account's address.

[THREAT_MODEL.md](THREAT_MODEL.md) says why the guard asks for one.

Limits are valid (4213) when all of this is true:

- at least one token is listed, for repaying or as collateral, and at most 8 in total,
- every limit is above zero,
- the longest allowed request list is 2 to 8, with the closing request included,
- the rule covers exactly one contract, the pool named in the limits,
- a later change names the same pool.

## The smart account: 3000 to 3018

OpenZeppelin's account checks the rule before it asks the guard. These are the codes a
keeper can run into:

| Code | Name | What it means |
|---|---|---|
| 3000 | `ContextRuleNotFound` | the account has no rule with this number, for example because the owner removed it |
| 3002 | `UnvalidatedContext` | the rule covers another contract, has expired, or has no policy and lacks a signature |
| 3016 | `UnauthorizedSigner` | the key that signed does not belong to the rule |

## Blend: 1200 and up

The guard can say yes and Blend can still say no. Then nothing moves. These are the codes
that a call with a closing request can run into:

| Code | Name | What it means |
|---|---|---|
| 1200 | `BadRequest` | the call cancels an auction, but none is open |
| 1205 | `InvalidHf` | the loan would still be unhealthy after the call. Blend wants a health of at least 1.00001 |
| 1206 | `InvalidPoolStatus` | the pool's status does not allow this |
| 1207 | `InvalidUtilRate` | the token is lent out to the last unit, so not even one unit can be withdrawn |
| 1210 | `InvalidPrice` | the pool's oracle has no price for a token, or only one that is more than a day old |
| 1212 | `AuctionInProgress` | a liquidation auction is open, so only a call that also cancels it can go through |
| 1217 | `InvalidBTokenBurnAmount` | the withdrawal names a token that is not collateral of this loan |
| 1220 | `ExceededSupplyCap` | the pool takes no more of this token as collateral |
| 1223 | `ReserveDisabled` | the pool has closed this token for new collateral |
| 1224 | `MinCollateralNotMet` | the collateral counts for less than the pool's minimum, and a debt is left |

## The token: 9 and 10

Blend collects the tokens itself, so the token's own contract has the last word. These are the
codes of Stellar's built-in token contract, which USDC and XLM use:

| Code | Name | What it means |
|---|---|---|
| 9 | `AllowanceError` | the pool may not take that much. The allowance is used up or has ended |
| 10 | `BalanceError` | the account does not hold that much |
