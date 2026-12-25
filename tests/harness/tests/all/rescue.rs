//! What the keeper key is for: P1 to P6, each signed only by the keeper. Every rescue ends with a
//! closing request: one unit of collateral back to the account, or the cancel of an auction.

use blend_guard::GuardError;
use harness::pool::PoolError;

use crate::{refusal::Refusal, world::*};

#[test]
fn p1_repays_before_the_loan_can_be_liquidated() {
    let w = World::new(Rule::Guarded);
    let start = w.health();
    w.set_xlm_price(0_1050000);
    let falling = w.health();
    assert_eq!(w.keeper_submit_closed(&[request(REPAY, &w.usdc, 110 * ONE)]), Ok(()));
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
    assert_eq!(w.keeper_submit_closed(&[request(SUPPLY_COLLATERAL, &w.xlm, 400 * ONE)]), Ok(()));
    let added = w.position().0 - before;
    assert!((400 * ONE - 2..400 * ONE).contains(&added), "all but the one unit and a rounding");
}

#[test]
fn p2_repays_and_cancels_a_running_liquidation_in_one_call() {
    let w = World::new(Rule::Guarded);
    w.set_xlm_price(0_0950000);
    let sinking = w.health();
    assert!(sinking < ONE, "the account can be liquidated");
    assert!(w.open_auction(&w.account, 50));

    let (repay, cancel) = (request(REPAY, &w.usdc, 150 * ONE), request(CANCEL_AUCTION, &w.account, 0));
    // A keeper that can only repay is locked out from here on.
    let only_repay = w.keeper_submit_closed(std::slice::from_ref(&repay));
    assert_eq!(only_repay, Err(Refusal::Blend(PoolError::AuctionInProgress)));
    let only_cancel = w.keeper_submit(std::slice::from_ref(&cancel));
    assert_eq!(only_cancel, Err(Refusal::Blend(PoolError::InvalidHf)), "the loan is still unhealthy");
    assert_eq!(w.keeper_submit(&[repay, cancel]), Ok(()));
    assert!(!w.has_auction());
    println!("P2 health {:.3} with an auction open -> {:.3}, auction cancelled", hf(sinking), hf(w.health()));
    assert!(w.health() > 12 * ONE / 10);
}

/// Blend refuses any change to a position under liquidation unless the same call
/// cancels the auction, and a pool on ice or frozen refuses the cancel. So on such a pool
/// the keeper has to act before an auction starts; afterwards it cannot help.
#[test]
fn p3_on_an_on_ice_or_frozen_pool_only_an_early_repay_works() {
    for status in [ON_ICE, FROZEN] {
        let early = World::new(Rule::Guarded);
        early.set_xlm_price(0_1050000);
        early.set_status(status);
        assert_eq!(early.keeper_submit_closed(&[request(REPAY, &early.usdc, 110 * ONE)]), Ok(()));
        assert!(early.health() > 125 * ONE / 100);

        let late = World::new(Rule::Guarded);
        late.set_xlm_price(0_0950000);
        assert!(late.open_auction(&late.account, 50));
        late.set_status(status);
        let (repay, cancel) = (request(REPAY, &late.usdc, 150 * ONE), request(CANCEL_AUCTION, &late.account, 0));
        let only_repay = late.keeper_submit_closed(std::slice::from_ref(&repay));
        assert_eq!(only_repay, Err(Refusal::Blend(PoolError::AuctionInProgress)));
        assert_eq!(late.keeper_submit(&[repay, cancel]), Err(Refusal::Blend(PoolError::InvalidPoolStatus)));
    }
}

#[test]
fn p4_claims_emissions_to_the_account_and_nowhere_else() {
    let w = World::new(Rule::Guarded);
    w.accrue_emissions();
    assert_eq!(w.keeper_claim(&w.thief), Err(Refusal::Guard(GuardError::NotSelf)));
    assert_eq!(w.keeper_claim(&w.account), Ok(()));
    let claimed = w.balance(&w.blnd, &w.account);
    println!("P4 claimed {claimed} BLND stroops to the account, {} to the thief", w.balance(&w.blnd, &w.thief));
    assert!(claimed > 0 && w.balance(&w.blnd, &w.thief) == 0);
}

/// Blend lets nobody withdraw a token that is lent out to the last unit, so the usual closing
/// request fails. Three others still work.
#[test]
fn p5_when_all_of_the_collateral_token_is_lent_out() {
    let lent_out = |xlm_price: i128| {
        let w = World::new(Rule::Guarded);
        w.lend_out_all_xlm();
        w.set_xlm_price(xlm_price);
        w
    };
    let repay = |w: &World, amount: i128| request(REPAY, &w.usdc, amount * ONE);

    let w = lent_out(0_1050000);
    let usual = w.keeper_submit_closed(&[repay(&w, 110)]);
    assert_eq!(usual, Err(Refusal::Blend(PoolError::InvalidUtilRate)));
    let add_some_first = [repay(&w, 110), request(SUPPLY_COLLATERAL, &w.xlm, 100 * ONE)];
    assert_eq!(w.keeper_submit_closed(&add_some_first), Ok(()), "the pool has a little XLM again");

    let w = lent_out(0_1050000);
    let one_usdc = w.list(&[request(SUPPLY_COLLATERAL, &w.usdc, ONE)]);
    w.unsigned(|| w.pool_client.submit(&w.account, &w.account, &w.account, &one_usdc));
    let one_unit_of_usdc = request(WITHDRAW_COLLATERAL, &w.usdc, 1);
    assert_eq!(w.keeper_submit(&[repay(&w, 110), one_unit_of_usdc]), Ok(()), "another collateral token");

    let w = lent_out(0_0950000);
    assert!(w.open_auction(&w.account, 50));
    let cancel = request(CANCEL_AUCTION, &w.account, 0);
    assert_eq!(w.keeper_submit(&[repay(&w, 150), cancel]), Ok(()), "the cancel of an auction");
}

/// With no debt left there is no health to check, so this works at any price. Blend takes only what
/// is owed.
#[test]
fn p6_pays_a_small_rest_of_the_debt_completely() {
    let w = World::new(Rule::Guarded);
    let most_of_it = w.list(&[request(REPAY, &w.usdc, 450 * ONE)]);
    w.unsigned(|| w.pool_client.submit(&w.account, &w.account, &w.account, &most_of_it));
    w.set_xlm_price(0_0300000);
    let (sinking, [_, before, _]) = (w.health(), w.wallet(&w.account));
    assert!(sinking < ONE);
    assert_eq!(w.keeper_submit_closed(&[request(REPAY, &w.usdc, USDC_CAP)]), Ok(()));
    let paid = before - w.wallet(&w.account)[1];
    println!(
        "P6 health {:.3}, the keeper offers 300 USDC, Blend takes {:.2}, debt left {}",
        hf(sinking),
        hf(paid),
        w.position().1
    );
    assert_eq!((paid, w.position().1), (250 * ONE, 0));
}

fn hf(health: i128) -> f64 {
    health as f64 / ONE as f64
}
