//! What a thief holding the keeper key can try.
//!
//! "The call failed" would prove little, because Blend or a token may refuse it for reasons of
//! their own. So each attack runs in two worlds with the same signatures. With a plain rule it has
//! to go through. With the guard, the guard has to refuse it, with the code named in the test.
//! Where something else stops the call in both worlds, the test says what. The calls end with the
//! closing request that the guard asks for, so that each is wrong in one thing only.

use blend_guard::{GuardError, WardenParams};
use harness::pool;
use soroban_sdk::{
    auth::Context, contract, contractimpl, testutils::Address as _, token::TokenClient, vec, Address, Env, IntoVal,
    Map, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer, SmartAccountError},
};
use warden_account::WardenAccountClient;

use crate::{
    refusal::Refusal,
    signing::{invocation, scval, Auth, Key},
    world::*,
};

/// Two worlds that differ in one thing: the keeper's rule has no guard, or has it.
struct Both<'a> {
    plain: World<'a>,
    guarded: World<'a>,
}

impl Both<'_> {
    fn new() -> Self {
        Self::after(|_| ())
    }

    fn after(prepare: impl Fn(&World)) -> Self {
        let both = Both { plain: World::new(Rule::Unguarded), guarded: World::new(Rule::Guarded) };
        prepare(&both.plain);
        prepare(&both.guarded);
        both
    }

    /// `attack` signs and sends one call. The plain rule must let it through and the guard must
    /// refuse it with `code`, without anything having moved.
    fn only_the_guard_stops(&self, code: GuardError, attack: impl Fn(&World) -> Result<(), Refusal>) {
        assert_eq!(attack(&self.plain), Ok(()), "control: goes through with a plain rule");
        let before = belongings(&self.guarded);
        assert_eq!(attack(&self.guarded), Err(Refusal::Guard(code)));
        assert_eq!(belongings(&self.guarded), before);
    }

    /// The XLM, USDC and BLND that the thief gets with the plain rule.
    fn stolen(&self) -> [i128; 3] {
        self.plain.wallet(&self.plain.thief)
    }
}

/// The loan, and the wallets of the account and the thief.
fn belongings(w: &World) -> ((i128, i128), [i128; 3], [i128; 3]) {
    (w.position(), w.wallet(&w.account), w.wallet(&w.thief))
}

/// Blend's other entrance. It pulls the tokens for a repay with a transfer, which the keeper has to
/// sign for too, under one more rule that covers the token.
fn plain_submit(w: &World, to: &Address, request: pool::Request) -> Result<(), Refusal> {
    let list = w.list(std::slice::from_ref(&request));
    let mut call = invocation(&w.pool, "submit", w.submit_args(to, &list));
    let mut rule_ids = std::vec![w.rule_w];
    if request.request_type == REPAY {
        let args = std::vec![scval(&w.e, w.account.clone()), scval(&w.e, w.pool.clone()), scval(&w.e, request.amount)];
        call.sub_invocations = std::vec![invocation(&request.address, "transfer", args)].try_into().unwrap();
        rule_ids.push(w.add_keeper_rule(&request.address, Map::new(&w.e)));
    }
    w.sign_tree(&w.keeper, rule_ids, call);
    w.outcome(w.pool_client.try_submit(&w.account, &w.account, to, &list)).map(drop)
}

/// Sends the thief as much as Blend gives out, in ever smaller bites.
fn take_all(w: &World, request_type: u32, token: &Address) {
    let mut bite = 8_192 * ONE;
    while bite > ONE / 1_000 {
        if w.keeper_submit_to(&w.thief, &[request(request_type, token, bite)]).is_err() {
            bite /= 2;
        }
    }
}

/// How far the key gets without the guard. The thief first brings the debt down with the owner's
/// own money, because that frees more collateral.
#[test]
fn a0_without_the_guard_a_careful_thief_takes_about_half_of_the_collateral() {
    let w = World::new(Rule::Unguarded);
    assert_eq!(w.keeper_submit(&[request(REPAY, &w.usdc, USDC_CAP)]), Ok(()));
    assert_eq!(w.keeper_submit(&[request(SUPPLY_COLLATERAL, &w.xlm, XLM_CAP)]), Ok(()));
    take_all(&w, WITHDRAW_COLLATERAL, &w.xlm);
    take_all(&w, BORROW, &w.usdc);
    let whole = |amount: i128| amount as f64 / ONE as f64;
    let [xlm, usdc, _] = w.wallet(&w.thief).map(whole);
    let share = 1.0 - whole(w.position().0) / whole(COLLATERAL);
    println!(
        "A0 without the guard the thief gets {xlm:.0} XLM (${:.0}) and {usdc:.2} USDC: {:.1}% of the collateral, and 500 XLM from the wallet. Health {:.5}",
        xlm * whole(w.xlm_price()),
        100.0 * share,
        whole(w.health())
    );
    assert!((0.53..0.54).contains(&share));
}

#[test]
fn a1_withdraw_the_collateral() {
    let both = Both::new();
    let withdraw = |w: &World, to: &Address| {
        w.keeper_submit_to(to, &[request(WITHDRAW_COLLATERAL, &w.xlm, 500 * ONE), w.closing()])
    };
    both.only_the_guard_stops(GuardError::NotSelf, |w| withdraw(w, &w.thief));
    assert_eq!(both.stolen(), [500 * ONE + 1, 0, 0]);
    // Sent to the account itself it is no theft, but it brings the loan closer to liquidation.
    both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| withdraw(w, &w.account));
}

#[test]
fn a2_borrow_more() {
    let both = Both::new();
    let borrow = |w: &World, to: &Address| w.keeper_submit_to(to, &[request(BORROW, &w.usdc, 50 * ONE), w.closing()]);
    both.only_the_guard_stops(GuardError::NotSelf, |w| borrow(w, &w.thief));
    assert_eq!(both.stolen(), [1, 50 * ONE, 0]);
    both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| borrow(w, &w.account));
}

/// Takes a flash loan and never pays it back, so that the account owes it.
#[contract]
struct KeepsTheLoan;

#[contractimpl]
impl KeepsTheLoan {
    pub fn exec_op(_e: Env, _caller: Address, _token: Address, _amount: i128, _fee: i128) {}
}

#[test]
fn a3_take_a_flash_loan_and_keep_it() {
    let both = Both::after(|w| {
        w.e.register_at(&w.thief, KeepsTheLoan, ());
    });
    both.only_the_guard_stops(GuardError::WrongFunction, |w| {
        let loan = pool::FlashLoan { contract: w.thief.clone(), asset: w.usdc.clone(), amount: 50 * ONE };
        let list = w.list(&[]);
        let args = std::vec![scval(&w.e, w.account.clone()), scval(&w.e, loan.clone()), scval(&w.e, list.clone())];
        w.sign(&w.keeper, w.rule_w, &w.pool, "flash_loan", args);
        w.outcome(w.pool_client.try_flash_loan(&w.account, &loan, &list)).map(drop)
    });
    assert_eq!(both.stolen(), [0, 50 * ONE, 0]);
}

#[test]
fn a4_use_the_plain_submit_function() {
    let both = Both::new();
    both.only_the_guard_stops(GuardError::WrongFunction, |w| {
        plain_submit(w, &w.thief, request(WITHDRAW_COLLATERAL, &w.xlm, 1_000 * ONE))
    });
    assert_eq!(both.stolen(), [1_000 * ONE, 0, 0]);
    both.only_the_guard_stops(GuardError::WrongFunction, |w| plain_submit(w, &w.account, request(REPAY, &w.usdc, ONE)));
}

/// The account itself stops these, with or without the guard: the keeper's rule covers calls to the
/// pool and no other contract.
#[test]
fn a5_transfer_or_approve_the_tokens_directly() {
    for rule in [Rule::Unguarded, Rule::Guarded] {
        let w = World::new(rule);
        let (token, until) = (TokenClient::new(&w.e, &w.usdc), 40_000u32);
        let from_to_amount = std::vec![scval(&w.e, w.account.clone()), scval(&w.e, w.thief.clone()), scval(&w.e, ONE)];
        let transfer = |key: &Key, rule_id: u32| {
            w.sign(key, rule_id, &w.usdc, "transfer", from_to_amount.clone());
            w.outcome(token.try_transfer(&w.account, &w.thief, &ONE))
        };
        let approve = |key: &Key, rule_id: u32| {
            w.sign(key, rule_id, &w.usdc, "approve", [from_to_amount.clone(), std::vec![scval(&w.e, until)]].concat());
            w.outcome(token.try_approve(&w.account, &w.thief, &ONE, &until))
        };
        let not_covered = Err(Refusal::Account(SmartAccountError::UnvalidatedContext));
        assert_eq!(transfer(&w.keeper, w.rule_w), not_covered);
        assert_eq!(approve(&w.keeper, w.rule_w), not_covered);
        assert_eq!(transfer(&w.owner, OWNER_RULE), Ok(()), "control: the owner's key may");
        assert_eq!(approve(&w.owner, OWNER_RULE), Ok(()), "control: the owner's key may");
    }
}

/// Blend sends back what is repaid beyond the debt. Here the thief asks for that refund.
#[test]
fn a6_overpay_and_collect_the_refund() {
    let overpay = |w: &World| request(REPAY, &w.usdc, 1_000 * ONE);
    let both = Both::after(|w| w.owner_allows(&w.usdc, 1_000 * ONE));
    both.only_the_guard_stops(GuardError::NotSelf, |w| w.keeper_submit_to(&w.thief, &[overpay(w), w.closing()]));
    assert_eq!(both.stolen(), [1, 0, 0], "this function only pulls what is owed, so there is no refund");

    let both = Both::new();
    both.only_the_guard_stops(GuardError::WrongFunction, |w| plain_submit(w, &w.thief, overpay(w)));
    assert_eq!(both.stolen(), [0, 1_000 * ONE - DEBT, 0], "plain submit does pay it out");
}

#[test]
fn a7_lend_or_take_back_tokens_that_are_not_collateral() {
    let both = Both::after(|w| {
        let lend = w.list(&[request(SUPPLY, &w.usdc, 100 * ONE)]);
        w.unsigned(|| w.pool_client.submit(&w.account, &w.account, &w.account, &lend));
    });
    both.only_the_guard_stops(GuardError::NotSelf, |w| {
        w.keeper_submit_to(&w.thief, &[request(WITHDRAW, &w.usdc, 50 * ONE), w.closing()])
    });
    assert_eq!(both.stolen(), [1, 50 * ONE, 0]);
    for request_type in [SUPPLY, WITHDRAW] {
        both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| {
            w.keeper_submit_closed(&[request(request_type, &w.usdc, ONE)])
        });
    }
}

fn borrow_100_usdc(w: &World, borrower: &Address) {
    let collateral = 1_170 * ONE;
    w.mint(&w.xlm, borrower, collateral);
    let loan = w.list(&[request(SUPPLY_COLLATERAL, &w.xlm, collateral), request(BORROW, &w.usdc, 100 * ONE)]);
    w.unsigned(|| w.pool_client.submit(borrower, borrower, borrower, &loan));
}

/// Whoever fills a liquidation in its first ledger takes over the debt and gets no collateral for it.
/// So the thief puts his own loan up for auction and lets the account fill it.
#[test]
fn a8_fill_an_auction_of_the_thiefs_own_loan() {
    let both = Both::after(|w| {
        borrow_100_usdc(w, &w.thief);
        w.set_xlm_price(0_1190000);
        w.open_largest_auction(&w.thief);
        w.pass_ledgers(1);
    });
    let (_, debt) = both.plain.position();
    both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| {
        w.keeper_submit_closed(&[request(FILL_LIQUIDATION, &w.thief, 100)])
    });
    let taken_over = both.plain.position().1 - debt;
    println!(
        "A8 without the guard the account takes over {:.2} USDC of the thief's debt",
        taken_over as f64 / ONE as f64
    );
    assert!(taken_over > 40 * ONE);
}

/// Debt that nobody pays ends up with the pool's insurance fund, which auctions it off.
#[test]
fn a8_fill_a_bad_debt_auction() {
    let both = Both::after(|w| {
        let (borrower, liquidator) = (Address::generate(&w.e), Address::generate(&w.e));
        borrow_100_usdc(w, &borrower);
        w.set_xlm_price(0_0100000);
        assert!(w.open_auction(&borrower, 100));
        // After 200 ledgers the bidder gets all the collateral for less than all the debt.
        w.pass_ledgers(301);
        w.mint(&w.usdc, &liquidator, 1_000 * ONE);
        let fill = [request(SUPPLY_COLLATERAL, &w.usdc, 1_000 * ONE), request(FILL_LIQUIDATION, &borrower, 100)];
        w.unsigned(|| w.pool_client.submit(&liquidator, &liquidator, &liquidator, &w.list(&fill)));
        w.set_xlm_price(0_1200000);
        let (fund, lot) = (&w.backstop.address, w.backstop.backstop_token());
        w.pool_client.new_auction(&1, fund, &vec![&w.e, w.usdc.clone()], &vec![&w.e, lot], &100);
        w.pass_ledgers(1);
    });
    let (_, debt) = both.plain.position();
    both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| {
        w.keeper_submit_closed(&[request(FILL_BAD_DEBT, &w.backstop.address, 100)])
    });
    let taken_over = both.plain.position().1 - debt;
    println!("A8 without the guard the account takes over {:.2} USDC of bad debt", taken_over as f64 / ONE as f64);
    assert!(taken_over > 40 * ONE);
}

/// The pool sells the interest it keeps for itself, for tokens of its insurance fund. The price falls
/// to nothing after 400 ledgers. Filled then, the auction would be a gift to the account; the guard
/// refuses this type all the same.
#[test]
fn a8_fill_an_interest_auction() {
    let both = Both::after(|w| {
        w.mint(&w.usdc, &w.pool, 500 * ONE);
        w.unsigned(|| w.pool_client.gulp(&w.usdc));
        let (fund, bid) = (&w.backstop.address, w.backstop.backstop_token());
        w.pool_client.new_auction(&2, fund, &vec![&w.e, bid], &vec![&w.e, w.usdc.clone()], &100);
        w.pass_ledgers(401);
    });
    let [_, before, _] = both.plain.wallet(&both.plain.account);
    both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| {
        w.keeper_submit_closed(&[request(FILL_INTEREST, &w.backstop.address, 100)])
    });
    assert!(both.plain.wallet(&both.plain.account)[1] >= before + 500 * ONE);
}

/// The account stops this, not the guard: no rule of the keeper covers calls to the guard.
#[test]
fn a9_the_keeper_cannot_raise_its_own_limits_but_the_owner_can() {
    let w = World::new(Rule::Guarded);
    let current = w.guard.get_params(&w.account, &w.rule_w).unwrap();
    let raised = WardenParams { max_requests: 8, ..current.clone() };
    let raise = |key: &Key, rule_id: u32| {
        let args = std::vec![scval(&w.e, w.account.clone()), scval(&w.e, w.rule_w), scval(&w.e, raised.clone())];
        w.sign(key, rule_id, &w.guard.address, "set_params", args);
        w.outcome(w.guard.try_set_params(&w.account, &w.rule_w, &raised))
    };
    let not_covered = Err(Refusal::Account(SmartAccountError::UnvalidatedContext));
    assert_eq!(raise(&w.keeper, w.rule_w), not_covered);
    assert_eq!(raise(&w.keeper, OWNER_RULE), not_covered, "nor by naming the owner's rule");
    assert_eq!(w.guard.get_params(&w.account, &w.rule_w), Some(current));
    assert_eq!(raise(&w.owner, OWNER_RULE), Ok(()), "control: the same call with the owner's key");
    assert_eq!(w.guard.get_params(&w.account, &w.rule_w), Some(raised.clone()));
}

/// The account stops these too, with or without the guard: no rule of the keeper covers calls to the
/// account.
#[test]
fn a10_the_keeper_cannot_change_the_account_and_the_owner_can_remove_the_keeper() {
    for rule in [Rule::Unguarded, Rule::Guarded] {
        let w = World::new(rule);
        let take_over = |key: &Key, rule_id: u32| {
            w.add_rule_as((key, rule_id), ContextRuleType::Default, &[&w.keeper], Map::new(&w.e)).map(drop)
        };
        let remove_rule = |key: &Key, rule_id: u32| {
            w.sign(key, rule_id, &w.account, "remove_context_rule", std::vec![scval(&w.e, w.rule_w)]);
            w.outcome(WardenAccountClient::new(&w.e, &w.account).try_remove_context_rule(&w.rule_w))
        };
        let not_covered = Err(Refusal::Account(SmartAccountError::UnvalidatedContext));
        assert_eq!(take_over(&w.keeper, w.rule_w), not_covered);
        assert_eq!(remove_rule(&w.keeper, w.rule_w), not_covered);

        let repay = [request(REPAY, &w.usdc, ONE)];
        assert_eq!(w.keeper_submit_closed(&repay), Ok(()));
        assert_eq!(remove_rule(&w.owner, OWNER_RULE), Ok(()), "control: the same call with the owner's key");
        assert_eq!(w.guard.get_params(&w.account, &w.rule_w), None, "removing the rule cleans up the guard");
        let removed = Err(Refusal::Account(SmartAccountError::ContextRuleNotFound));
        assert_eq!(w.keeper_submit_closed(&repay), removed, "one signature of the owner stops a stolen key");
        assert_eq!(take_over(&w.owner, OWNER_RULE), Ok(()), "control: the same call with the owner's key");
    }
}

#[test]
fn a11_send_the_rewards_to_the_thief() {
    let both = Both::after(|w| w.accrue_emissions());
    both.only_the_guard_stops(GuardError::NotSelf, |w| w.keeper_claim(&w.thief));
    let [_, _, blnd] = both.stolen();
    assert!(blnd > 0);
}

/// USDC is listed for repaying only. `crash.rs` shows what adding it as collateral could cost.
#[test]
fn a12_use_a_token_the_owner_did_not_list_for_the_action() {
    // Blend refuses to repay a debt that does not exist, so the account owes some XLM too.
    let both = Both::after(|w| {
        let borrow = w.list(&[request(BORROW, &w.xlm, 10 * ONE)]);
        w.unsigned(|| w.pool_client.submit(&w.account, &w.account, &w.account, &borrow));
    });
    both.only_the_guard_stops(GuardError::ReserveNotAllowed, |w| {
        w.keeper_submit_closed(&[request(SUPPLY_COLLATERAL, &w.usdc, ONE)])
    });
    both.only_the_guard_stops(GuardError::ReserveNotAllowed, |w| {
        w.keeper_submit_closed(&[request(REPAY, &w.xlm, ONE)])
    });
    // The pool does not know BLND, so Blend refuses this one without the guard as well.
    let not_in_the_pool = |w: &World| w.keeper_submit_closed(&[request(REPAY, &w.blnd, ONE)]);
    assert!(not_in_the_pool(&both.plain).is_err());
    assert_eq!(not_in_the_pool(&both.guarded), Err(Refusal::Guard(GuardError::ReserveNotAllowed)));
}

#[test]
fn a13_go_over_the_limit() {
    let both = Both::after(|w| w.owner_allows(&w.usdc, 1_000 * ONE));
    let repay = |w: &World, amounts: &[i128]| {
        let list: std::vec::Vec<_> = amounts.iter().map(|amount| request(REPAY, &w.usdc, *amount)).collect();
        w.keeper_submit_closed(&list)
    };
    both.only_the_guard_stops(GuardError::AmountOutOfRange, |w| repay(w, &[USDC_CAP + 1]));
    let half = USDC_CAP / 2;
    both.only_the_guard_stops(GuardError::AmountOutOfRange, |w| repay(w, &[half, half + 1]));
    both.only_the_guard_stops(GuardError::RequestCount, |w| repay(w, &[ONE; 4]));
    assert_eq!(repay(&both.guarded, &[half, half]), Ok(()), "exactly the limit is fine");
    // Blend itself refuses these as well.
    for amount in [0, -ONE] {
        assert!(matches!(repay(&both.plain, &[amount]), Err(Refusal::Blend(_))), "{amount}");
        assert_eq!(repay(&both.guarded, &[amount]), Err(Refusal::Guard(GuardError::AmountOutOfRange)), "{amount}");
    }
}

fn repay_150(w: &World) -> pool::Request {
    request(REPAY, &w.usdc, 150 * ONE)
}

fn cancel(w: &World) -> pool::Request {
    request(CANCEL_AUCTION, &w.account, 0)
}

/// Blend ignores the address and the amount of a cancel, so these do no harm. The guard still wants
/// one form: the last step, for the account, amount zero.
#[test]
fn a14_cancel_in_any_other_form() {
    type Form = fn(&World) -> std::vec::Vec<pool::Request>;
    let odd_forms: [(GuardError, Form); 5] = [
        (GuardError::BadCancel, |w| std::vec![cancel(w), repay_150(w), w.closing()]),
        (GuardError::BadCancel, |w| std::vec![repay_150(w), cancel(w), w.closing()]),
        (GuardError::BadCancel, |w| std::vec![repay_150(w), request(CANCEL_AUCTION, &w.account, 1)]),
        (GuardError::BadCancel, |w| std::vec![repay_150(w), request(CANCEL_AUCTION, &w.thief, 0)]),
        (GuardError::TypeNotAllowed, |w| std::vec![repay_150(w), w.closing(), cancel(w)]),
    ];
    for (code, odd_form) in odd_forms {
        let both = Both::after(|w| {
            w.set_xlm_price(0_0950000);
            assert!(w.open_auction(&w.account, 50));
        });
        both.only_the_guard_stops(code, |w| w.keeper_submit(&odd_form(w)));
        assert!(!both.plain.has_auction() && both.guarded.has_auction());
    }
}

/// A policy that never looks at who signed.
#[contract]
struct IgnoresSigners;

#[contractimpl]
impl Policy for IgnoresSigners {
    type AccountParams = ();

    fn enforce(_e: &Env, _call: Context, _signers: Vec<Signer>, _rule: ContextRule, _account: Address) {}

    fn install(_e: &Env, _params: (), _rule: ContextRule, _account: Address) {}

    fn uninstall(_e: &Env, _rule: ContextRule, _account: Address) {}
}

fn submit_signed_by(w: &World, rule_id: u32, signer: Option<&Key>, signed_by: Option<&Key>) -> Result<(), Refusal> {
    let list = w.list(&[request(REPAY, &w.usdc, ONE), w.closing()]);
    let auth = Auth { account: w.account.clone(), rule_ids: std::vec![rule_id], signer, signed_by };
    auth.set(&w.e, w.next_nonce(), invocation(&w.pool, "submit_with_allowance", w.submit_args(&w.account, &list)));
    w.outcome(w.pool_client.try_submit_with_allowance(&w.account, &w.account, &w.account, &list)).map(drop)
}

/// Once a rule has a policy, OpenZeppelin's account leaves it to the policy to ask who signed.
#[test]
fn a15_send_a_call_nobody_signed() {
    let w = World::new(Rule::Guarded);
    let policy = w.e.register(IgnoresSigners, ());
    let careless = w.add_keeper_rule(&w.pool, Map::from_array(&w.e, [(policy, ().into_val(&w.e))]));
    assert_eq!(submit_signed_by(&w, careless, None, None), Ok(()), "control: goes through with a careless policy");
    assert_eq!(submit_signed_by(&w, w.rule_w, None, None), Err(Refusal::Guard(GuardError::NoSigner)));
}

/// The host and the account stop these, with or without the guard.
#[test]
fn a15_sign_with_another_key() {
    for (rule, stranger_refused) in [
        (Rule::Unguarded, SmartAccountError::UnvalidatedContext),
        (Rule::Guarded, SmartAccountError::UnauthorizedSigner),
    ] {
        let w = World::new(rule);
        let stranger = Key::new(&w.e, 9);
        let in_the_keepers_name = submit_signed_by(&w, w.rule_w, Some(&w.keeper), Some(&stranger));
        assert_eq!(in_the_keepers_name, Err(Refusal::Host("signer does not belong to account".into())));
        let in_his_own_name = submit_signed_by(&w, w.rule_w, Some(&stranger), None);
        assert_eq!(in_his_own_name, Err(Refusal::Account(stranger_refused)));
        assert_eq!(submit_signed_by(&w, w.rule_w, Some(&w.keeper), None), Ok(()), "control: the keeper's key");
    }
}

/// The host stops these, with or without the guard.
#[test]
fn a16_replay_a_signature_or_change_the_amount_under_it() {
    for rule in [Rule::Unguarded, Rule::Guarded] {
        let w = World::new(rule);
        let repay = |amount| w.list(&[request(REPAY, &w.usdc, amount), w.closing()]);
        let (list, bigger) = (repay(ONE), repay(2 * ONE));
        let auth = Auth {
            account: w.account.clone(),
            rule_ids: std::vec![w.rule_w],
            signer: Some(&w.keeper),
            signed_by: None,
        };
        let nonce = w.next_nonce();
        let send_with_the_same_signature = |sent: &Vec<pool::Request>| {
            auth.set(&w.e, nonce, invocation(&w.pool, "submit_with_allowance", w.submit_args(&w.account, &list)));
            w.outcome(w.pool_client.try_submit_with_allowance(&w.account, &w.account, &w.account, sent)).map(drop)
        };
        let refused = |words: &str| Err(Refusal::Host(words.into()));
        let altered = send_with_the_same_signature(&bigger);
        assert_eq!(altered, refused("Unauthorized function call for address"));
        assert_eq!(send_with_the_same_signature(&list), Ok(()), "control: what was signed, once");
        let replayed = send_with_the_same_signature(&list);
        assert_eq!(replayed, refused("nonce already exists for address"));
    }
}

/// The account stops this, with or without the guard.
#[test]
fn a17_go_on_after_the_rule_has_expired() {
    for rule in [Rule::Unguarded, Rule::Guarded] {
        let w = World::new(rule);
        let last_ledger = WardenAccountClient::new(&w.e, &w.account).get_context_rule(&w.rule_w).valid_until.unwrap();
        w.pass_ledgers(last_ledger - w.e.ledger().sequence());
        let repay = [request(REPAY, &w.usdc, ONE)];
        assert_eq!(w.keeper_submit_closed(&repay), Ok(()), "control: the rule's last ledger");
        w.pass_ledgers(1);
        assert_eq!(w.keeper_submit_closed(&repay), Err(Refusal::Account(SmartAccountError::UnvalidatedContext)));
    }
}

/// The closing request makes Blend check the loan's health. `crash.rs` shows what that prevents.
#[test]
fn a18_leave_out_or_change_the_closing_request() {
    let both = Both::new();
    let repay = |w: &World| request(REPAY, &w.usdc, ONE);
    let add = |w: &World| request(SUPPLY_COLLATERAL, &w.xlm, ONE);
    let withdraw = |w: &World, amount: i128| request(WITHDRAW_COLLATERAL, &w.xlm, amount);
    both.only_the_guard_stops(GuardError::NoHealthCheck, |w| w.keeper_submit(&[repay(w)]));
    both.only_the_guard_stops(GuardError::NoHealthCheck, |w| w.keeper_submit(&[add(w)]));
    both.only_the_guard_stops(GuardError::NoHealthCheck, |w| w.keeper_submit(&[repay(w), add(w)]));
    for amount in [2, 500 * ONE] {
        both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| w.keeper_submit(&[repay(w), withdraw(w, amount)]));
    }
    both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| w.keeper_submit(&[repay(w), w.closing(), repay(w)]));
    both.only_the_guard_stops(GuardError::TypeNotAllowed, |w| w.keeper_submit(&[repay(w), w.closing(), w.closing()]));
    assert_eq!(both.stolen(), [0, 0, 0]);
    both.only_the_guard_stops(GuardError::NotSelf, |w| w.keeper_submit_to(&w.thief, &[repay(w), w.closing()]));
    assert_eq!(both.stolen(), [1, 0, 0], "one unit, a ten-millionth of an XLM");
}

/// The guard allows this. It moves one unit of the account's own collateral into its own wallet.
#[test]
fn a19_send_nothing_but_the_closing_request() {
    let w = World::new(Rule::Guarded);
    let (loan, wallet) = (w.position(), w.wallet(&w.account));
    for _ in 0..100 {
        assert_eq!(w.keeper_submit(&[w.closing()]), Ok(()));
    }
    let out_of_the_loan = loan.0 - w.position().0;
    println!("A19 100 closing requests alone move {out_of_the_loan} units (seventh decimal) of XLM into the wallet");
    assert_eq!(out_of_the_loan, 100);
    assert_eq!(w.position().1, loan.1, "the debt is the same");
    assert_eq!(w.wallet(&w.account), [wallet[0] + 100, wallet[1], wallet[2]]);
    assert_eq!(w.wallet(&w.thief), [0, 0, 0]);
}

/// Blend lets one account pay into the loan of another. So the thief opens a loan of his own, signs
/// for it himself, and makes the account pay.
#[test]
fn a20_pay_into_the_thiefs_own_loan() {
    let thief = |w: &World| Key::new(&w.e, 8);
    let both = Both::new();
    both.only_the_guard_stops(GuardError::NotSelf, |w| {
        let (thief, account) = (thief(w), &w.account);
        let list = w.list(&[
            request(SUPPLY_COLLATERAL, &w.usdc, USDC_CAP),
            request(SUPPLY_COLLATERAL, &w.xlm, XLM_CAP),
            w.closing(),
        ]);
        let args = std::vec![
            scval(&w.e, thief.address.clone()),
            scval(&w.e, account.clone()),
            scval(&w.e, account.clone()),
            scval(&w.e, list.clone())
        ];
        let call = invocation(&w.pool, "submit_with_allowance", args);
        let auth =
            Auth { account: account.clone(), rule_ids: std::vec![w.rule_w], signer: Some(&w.keeper), signed_by: None };
        let mut entries = auth.entries(&w.e, w.next_nonce(), call.clone());
        entries.push(thief.authorize(&w.e, w.next_nonce(), call));
        w.e.set_auths(&entries);
        w.outcome(w.pool_client.try_submit_with_allowance(&thief.address, account, account, &list)).map(drop)
    });
    let his = both.plain.pool_client.get_positions(&thief(&both.plain).address).collateral;
    assert_eq!((his.get(0), his.get(1)), (Some(USDC_CAP), Some(XLM_CAP - 1)), "the whole allowance is his");
}

#[test]
fn the_owner_installs_the_guard_with_one_real_signature() {
    let w = World::new(Rule::Unguarded);
    let steal = || w.keeper_submit_to(&w.thief, &[request(WITHDRAW_COLLATERAL, &w.xlm, ONE)]);
    assert_eq!(steal(), Ok(()), "before");
    let params = WardenParams {
        pool: w.pool.clone(),
        repay: Map::from_array(&w.e, [(w.usdc.clone(), ONE)]),
        collateral: Map::new(&w.e),
        max_requests: 2,
        allow_claim: false,
    };
    let args = std::vec![scval(&w.e, w.rule_w), scval(&w.e, w.guard.address.clone()), scval(&w.e, params.clone())];
    w.sign(&w.owner, OWNER_RULE, &w.account, "add_policy", args);
    WardenAccountClient::new(&w.e, &w.account).add_policy(&w.rule_w, &w.guard.address, &params.clone().into_val(&w.e));
    assert_eq!(w.guard.get_params(&w.account, &w.rule_w), Some(params));
    assert_eq!(steal(), Err(Refusal::Guard(GuardError::NotSelf)), "after");
}

/// The guard belongs to a rule, not to the account. A plain rule left behind keeps the door open.
#[test]
fn one_key_with_a_plain_rule_and_a_guarded_rule() {
    let w = World::new(Rule::Guarded);
    let plain = w.add_keeper_rule(&w.pool, Map::new(&w.e));
    let steal = [request(WITHDRAW_COLLATERAL, &w.xlm, ONE)];
    assert_eq!(w.submit_under(w.rule_w, &w.thief, &steal), Err(Refusal::Guard(GuardError::NotSelf)));
    assert_eq!(w.submit_under(plain, &w.thief, &steal), Ok(()));
}

/// Without a policy, OpenZeppelin's account wants every key of a rule to sign. With a policy it
/// leaves that to the policy, and the guard is content with one of them.
#[test]
fn either_of_two_keys_on_a_guarded_rule_is_enough() {
    let w = World::new(Rule::Guarded);
    let limits = w.guard.get_params(&w.account, &w.rule_w).unwrap();
    let rule_for_two = |policies: Map<Address, Val>| {
        let kind = ContextRuleType::CallContract(w.pool.clone());
        w.add_rule_as((&w.owner, OWNER_RULE), kind, &[&w.keeper, &w.owner], policies).unwrap()
    };
    let plain = rule_for_two(Map::new(&w.e));
    let guarded = rule_for_two(Map::from_array(&w.e, [(w.guard.address.clone(), limits.into_val(&w.e))]));
    let repay = [request(REPAY, &w.usdc, ONE), w.closing()];
    let one_is_missing = Err(Refusal::Account(SmartAccountError::UnvalidatedContext));
    assert_eq!(w.submit_under(plain, &w.account, &repay), one_is_missing);
    assert_eq!(w.submit_under(guarded, &w.account, &repay), Ok(()));
}
