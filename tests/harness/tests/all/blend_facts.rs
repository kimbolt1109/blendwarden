//! Facts about Blend v2 and the Stellar host that the design relies on, checked against the real code.

use harness::pool::{self, PoolError};
use soroban_sdk::{
    auth::Context,
    contract, contractimpl,
    testutils::{MockAuth, MockAuthInvoke},
    token::TokenClient,
    Address, Env, IntoVal, Map, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

use crate::{refusal::Refusal, world::*};

fn try_with_pool_call_only(w: &World, function: &'static str, amount: i128) -> bool {
    let list = w.list(&[request(REPAY, &w.usdc, amount)]);
    let a = &w.account;
    w.e.mock_auths(&[MockAuth {
        address: a,
        invoke: &MockAuthInvoke {
            contract: &w.pool,
            fn_name: function,
            args: (a.clone(), a.clone(), a.clone(), list.clone()).into_val(&w.e),
            sub_invokes: &[],
        },
    }]);
    match function {
        "submit" => w.pool_client.try_submit(a, a, a, &list).is_ok(),
        _ => w.pool_client.try_submit_with_allowance(a, a, a, &list).is_ok(),
    }
}

#[test]
fn an_allowance_repay_needs_only_the_pool_call_and_stays_within_the_allowance() {
    let w = World::new(Rule::Guarded);
    assert!(!try_with_pool_call_only(&w, "submit", 100 * ONE), "plain submit also needs a token transfer");
    assert!(!try_with_pool_call_only(&w, "submit_with_allowance", USDC_CAP + 1));
    assert!(try_with_pool_call_only(&w, "submit_with_allowance", 100 * ONE));
    assert_eq!(TokenClient::new(&w.e, &w.usdc).allowance(&w.account, &w.pool), USDC_CAP - 100 * ONE);
}

#[test]
fn a_frozen_pool_takes_repayments_but_no_collateral() {
    let w = World::new(Rule::Guarded);
    w.set_status(FROZEN);
    let add = w.keeper_submit_closed(&[request(SUPPLY_COLLATERAL, &w.xlm, ONE)]);
    assert_eq!(add, Err(Refusal::Blend(PoolError::InvalidPoolStatus)));
    assert_eq!(w.keeper_submit_closed(&[request(REPAY, &w.usdc, ONE)]), Ok(()));
}

/// The guard accepts any token here and leaves the rest to Blend.
#[test]
fn a_closing_request_needs_something_to_close() {
    let w = World::new(Rule::Guarded);
    let repay = request(REPAY, &w.usdc, ONE);
    let not_collateral = w.keeper_submit(&[repay.clone(), request(WITHDRAW_COLLATERAL, &w.usdc, 1)]);
    assert_eq!(not_collateral, Err(Refusal::Blend(PoolError::InvalidBTokenBurnAmount)));
    let no_auction = w.keeper_submit(&[repay, request(CANCEL_AUCTION, &w.account, 0)]);
    assert_eq!(no_auction, Err(Refusal::Blend(PoolError::BadRequest)));
}

/// Each pool sets a least collateral for a loan, here 1 dollar after the collateral factor. A loan
/// can sink below it when the price falls. The closing request then fails even if the loan is healthy.
#[test]
fn a_loan_below_the_pools_least_collateral_must_be_paid_off_or_topped_up() {
    let small_loan = |rule: Rule| {
        let w = World::new(rule);
        let shrink = w.list(&[
            request(REPAY, &w.usdc, 699 * ONE + ONE / 2),
            request(WITHDRAW_COLLATERAL, &w.xlm, COLLATERAL - 20 * ONE),
        ]);
        w.unsigned(|| w.pool_client.submit(&w.account, &w.account, &w.account, &shrink));
        w.set_xlm_price(0_0600000);
        w
    };
    let some = |w: &World| request(REPAY, &w.usdc, ONE / 10);
    let w = small_loan(Rule::Guarded);
    println!(
        "20 XLM at $0.06 count for $0.90, health {:.2}. The pool asks for ${:.2}",
        w.health() as f64 / ONE as f64,
        w.pool_client.get_config().min_collateral as f64 / ONE as f64
    );
    assert_eq!(w.keeper_submit_closed(&[some(&w)]), Err(Refusal::Blend(PoolError::MinCollateralNotMet)));
    assert_eq!(small_loan(Rule::Unguarded).keeper_submit(&[some(&w)]), Ok(()), "control: without a closing request");

    assert_eq!(w.keeper_submit_closed(&[request(SUPPLY_COLLATERAL, &w.xlm, 10 * ONE)]), Ok(()), "topped up");
    let w = small_loan(Rule::Guarded);
    assert_eq!(w.keeper_submit_closed(&[request(REPAY, &w.usdc, ONE)]), Ok(()), "paid off");
    assert_eq!(w.position().1, 0);
}

#[test]
fn asking_for_a_missing_auction_fails() {
    assert!(!World::new(Rule::Guarded).has_auction());
}

/// A policy that wants to know how the loan is doing before it says yes.
#[contract]
struct AsksThePool;

#[contractimpl]
impl Policy for AsksThePool {
    type AccountParams = Address;

    fn enforce(e: &Env, _call: Context, _signers: Vec<Signer>, _rule: ContextRule, account: Address) {
        let pool: Address = e.storage().instance().get(&()).unwrap();
        pool::Client::new(e, &pool).get_positions(&account);
    }

    fn install(e: &Env, pool: Address, _rule: ContextRule, _account: Address) {
        e.storage().instance().set(&(), &pool);
    }

    fn uninstall(_e: &Env, _rule: ContextRule, _account: Address) {}
}

/// Why the guard cannot look at the loan: the pool is waiting for the account's yes, so it is
/// already running, and Soroban lets no contract be entered twice.
#[test]
fn a_policy_cannot_ask_the_pool_about_the_loan() {
    let w = World::new(Rule::Unguarded);
    let policy = w.e.register(AsksThePool, ());
    let rule = w.add_keeper_rule(&w.pool, Map::from_array(&w.e, [(policy.clone(), w.pool.into_val(&w.e))]));
    let asked = w.submit_under(rule, &w.account, &[request(REPAY, &w.usdc, ONE), w.closing()]);
    assert_eq!(asked, Err(Refusal::Host("Contract re-entry is not allowed".into())));
    let outside = w.e.as_contract(&policy, || pool::Client::new(&w.e, &w.pool).get_positions(&w.account));
    assert_eq!(outside.collateral.len(), 1, "control: outside a pool call the same question is answered");
}
