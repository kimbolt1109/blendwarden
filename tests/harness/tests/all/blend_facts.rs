//! Facts about Blend v2 the keeper relies on, checked against the pool code.

use soroban_sdk::{
    testutils::{MockAuth, MockAuthInvoke},
    token::TokenClient,
    IntoVal,
};

use crate::world::*;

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
    w.set_status(4);
    assert!(!w.keeper_submit(&[request(SUPPLY_COLLATERAL, &w.xlm, ONE)]));
    assert!(w.keeper_submit(&[request(REPAY, &w.usdc, ONE)]));
}

#[test]
fn asking_for_a_missing_auction_fails() {
    assert!(!World::new(Rule::Guarded).has_auction());
}
