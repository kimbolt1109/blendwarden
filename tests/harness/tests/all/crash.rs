//! A price crash, with the thief as the liquidator.
//!
//! A loan that is worth much less than its debt cannot be saved, and spare tokens added to it are lost
//! to the owner. Whoever buys the loan at auction collects them. A thief with the keeper key can push
//! the owner's tokens into such a loan and then buy it himself.
//!
//! The closing request makes Blend refuse a push that leaves the loan unhealthy. The first tests show
//! what that prevents, the others what it leaves.

use blend_guard::GuardError;
use harness::pool::{self, PoolError};
use soroban_sdk::Address;

use crate::{refusal::Refusal, world::*};

/// The thief buys 20 minutes after the auction opens. All the collateral is on offer by then, and
/// the debt that comes with it has begun to shrink.
const LEDGERS_AFTER_OPENING: u32 = 240;

/// What the thief makes the account do with the stolen key, in whole tokens.
#[derive(Clone, Copy, Debug)]
enum Push {
    RepayUsdc(i128),
    AddXlm(i128),
    AddUsdc(i128),
}

impl Push {
    fn request(self, w: &World) -> pool::Request {
        match self {
            Push::RepayUsdc(amount) => request(REPAY, &w.usdc, amount * ONE),
            Push::AddXlm(amount) => request(SUPPLY_COLLATERAL, &w.xlm, amount * ONE),
            Push::AddUsdc(amount) => request(SUPPLY_COLLATERAL, &w.usdc, amount * ONE),
        }
    }
}

/// In dollars at the price after the crash, rounded to the cent.
struct Outcome {
    pushed: f64,
    thief_gains: f64,
    owner_loses: f64,
}

fn wallet_value(w: &World, who: &Address) -> i128 {
    let [xlm, usdc, _] = w.wallet(who);
    usdc + xlm * w.xlm_price() / ONE
}

/// The wallet, and the loan if it is worth more than its debt.
fn owner_value(w: &World) -> i128 {
    let [xlm, usdc, _] = w.holdings();
    let wallet = wallet_value(w, &w.account);
    let loan = xlm * w.xlm_price() / ONE + usdc - wallet;
    wallet + loan.max(0)
}

/// The thief puts the account's loan up for auction, buys it and cashes in.
fn liquidate(w: &World) {
    w.open_largest_auction(&w.account);
    w.pass_ledgers(LEDGERS_AFTER_OPENING);
    let everything = 1_000_000 * ONE;
    // Blend wants the buyer's own loan to be healthy at every step, so he brings collateral.
    let buy = [request(SUPPLY_COLLATERAL, &w.usdc, 5_000 * ONE), request(FILL_LIQUIDATION, &w.account, 100)];
    let cash_in = [
        request(REPAY, &w.usdc, 1_000 * ONE),
        request(WITHDRAW_COLLATERAL, &w.xlm, everything),
        request(WITHDRAW_COLLATERAL, &w.usdc, everything),
    ];
    w.unsigned(|| {
        w.pool_client.submit(&w.thief, &w.thief, &w.thief, &w.list(&buy));
        w.pool_client.submit(&w.thief, &w.thief, &w.thief, &w.list(&cash_in));
    });
}

/// The thief's call. With a plain rule he has no reason to end it with a closing request.
fn push(w: &World, rule: Rule, pushes: &[Push]) -> Result<(), Refusal> {
    let requests: std::vec::Vec<_> = pushes.iter().map(|push| push.request(w)).collect();
    match rule {
        Rule::Unguarded => w.keeper_submit(&requests),
        Rule::Guarded => w.keeper_submit_closed(&requests),
    }
}

/// XLM stands at `push_at` when the thief pushes, and at `buy_at` when he buys the loan. The owner's
/// loss is what the account has less than if nobody had touched it, with a loan below its debt
/// counted as given up.
fn push_and_liquidate(rule: Rule, push_at: i128, pushes: &[Push], buy_at: i128) -> Outcome {
    let w = World::new(rule);
    w.mint(&w.usdc, &w.thief, 8_000 * ONE);
    w.set_xlm_price(buy_at);
    let (thief, owner, spare) = (wallet_value(&w, &w.thief), owner_value(&w), wallet_value(&w, &w.account));
    w.set_xlm_price(push_at);
    if !pushes.is_empty() {
        assert_eq!(push(&w, rule, pushes), Ok(()));
    }
    w.set_xlm_price(buy_at);
    let pushed = spare - wallet_value(&w, &w.account);
    liquidate(&w);
    Outcome {
        pushed: dollars(pushed),
        thief_gains: dollars(wallet_value(&w, &w.thief) - thief),
        owner_loses: dollars(owner - owner_value(&w)),
    }
}

fn dollars(amount: i128) -> f64 {
    (amount as f64 / ONE as f64 * 100.0).round() / 100.0
}

/// All that the account lets the pool take, in dollars.
fn allowance(xlm_price: i128) -> f64 {
    dollars(USDC_CAP + XLM_CAP * xlm_price / ONE)
}

/// Neither the guard nor Blend lets the push through, whatever the call ends with.
fn assert_refused(xlm_price: i128, pushes: &[Push]) {
    let w = World::new(Rule::Guarded);
    w.set_xlm_price(xlm_price);
    let wallet = w.wallet(&w.account);
    let unhealthy = Err(Refusal::Blend(PoolError::InvalidHf));
    assert_eq!(push(&w, Rule::Guarded, pushes), unhealthy);
    let mut requests: std::vec::Vec<_> = pushes.iter().map(|push| push.request(&w)).collect();
    assert_eq!(w.keeper_submit(&requests), Err(Refusal::Guard(GuardError::NoHealthCheck)));
    w.open_largest_auction(&w.account);
    requests.push(request(CANCEL_AUCTION, &w.account, 0));
    assert_eq!(w.keeper_submit(&requests), unhealthy);
    assert_eq!(w.wallet(&w.account), wallet);
}

/// The control plays the same pushes under a plain rule: they go through and pay.
#[test]
fn a_push_into_a_crashed_loan_is_refused() {
    use Push::{AddXlm, RepayUsdc};
    let mut table = String::from(
        "crash, in dollars: what a push does under a plain rule. With BlendWarden Blend refuses it (1205)\n",
    );
    for (xlm_price, pushes, thief_gains, owner_loses) in [
        (0_0500000, std::vec![], -63.50, 0.0),
        (0_0500000, std::vec![RepayUsdc(300)], 104.33, 300.0),
        (0_0500000, std::vec![RepayUsdc(250), AddXlm(500)], 162.75, 275.0),
        (0_0400000, std::vec![], -163.50, 0.0),
        (0_0400000, std::vec![RepayUsdc(300)], 78.0, 300.0),
        (0_0400000, std::vec![RepayUsdc(300), AddXlm(500)], 98.0, 320.0),
    ] {
        let plain = push_and_liquidate(Rule::Unguarded, xlm_price, &pushes, xlm_price);
        assert_eq!((plain.thief_gains, plain.owner_loses), (thief_gains, owner_loses));
        if !pushes.is_empty() {
            assert_refused(xlm_price, &pushes);
        }
        table += &format!(
            "  XLM at ${:.2}: thief {thief_gains:>+7.2}, owner loses {owner_loses:>6.2}  {pushes:?}\n",
            dollars(xlm_price)
        );
    }
    println!("{table}");
}

/// The guard refuses this one itself. It used to pay the thief best, and it is why each token has one
/// job: USDC is listed for repaying only.
#[test]
fn adding_usdc_as_collateral_in_a_crash_is_refused() {
    for (xlm_price, thief_gains, owner_loses) in [(0_0500000, 190.97, 300.0), (0_0400000, 136.50, 300.0)] {
        let usdc = [Push::AddUsdc(300)];
        let w = World::new(Rule::Guarded);
        w.set_xlm_price(xlm_price);
        assert_eq!(push(&w, Rule::Guarded, &usdc), Err(Refusal::Guard(GuardError::ReserveNotAllowed)));
        let plain = push_and_liquidate(Rule::Unguarded, xlm_price, &usdc, xlm_price);
        println!(
            "crash, XLM at ${:.2}: 300 USDC as collateral is refused. Under a plain rule: thief {:+.2}, owner loses {:.2}",
            dollars(xlm_price),
            plain.thief_gains,
            plain.owner_loses
        );
        assert_eq!((plain.thief_gains, plain.owner_loses), (thief_gains, owner_loses));
    }
}

/// What is left, first part. The thief pushes while the loan is healthy, at $0.12, and the crash comes
/// afterwards. All mixes in steps of 50 USDC. Returns his best result and the owner's worst.
fn worst_of_the_pushes_before_a_crash(to: i128) -> (f64, f64) {
    let mut table = format!("pushed at $0.12, then XLM falls to ${:.2}, in dollars:\n", dollars(to));
    let mut outcomes = std::vec![];
    for add_xlm in [&[][..], &[Push::AddXlm(500)]] {
        for usdc in (0..=300).step_by(50) {
            let repay = if usdc > 0 { &[Push::RepayUsdc(usdc)][..] } else { &[] };
            let pushes = [repay, add_xlm].concat();
            let outcome = push_and_liquidate(Rule::Guarded, 0_1200000, &pushes, to);
            table += &format!(
                "  pushed {:>6.2}, thief {:>+7.2}, owner loses {:>6.2}  {pushes:?}\n",
                outcome.pushed, outcome.thief_gains, outcome.owner_loses
            );
            outcomes.push(outcome);
        }
    }
    println!("{table}");
    let without_a_push = outcomes[0].thief_gains;
    let (mut thiefs_best, mut owners_worst) = (without_a_push, 0.0f64);
    for Outcome { pushed, thief_gains, owner_loses } in outcomes {
        assert!(pushed <= allowance(to));
        assert!(owner_loses <= pushed, "the owner loses no more than what was pushed");
        assert!(thief_gains - without_a_push <= pushed, "the push brings the thief no more than that");
        thiefs_best = thiefs_best.max(thief_gains);
        owners_worst = owners_worst.max(owner_loses);
    }
    (thiefs_best, owners_worst)
}

#[test]
fn tokens_pushed_before_a_crash_to_5_cents() {
    assert_eq!(worst_of_the_pushes_before_a_crash(0_0500000), (162.75, 300.00));
}

#[test]
fn tokens_pushed_before_a_crash_to_4_cents() {
    assert_eq!(worst_of_the_pushes_before_a_crash(0_0400000), (98.00, 320.00));
}

/// What is left, second part. A large push can make a loan healthy that was worth less than its debt.
/// Blend accepts that, and one more small fall of the price is enough for a liquidation.
#[test]
fn tokens_pushed_at_the_last_moment_of_a_slide() {
    let everything = [Push::RepayUsdc(300), Push::AddXlm(500)];
    let w = World::new(Rule::Guarded);
    let mut prices = (0_0500000..0_1200000).step_by(1_000);
    let accepted = |price: &i128| {
        w.set_xlm_price(*price);
        push(&w, Rule::Guarded, &everything).is_ok()
    };
    let lowest = prices.find(accepted).unwrap();
    let one_percent_less = lowest * 99 / 100;
    let nothing = push_and_liquidate(Rule::Guarded, lowest, &[], one_percent_less);
    let pushed = push_and_liquidate(Rule::Guarded, lowest, &everything, one_percent_less);
    let cents = |price: i128| price as f64 / ONE as f64 * 100.0;
    println!(
        "slide: XLM at {:.2} cents, collateral ${:.2} against 700 USDC. Blend accepts 300 USDC and 500 XLM, health {:.4}.\n  At {:.2} cents the thief buys the loan: {:+.2} (without the push {:+.2}), the owner loses {:.2} of {:.2}",
        cents(lowest),
        dollars(COLLATERAL * lowest / ONE),
        w.health() as f64 / ONE as f64,
        cents(one_percent_less),
        pushed.thief_gains,
        nothing.thief_gains,
        pushed.owner_loses,
        pushed.pushed
    );
    assert!(COLLATERAL * lowest / ONE < DEBT, "the loan was worth less than its debt");
    assert!(pushed.thief_gains > 0.0 && nothing.thief_gains < 0.0);
    assert!(pushed.owner_loses <= pushed.pushed && pushed.pushed <= allowance(one_percent_less));
}

/// A smaller limit per call prevents that. At $0.07 the loan is worth exactly its debt. One call with a
/// quarter of the debt in USDC and 500 XLM cannot make it healthy, at this price or at a lower one.
#[test]
fn a_quarter_of_the_debt_cannot_make_a_lost_loan_healthy() {
    let w = World::new(Rule::Guarded);
    w.set_xlm_price(0_0700000);
    let push_with_all_xlm = |usdc: i128| push(&w, Rule::Guarded, &[Push::RepayUsdc(usdc), Push::AddXlm(500)]);
    let least = (1..=300).find(|usdc| push_with_all_xlm(*usdc).is_ok()).unwrap();
    println!("XLM at $0.07, loan worth its debt: with 500 XLM Blend accepts {least} USDC and refuses less");
    assert!(least * ONE > DEBT / 4);
}

/// The guard's limits count per call, and a call can be repeated. The allowance that the owner gave
/// the pool ends it.
#[test]
fn repeated_pushes_stop_at_the_allowance() {
    let w = World::new(Rule::Guarded);
    // The one unit of XLM that each call gives back is taken off what the pool pulls.
    for (part, token, allowance, given_back) in
        [(Push::RepayUsdc(100), &w.usdc, USDC_CAP, 0), (Push::AddXlm(100), &w.xlm, XLM_CAP, 5)]
    {
        let before = w.balance(token, &w.account);
        let refusal = std::iter::repeat_with(|| push(&w, Rule::Guarded, &[part])).find_map(Result::err);
        assert_eq!(refusal, Some(Refusal::Host("not enough allowance to spend".into())));
        assert_eq!(before - w.balance(token, &w.account), allowance - given_back);
    }
}
