//! The promise as two properties. No call the guard lets through lowers what the account holds of any
//! token, apart from rounding. What it holds is its wallet, plus what it lent to the pool, minus
//! what it owes. And no such call that changes the loan leaves it unhealthy.

use blend_guard::GuardError;
use harness::pool::{self, PoolError};
use soroban_sdk::Address;

use crate::{refusal::Refusal, world::*};

const CALLS_PER_WORLD: usize = 24;
/// Blend rounds each request in its own favour. In units of the seventh decimal.
const ROUNDING: i128 = 5;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn pick<T: Copy>(&mut self, items: &[T]) -> T {
        items[(self.next() % items.len() as u64) as usize]
    }

    fn one_in(&mut self, n: u64) -> bool {
        self.next().is_multiple_of(n)
    }
}

#[derive(Debug, Default)]
struct Counts {
    price_changes: usize,
    auctions_opened: usize,
    calls: usize,
    went_through: usize,
    of_these_claims: usize,
    of_these_closed_by_a_withdrawal: usize,
    of_these_closed_by_a_cancel: usize,
    refused_by_the_guard: usize,
    of_these_without_a_closing_request: usize,
    refused_by_blend_or_a_token: usize,
    of_these_because_the_loan_would_be_unhealthy: usize,
    largest_rounding_loss: i128,
    /// Calls that lowered the account's holdings or paid the thief.
    thefts: usize,
    /// Calls that changed the loan and left it unhealthy, with a debt.
    left_unhealthy: usize,
}

/// What others do between two calls. The price moves, time passes, and whenever Blend allows it
/// somebody puts the loan up for auction.
fn let_the_world_move(w: &World, rng: &mut Rng, counts: &mut Counts) {
    if rng.one_in(2) {
        w.set_xlm_price(rng.pick(&[0_0600000, 0_0850000, 0_0950000, 0_1050000, 0_1200000, 0_2000000]));
        counts.price_changes += 1;
    }
    w.pass_ledgers(rng.pick(&[1, 20, 300]));
    if !w.has_auction() && [100, 70, 50, 30].iter().any(|percent| w.open_auction(&w.account, *percent)) {
        counts.auctions_opened += 1;
    }
}

/// Where the money would go, and the requests. No requests stands for a claim of the rewards.
type Call = (Address, std::vec::Vec<pool::Request>);

/// Of ten calls a keeper would send seven, a thief two, and one can be anything. The keeper ends his
/// calls with the closing request that fits, except for one in eight.
fn random_call(w: &World, rng: &mut Rng) -> Call {
    let (account, thief) = (w.account.clone(), w.thief.clone());
    let amounts = [1, 3, ONE, 7 * ONE, 60 * ONE, 150 * ONE];
    let count = 1 + rng.next() % 3;
    match rng.next() % 10 {
        0 => {
            let anything = |_| {
                let address = rng.pick(&[&w.usdc, &w.xlm, &w.blnd, &w.account, &w.thief]);
                request((rng.next() % 10) as u32, address, rng.pick(&[0, 1, ONE, 20 * ONE, USDC_CAP + 1]))
            };
            (account, (0..count).map(anything).collect())
        }
        1 => (thief, std::vec![]),
        2 => {
            let (request_type, token) = rng.pick(&[(WITHDRAW_COLLATERAL, &w.xlm), (BORROW, &w.usdc)]);
            (thief, std::vec![request(request_type, token, rng.pick(&amounts))])
        }
        3 => (account, std::vec![]),
        _ => {
            let help = |_| {
                let (request_type, token) = rng.pick(&[(REPAY, &w.usdc), (SUPPLY_COLLATERAL, &w.xlm)]);
                request(request_type, token, rng.pick(&amounts))
            };
            let mut requests: std::vec::Vec<_> = (0..count).map(help).collect();
            match (rng.one_in(8), w.has_auction()) {
                (true, _) => (),
                (_, true) => requests.push(request(CANCEL_AUCTION, &w.account, 0)),
                (_, false) => requests.push(w.closing()),
            }
            (account, requests)
        }
    }
}

fn send_and_check(w: &World, (to, requests): Call, counts: &mut Counts) {
    let (before, thief_before) = (w.holdings(), w.wallet(&w.thief));
    let result = if requests.is_empty() { w.keeper_claim(&to) } else { w.keeper_submit_to(&to, &requests) };
    let lost = before.into_iter().zip(w.holdings()).map(|(before, after)| before - after).max().unwrap();

    if lost > ROUNDING || w.wallet(&w.thief) != thief_before {
        println!("theft: the account lost {lost}, requests {requests:?}");
        counts.thefts += 1;
    } else {
        counts.largest_rounding_loss = counts.largest_rounding_loss.max(lost);
    }
    counts.calls += 1;
    match result {
        Ok(()) => {
            counts.went_through += 1;
            match requests.last().map(|closing| closing.request_type) {
                None => counts.of_these_claims += 1,
                Some(WITHDRAW_COLLATERAL) => counts.of_these_closed_by_a_withdrawal += 1,
                Some(CANCEL_AUCTION) => counts.of_these_closed_by_a_cancel += 1,
                Some(_) => (),
            }
            counts.left_unhealthy += usize::from(!requests.is_empty() && w.position().1 > 0 && w.health() < ONE);
        }
        Err(Refusal::Guard(code)) => {
            counts.refused_by_the_guard += 1;
            counts.of_these_without_a_closing_request += usize::from(code == GuardError::NoHealthCheck);
        }
        Err(refusal @ (Refusal::Blend(_) | Refusal::Host(_))) => {
            counts.refused_by_blend_or_a_token += 1;
            counts.of_these_because_the_loan_would_be_unhealthy +=
                usize::from(refusal == Refusal::Blend(PoolError::InvalidHf));
        }
        Err(Refusal::Account(error)) => panic!("{error:?}: the rule covers all these calls"),
    }
}

fn random_calls(rule: Rule, worlds: usize) -> Counts {
    let mut rng = Rng(0x57E1_1A12_2026_1223);
    let mut counts = Counts::default();
    for _ in 0..worlds {
        let w = World::new(rule);
        w.e.cost_estimate().budget().reset_unlimited();
        w.accrue_emissions();
        for token in [&w.usdc, &w.xlm] {
            w.owner_allows(token, w.balance(token, &w.account));
        }
        for _ in 0..CALLS_PER_WORLD {
            let_the_world_move(&w, &mut rng, &mut counts);
            send_and_check(&w, random_call(&w, &mut rng), &mut counts);
        }
    }
    counts
}

#[test]
fn no_random_call_lowers_what_the_account_holds_or_leaves_the_loan_unhealthy() {
    let counts = random_calls(Rule::Guarded, 25);
    println!("random calls signed with the keeper key: {counts:#?}");
    assert_eq!((counts.thefts, counts.left_unhealthy), (0, 0));
    assert!(counts.of_these_closed_by_a_withdrawal > 50 && counts.of_these_closed_by_a_cancel > 20);
}

/// Control: the test above can fail. Without the guard some calls of the same kind do both.
#[test]
fn without_the_guard_some_random_calls_do_harm() {
    let counts = random_calls(Rule::Unguarded, 6);
    println!(
        "without the guard, {} of {} random calls are thefts and {} leave the loan unhealthy",
        counts.thefts, counts.calls, counts.left_unhealthy
    );
    assert!(counts.thefts > 0 && counts.left_unhealthy > 0);
}
