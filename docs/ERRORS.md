# Error codes

The guard checks a call in this order and stops at the first failure, so a refused
transaction names the rule it broke.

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
| 4209 | `TypeNotAllowed` | a request is not "add collateral", "repay" or "cancel auction" |
| 4210 | `ReserveNotAllowed` | the token has no limit, so it is not allowed |
| 4211 | `AmountOutOfRange` | the amount is not positive, or the call's total for that token is over its limit |
| 4212 | `BadCancel` | the cancel is not the last step, carries an amount, or names another account |
| 4213 | `InvalidParams` | the limits themselves are not valid when saved |

Blend's own codes that the keeper explains: 1205 (the loan would still be
unhealthy), 1206 (this pool status does not allow it), 1212 (a liquidation auction
is in progress).
