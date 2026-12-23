# Threat model

**What is protected:** the collateral, wallet balance and debt of one OpenZeppelin
smart account that borrows from one Blend v2 pool.

**Who attacks:** someone who has copied the keeper's secret key. A keeper key sits
on a server that is always online, so we treat losing it as normal.

## What a stolen keeper key cannot do

Each line has a test in `tests/harness/tests/all/attacks.rs` that signs the call
with the real keeper key and runs it against Blend's mainnet contract code.

| Attempt | Test |
|---|---|
| Withdraw collateral, to the thief or to the account | A1 |
| Borrow, or use any other Blend request type | A2, A7, A8 |
| Take a flash loan | A3 |
| Use Blend's plain `submit`, which pulls tokens with a transfer | A4 |
| Transfer or approve the account's tokens | A5 |
| Overpay the debt so that the refund goes to the thief | A6 |
| Raise its own limits | A9 |
| Add rules to the account, or remove its own | A10 |
| Use a token the owner did not list, or go over a limit, even split in two | A12, A13 |
| Misuse the cancel request | A14 |
| Send without a signature, or with a forged one | A15 |
| Replay a signature, or change the amount under it | A16 |
| Go on after the rule has expired | A17 |

A0 is the control: the same key and the same signature empty an account whose rule
has no guard.

## What a stolen keeper key can still do

- **Move your spare tokens into your own loan at a bad moment.** The limit is per
  call, and calls can be repeated. The real ceiling is the token allowance the owner
  gives the pool. The value stays in the owner's position, but as collateral or as
  paid-off debt instead of cash.
- **Claim your BLND rewards for you,** if claiming is on. They go to the account.
- **Do nothing.** A thief who also stops the real keeper leaves the loan unwatched.

The owner ends all of this with one signature that removes the rule (A10).

## What we trust

- The Stellar network, Blend v2 and OpenZeppelin's `stellar-accounts` 0.8.0.
- The owner's own key. Whoever holds it controls the account.
- The pool's price oracle. The guard never reads prices. The keeper does, so a wrong
  price can make it act early or late, within the same limits.

## Known gaps

- **Unaudited.** The keeper refuses to send anything on mainnet.
- The guard does not check the loan's health after the call. It relies on repaying
  and adding collateral never making a loan worse.
- Once an auction is open on a pool that is "on ice", Blend refuses both the repay
  and the cancel. The keeper has to act before that (test P3).
- The rescue needs spare tokens in the account and an allowance for the pool.
