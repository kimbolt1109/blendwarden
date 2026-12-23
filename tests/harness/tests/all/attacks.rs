//! What a thief holding the keeper key can try. A0 is the control: the same key
//! and the same signatures drain an account whose rule has no guard.

use blend_guard::WardenParams;
use harness::pool;
use soroban_sdk::{token::TokenClient, IntoVal, String, Vec};
use stellar_accounts::smart_account::{ContextRuleType, Signer};
use warden_account::WardenAccountClient;

use crate::{
    signing::{invocation, scval, Auth, Key},
    world::*,
};

/// Everything a thief could want is where it was.
fn assert_untouched(w: &World, before: &(i128, i128, i128, i128)) {
    assert_eq!(&snapshot(w), before);
    assert_eq!(w.balance(&w.usdc, &w.thief), 0);
    assert_eq!(w.balance(&w.xlm, &w.thief), 0);
}

fn snapshot(w: &World) -> (i128, i128, i128, i128) {
    let (collateral, debt) = w.position();
    (collateral, debt, w.balance(&w.usdc, &w.account), w.balance(&w.xlm, &w.account))
}

#[test]
fn a0_without_the_guard_the_keeper_key_drains_the_collateral() {
    let w = World::new(Rule::Unguarded);
    assert!(w.keeper_submit_to(&w.thief, &[request(WITHDRAW_COLLATERAL, &w.xlm, 1_000 * ONE)]));
    assert_eq!(w.balance(&w.xlm, &w.thief), 1_000 * ONE);
}

#[test]
fn a1_the_same_drain_is_refused_with_the_guard() {
    let w = World::new(Rule::Guarded);
    let before = snapshot(&w);
    let steal = request(WITHDRAW_COLLATERAL, &w.xlm, 1_000 * ONE);
    assert!(!w.keeper_submit_to(&w.thief, std::slice::from_ref(&steal)));
    assert!(!w.keeper_submit(&[steal]));
    assert_untouched(&w, &before);
}

#[test]
fn a2_borrow_a6_redirected_refund_a7_a8_other_request_types() {
    let w = World::new(Rule::Guarded);
    let before = snapshot(&w);
    for request_type in [SUPPLY, 1, BORROW, 6, 7, 8] {
        assert!(!w.keeper_submit(&[request(request_type, &w.usdc, ONE)]), "type {request_type}");
    }
    let overpay = request(REPAY, &w.usdc, USDC_CAP);
    assert!(!w.keeper_submit_to(&w.thief, &[overpay]), "A6");
    assert_untouched(&w, &before);
}

#[test]
fn a3_flash_loan_is_refused() {
    let w = World::new(Rule::Guarded);
    let before = snapshot(&w);
    let loan = pool::FlashLoan { contract: w.thief.clone(), asset: w.usdc.clone(), amount: ONE };
    let list = w.list(&[]);
    let args = std::vec![scval(&w.e, w.account.clone()), scval(&w.e, loan.clone()), scval(&w.e, list.clone())];
    w.sign(&w.keeper, w.rule_w, &w.pool, "flash_loan", args);
    assert!(w.pool_client.try_flash_loan(&w.account, &loan, &list).is_err());
    assert_untouched(&w, &before);
}

#[test]
fn a4_plain_submit_is_refused() {
    let w = World::new(Rule::Guarded);
    let before = snapshot(&w);
    let list = w.list(&[request(REPAY, &w.usdc, ONE)]);
    w.sign(&w.keeper, w.rule_w, &w.pool, "submit", w.submit_args(&w.account, &list));
    assert!(w.pool_client.try_submit(&w.account, &w.account, &w.account, &list).is_err());
    assert_untouched(&w, &before);
}

#[test]
fn a5_token_transfer_and_approve_match_no_rule() {
    let w = World::new(Rule::Guarded);
    let before = snapshot(&w);
    let token = TokenClient::new(&w.e, &w.usdc);
    let (from, to) = (scval(&w.e, w.account.clone()), scval(&w.e, w.thief.clone()));
    w.sign(&w.keeper, w.rule_w, &w.usdc, "transfer", std::vec![from.clone(), to.clone(), scval(&w.e, ONE)]);
    assert!(token.try_transfer(&w.account, &w.thief, &ONE).is_err());
    let until = 40_000u32;
    w.sign(&w.keeper, w.rule_w, &w.usdc, "approve", std::vec![from, to, scval(&w.e, ONE), scval(&w.e, until)]);
    assert!(token.try_approve(&w.account, &w.thief, &ONE, &until).is_err());
    assert_untouched(&w, &before);
}

#[test]
fn a9_the_keeper_cannot_raise_its_own_caps_but_the_owner_can() {
    let w = World::new(Rule::Guarded);
    let current = w.guard.get_params(&w.account, &w.rule_w).unwrap();
    let raised = WardenParams { max_requests: 8, ..current.clone() };
    let args = || std::vec![scval(&w.e, w.account.clone()), scval(&w.e, w.rule_w), scval(&w.e, raised.clone())];
    w.sign(&w.keeper, w.rule_w, &w.guard.address, "set_params", args());
    assert!(w.guard.try_set_params(&w.account, &w.rule_w, &raised).is_err());
    w.sign(&w.keeper, 0, &w.guard.address, "set_params", args());
    assert!(w.guard.try_set_params(&w.account, &w.rule_w, &raised).is_err(), "nor by naming the owner's rule");
    assert_eq!(w.guard.get_params(&w.account, &w.rule_w), Some(current));
    w.sign(&w.owner, 0, &w.guard.address, "set_params", args());
    w.guard.set_params(&w.account, &w.rule_w, &raised);
    assert_eq!(w.guard.get_params(&w.account, &w.rule_w), Some(raised));
}

#[test]
fn a10_the_keeper_cannot_change_the_account_and_the_owner_can_revoke_it() {
    let w = World::new(Rule::Guarded);
    let account = WardenAccountClient::new(&w.e, &w.account);
    let e = &w.e;
    let (kind, name) = (ContextRuleType::Default, String::from_str(e, "mine"));
    let signers = Vec::from_array(e, [Signer::Delegated(w.keeper.address.clone())]);
    let policies = soroban_sdk::Map::new(e);
    let until: Option<u32> = None;
    let args = std::vec![
        scval(e, kind.clone()),
        scval(e, name.clone()),
        scval(e, until),
        scval(e, signers.clone()),
        scval(e, policies.clone())
    ];
    w.sign(&w.keeper, w.rule_w, &w.account, "add_context_rule", args);
    assert!(account.try_add_context_rule(&kind, &name, &until, &signers, &policies).is_err());

    w.sign(&w.keeper, w.rule_w, &w.account, "remove_context_rule", std::vec![scval(e, w.rule_w)]);
    assert!(account.try_remove_context_rule(&w.rule_w).is_err());

    w.sign(&w.owner, 0, &w.account, "remove_context_rule", std::vec![scval(e, w.rule_w)]);
    account.remove_context_rule(&w.rule_w);
    assert_eq!(w.guard.get_params(&w.account, &w.rule_w), None, "revoking cleans up the guard");
    assert!(!w.keeper_submit(&[request(REPAY, &w.usdc, ONE)]), "one owner signature stops a stolen key");
}

#[test]
fn a12_a13_foreign_reserve_and_amounts_over_the_cap() {
    let w = World::new(Rule::Guarded);
    let before = snapshot(&w);
    assert!(!w.keeper_submit(&[request(REPAY, &w.blnd, ONE)]));
    for amount in [0, -ONE, USDC_CAP + 1] {
        assert!(!w.keeper_submit(&[request(REPAY, &w.usdc, amount)]), "{amount}");
    }
    let half = USDC_CAP / 2 + 1;
    assert!(!w.keeper_submit(&[request(REPAY, &w.usdc, half), request(REPAY, &w.usdc, half)]), "split");
    assert_untouched(&w, &before);
}

#[test]
fn a14_cancel_requests_that_are_not_the_plain_last_step() {
    let w = World::new(Rule::Guarded);
    w.set_xlm_price(0_0950000);
    w.open_auction(50);
    let (cancel, repay) = (request(CANCEL_AUCTION, &w.account, 0), request(REPAY, &w.usdc, 150 * ONE));
    assert!(!w.keeper_submit(&[cancel, repay.clone()]));
    assert!(!w.keeper_submit(&[repay.clone(), request(CANCEL_AUCTION, &w.account, 1)]));
    assert!(!w.keeper_submit(&[repay, request(CANCEL_AUCTION, &w.keeper.address, 0)]));
    assert!(w.has_auction());
}

#[test]
fn a15_no_signature_or_a_forged_one_is_refused() {
    let w = World::new(Rule::Guarded);
    let list = w.list(&[request(REPAY, &w.usdc, ONE)]);
    let stranger = Key::new(&w.e, 9);
    let attempts = [(None, None), (Some(&w.keeper), Some(&stranger)), (Some(&stranger), None)];
    for (signer, signed_by) in attempts {
        let auth = Auth { account: w.account.clone(), rule_id: w.rule_w, signer, signed_by };
        auth.set(&w.e, w.next_nonce(), invocation(&w.pool, "submit_with_allowance", w.submit_args(&w.account, &list)));
        assert!(w.pool_client.try_submit_with_allowance(&w.account, &w.account, &w.account, &list).is_err());
    }
    assert!(w.keeper_submit(&[request(REPAY, &w.usdc, ONE)]), "control: the real signature passes");
}

#[test]
fn a16_a_signature_cannot_be_replayed_or_reused_for_another_amount() {
    let w = World::new(Rule::Guarded);
    let list = w.list(&[request(REPAY, &w.usdc, ONE)]);
    let bigger = w.list(&[request(REPAY, &w.usdc, 2 * ONE)]);
    let auth = Auth { account: w.account.clone(), rule_id: w.rule_w, signer: Some(&w.keeper), signed_by: None };
    let nonce = w.next_nonce();
    let arm = || auth.set(&w.e, nonce, invocation(&w.pool, "submit_with_allowance", w.submit_args(&w.account, &list)));
    let send = |list| w.pool_client.try_submit_with_allowance(&w.account, &w.account, &w.account, list).is_ok();
    arm();
    assert!(!send(&bigger), "the signature covers the exact requests");
    arm();
    assert!(send(&list));
    arm();
    assert!(!send(&list), "the same signed entry works once");
}

#[test]
fn a17_an_expired_rule_stops_the_keeper() {
    use soroban_sdk::testutils::Ledger as _;
    let w = World::new(Rule::Guarded);
    let rule = WardenAccountClient::new(&w.e, &w.account).get_context_rule(&w.rule_w);
    w.e.ledger().set_sequence_number(rule.valid_until.unwrap() + 1);
    assert!(!w.keeper_submit(&[request(REPAY, &w.usdc, ONE)]));
}

#[test]
fn the_owner_installs_the_guard_with_one_real_signature() {
    let w = World::new(Rule::Unguarded);
    let e = &w.e;
    let account = WardenAccountClient::new(e, &w.account);
    let params = WardenParams {
        pool: w.pool.clone(),
        caps: soroban_sdk::Map::from_array(e, [(w.usdc.clone(), ONE)]),
        max_requests: 1,
        allow_claim: false,
    };
    let install = params.clone().into_val(e);
    w.sign(
        &w.owner,
        0,
        &w.account,
        "add_policy",
        std::vec![scval(e, w.rule_w), scval(e, w.guard.address.clone()), scval(e, params.clone())],
    );
    account.add_policy(&w.rule_w, &w.guard.address, &install);
    assert_eq!(w.guard.get_params(&w.account, &w.rule_w), Some(params));
    assert!(!w.keeper_submit_to(&w.thief, &[request(WITHDRAW_COLLATERAL, &w.xlm, ONE)]));
}

/// The guard is part of a rule, not of the account. Two rules for one key show the
/// difference side by side, and that a leftover plain rule still leaves the door open.
#[test]
fn one_key_with_a_plain_rule_and_a_guarded_rule() {
    let w = World::new(Rule::Guarded);
    let e = &w.e;
    let account = WardenAccountClient::new(e, &w.account);
    let (kind, name) = (ContextRuleType::CallContract(w.pool.clone()), String::from_str(e, "Plain"));
    let until = Some(e.ledger().sequence() + 40_000);
    let signers = Vec::from_array(e, [Signer::Delegated(w.keeper.address.clone())]);
    let none = soroban_sdk::Map::new(e);
    let args = std::vec![
        scval(e, kind.clone()),
        scval(e, name.clone()),
        scval(e, until),
        scval(e, signers.clone()),
        scval(e, none.clone())
    ];
    w.sign(&w.owner, 0, &w.account, "add_context_rule", args);
    let plain = account.add_context_rule(&kind, &name, &until, &signers, &none).id;

    let list = w.list(&[request(WITHDRAW_COLLATERAL, &w.xlm, ONE)]);
    let steal_under = |rule_id: u32| {
        w.sign(&w.keeper, rule_id, &w.pool, "submit_with_allowance", w.submit_args(&w.thief, &list));
        w.pool_client.try_submit_with_allowance(&w.account, &w.account, &w.thief, &list).is_ok()
    };
    assert!(!steal_under(w.rule_w));
    assert!(steal_under(plain));
}
