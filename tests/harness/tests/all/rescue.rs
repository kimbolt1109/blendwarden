//! What the keeper key is for: P1 to P4, each signed only by the keeper.

use soroban_sdk::vec;

use crate::{signing::scval, world::*};

#[test]
fn p1_repays_before_the_loan_can_be_liquidated() {
    let w = World::new(Rule::Guarded);
    let start = w.health();
    w.set_xlm_price(0_1050000);
    let falling = w.health();
    assert!(w.keeper_submit(&[request(REPAY, &w.usdc, 110 * ONE)]));
    let rescued = w.health();
    println!(
        "P1 health {:.3} -> {:.3} (price drop) -> {:.3} (keeper repaid 110 USDC)",
        hf(start),
        hf(falling),
        hf(rescued)
    );
    assert!(falling < 11 * ONE / 10 && rescued > 125 * ONE / 100);
}

#[test]
fn p1_adds_collateral_too() {
    let w = World::new(Rule::Guarded);
    let (before, _) = w.position();
    assert!(w.keeper_submit(&[request(SUPPLY_COLLATERAL, &w.xlm, 400 * ONE)]));
    assert!(w.position().0 >= before + 400 * ONE - 1);
}

#[test]
fn p2_repays_and_cancels_a_running_liquidation_in_one_call() {
    let w = World::new(Rule::Guarded);
    w.set_xlm_price(0_0950000);
    let sinking = w.health();
    assert!(sinking < ONE, "the account can be liquidated");
    w.open_auction(50);
    assert!(w.has_auction());

    let cancel = request(CANCEL_AUCTION, &w.account, 0);
    // A keeper that can only repay is locked out from here on.
    let only_repay = w.keeper_try(&w.account, &[request(REPAY, &w.usdc, 150 * ONE)]);
    assert_eq!(only_repay, Err(Some(soroban_sdk::Error::from_contract_error(AUCTION_IN_PROGRESS))));
    assert!(!w.keeper_submit(std::slice::from_ref(&cancel)), "the pool refuses to cancel while the loan is unhealthy");
    assert!(w.keeper_submit(&[request(REPAY, &w.usdc, 150 * ONE), cancel]));
    assert!(!w.has_auction());
    println!("P2 health {:.3} with an auction open -> {:.3}, auction cancelled", hf(sinking), hf(w.health()));
    assert!(w.health() > 12 * ONE / 10);
}

/// Blend refuses any change to a position under liquidation unless the same call
/// cancels the auction, and an on-ice pool refuses the cancel. So on such a pool
/// the keeper has to act before an auction starts; afterwards it cannot help.
#[test]
fn p3_on_an_on_ice_pool_only_an_early_repay_works() {
    let early = World::new(Rule::Guarded);
    early.set_xlm_price(0_1050000);
    early.set_status(2);
    assert!(early.keeper_submit(&[request(REPAY, &early.usdc, 110 * ONE)]));
    assert!(early.health() > 125 * ONE / 100);

    let late = World::new(Rule::Guarded);
    late.set_xlm_price(0_0950000);
    late.open_auction(50);
    late.set_status(2);
    let (me, repay) = (late.account.clone(), request(REPAY, &late.usdc, 150 * ONE));
    let refused_with = |requests: &[harness::pool::Request]| late.keeper_try(&me, requests).unwrap_err().unwrap();
    let code = soroban_sdk::Error::from_contract_error;
    assert_eq!(refused_with(std::slice::from_ref(&repay)), code(AUCTION_IN_PROGRESS));
    assert_eq!(refused_with(&[repay, request(CANCEL_AUCTION, &me, 0)]), code(INVALID_POOL_STATUS));
}

#[test]
fn p4_claims_emissions_to_the_account_and_nowhere_else() {
    let w = World::new(Rule::Guarded);
    w.accrue_emissions();
    let ids = vec![&w.e, 0u32, 3u32];
    let claim = |to: &soroban_sdk::Address| {
        let args = std::vec![scval(&w.e, w.account.clone()), scval(&w.e, ids.clone()), scval(&w.e, to.clone())];
        w.sign(&w.keeper, w.rule_w, &w.pool, "claim", args);
        w.pool_client.try_claim(&w.account, &ids, to).is_ok()
    };
    assert!(!claim(&w.thief));
    assert_eq!(w.balance(&w.blnd, &w.thief), 0);
    assert!(claim(&w.account));
    let claimed = w.balance(&w.blnd, &w.account);
    println!("P4 claimed {} BLND stroops to the account, 0 to the thief", claimed);
    assert!(claimed > 0);
}

fn hf(health: i128) -> f64 {
    health as f64 / ONE as f64
}
