//! `npm run demo` before it goes to the test network: the same contracts, in the same order, with
//! the same amounts, as `keeper/demo/deploy.ts`, `loan.ts` and `scenario.ts`. The keeper's own tests
//! run those scripts against an imitation of Blend. Here Blend is the real code, and every call
//! has to stay within the main network's limits on resources, which the test host enforces.
//!
//! What this leaves out: transactions, fees, trustlines, and the owners' and the admin's signatures
//! while everything is set up.

use blend_guard::{BlendGuardClient, GuardError, WardenParams};
use demo_oracle::DemoOracleClient;
use harness::{
    backstop, comet, emitter,
    pool::{self, PoolError},
    pool_factory,
};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, Map, String, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRuleType, Signer, SmartAccountError};
use warden_account::WardenAccountClient;

use crate::{
    refusal::Refusal,
    signing::{scval, Key},
    world::*,
};

const PLAIN_RULE: u32 = 1;
/// The longest a ledger entry may live on the test network, read from it on 26 December 2026.
const MAX_ENTRY_TTL: u32 = 3_110_400;
/// `VALID_LEDGERS` in loan.ts.
const VALID_LEDGERS: u32 = 1_000_000;

/// `deployPool` in deploy.ts, then `openLoan`, `addPlainRule` and `installGuard` in loan.ts.
/// Nothing here lifts the cost budget.
fn deploy<'a>() -> World<'a> {
    let e = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    e.mock_all_auths();
    e.ledger().set_network_id(TESTNET_ID);
    e.ledger().set_timestamp(1_766_000_000);
    e.ledger().set_sequence_number(100);
    e.ledger().set_max_entry_ttl(MAX_ENTRY_TTL);
    let (owner, keeper) = (Key::new(&e, 1), Key::new(&e, 2));

    let me = Address::generate(&e);
    let token = || e.register_stellar_asset_contract_v2(me.clone()).address();
    let (blnd, usdc, xlm) = (token(), token(), token());
    let mint = |token: &Address, to: &Address, amount| StellarAssetClient::new(&e, token).mint(to, &(amount * ONE));
    mint(&usdc, &me, 10_100_000);
    mint(&blnd, &me, 2_100_000);

    let oracle = DemoOracleClient::new(&e, &e.register(ORACLE_WASM, (me.clone(),)));
    oracle.set_price(&usdc, &ONE);
    oracle.set_price(&xlm, &0_1200000);

    let exchange = comet::Client::new(&e, &e.register(comet::WASM, ()));
    let shares = vec![&e, ONE * 8 / 10, ONE * 2 / 10];
    exchange.init(&me, &vec![&e, blnd.clone(), usdc.clone()], &shares, &vec![&e, 1_000 * ONE, 25 * ONE], &30_000);
    exchange.join_pool(&(199_900 * ONE), &vec![&e, 2_000_000 * ONE, 50_000 * ONE], &me);

    let backstop_id = Address::generate(&e);
    let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
    let meta = pool_factory::PoolInitMeta { backstop: backstop_id.clone(), blnd_id: blnd.clone(), pool_hash };
    let factory = pool_factory::Client::new(&e, &e.register(pool_factory::WASM, (meta,)));
    // An ordinary account in the emitter's place, as in the demo. A call to it would fail.
    let nobody = Key::new(&e, 9).address;
    let to_drop = Vec::<(Address, i128)>::new(&e);
    let parts = (exchange.address, nobody.clone(), blnd.clone(), usdc.clone(), factory.address.clone(), to_drop);
    e.register_at(&backstop_id, backstop::WASM, parts);
    let backstop = backstop::Client::new(&e, &backstop_id);

    let name = String::from_str(&e, "BlendWarden demo");
    let pool = factory.deploy(&me, &name, &BytesN::from_array(&e, &[7; 32]), &oracle.address, &1_000_000, &4, &ONE);
    let pool_client = pool::Client::new(&e, &pool);
    for (asset, config) in [(&usdc, reserve(0, 9_500_000, 9_500_000)), (&xlm, reserve(1, 7_500_000, 7_500_000))] {
        pool_client.queue_set_reserve(asset, &config);
        pool_client.set_reserve(asset);
    }
    backstop.deposit(&me, &pool, &(50_000 * ONE));
    pool_client.set_status(&3);
    pool_client.update_status();
    pool_client.set_status(&0);
    pool_client.submit(&me, &me, &me, &vec![&e, request(SUPPLY, &usdc, 10_000_000 * ONE)]);
    let guard = BlendGuardClient::new(&e, &e.register(GUARD_WASM, ()));

    let account = e.register(ACCOUNT_WASM, (Signer::Delegated(owner.address.clone()),));
    mint(&xlm, &account, 9_000);
    let until = e.ledger().sequence() + VALID_LEDGERS;
    let allow = |token: &Address, amount: i128| TokenClient::new(&e, token).approve(&account, &pool, &amount, &until);
    allow(&xlm, 8_000 * ONE);
    let loan = vec![&e, request(SUPPLY_COLLATERAL, &xlm, 8_000 * ONE), request(BORROW, &usdc, 560 * ONE)];
    pool_client.submit_with_allowance(&account, &account, &account, &loan);

    let rule = |name: &str, policies: Map<Address, Val>| {
        let covers = ContextRuleType::CallContract(pool.clone());
        let keys = vec![&e, Signer::Delegated(keeper.address.clone())];
        let name = String::from_str(&e, name);
        WardenAccountClient::new(&e, &account).add_context_rule(&covers, &name, &Some(until), &keys, &policies).id
    };
    assert_eq!(rule("Plain", Map::new(&e)), PLAIN_RULE);
    allow(&usdc, USDC_CAP);
    allow(&xlm, XLM_CAP);
    let params = WardenParams {
        pool: pool.clone(),
        repay: Map::from_array(&e, [(usdc.clone(), USDC_CAP)]),
        collateral: Map::from_array(&e, [(xlm.clone(), XLM_CAP)]),
        max_requests: 3,
        allow_claim: false,
    };
    let rule_w = rule("BlendWarden", Map::from_array(&e, [(guard.address.clone(), params.into_val(&e))]));
    e.set_auths(&[]);

    World {
        thief: Address::generate(&e),
        emitter: emitter::Client::new(&e, &nobody),
        nonce: std::cell::Cell::new(1),
        e,
        pool,
        pool_client,
        oracle,
        usdc,
        xlm,
        blnd,
        account,
        owner,
        keeper,
        guard,
        rule_w,
        backstop,
    }
}

/// The first loan: robbed under the plain rule, then guarded, then rescued before a liquidation.
#[test]
fn the_first_loan_of_the_demo() {
    let w = deploy();
    let steal = [request(WITHDRAW_COLLATERAL, &w.xlm, 500 * ONE)];
    let borrow = [request(BORROW, &w.usdc, 10 * ONE)];
    let (repay, push) = (request(REPAY, &w.usdc, 10 * ONE), request(SUPPLY_COLLATERAL, &w.usdc, 10 * ONE));

    assert_eq!(w.submit_under(PLAIN_RULE, &w.thief, &steal), Ok(()), "A0");
    assert_eq!(w.balance(&w.xlm, &w.thief), 500 * ONE);
    let refused = |code| Err(Refusal::Guard(code));
    assert_eq!(w.keeper_submit_to(&w.thief, &steal), refused(GuardError::NotSelf), "A1");
    assert_eq!(w.keeper_submit_to(&w.thief, &borrow), refused(GuardError::NotSelf), "borrow");
    assert_eq!(w.keeper_submit(&steal), refused(GuardError::TypeNotAllowed), "weaken");
    assert_eq!(keeper_transfer(&w, 10 * ONE), Err(Refusal::Account(SmartAccountError::UnvalidatedContext)), "transfer");
    assert_eq!(w.keeper_submit_closed(&[push]), refused(GuardError::ReserveNotAllowed), "push");
    assert_eq!(w.keeper_submit(&[repay]), refused(GuardError::NoHealthCheck), "unchecked");
    let too_much = request(REPAY, &w.usdc, USDC_CAP + 1);
    assert_eq!(w.keeper_submit_closed(&[too_much]), refused(GuardError::AmountOutOfRange), "limit");

    w.set_xlm_price(0_1050000);
    assert_eq!(thousandths(w.health()), 1_001);
    assert_eq!(w.keeper_submit_closed(&[request(REPAY, &w.usdc, 111_2000000)]), Ok(()), "P1");
    assert_eq!(thousandths(w.health()), 1_250);
}

/// The second loan: a rescue that is too small for Blend, a liquidation, and the rescue that ends it.
#[test]
fn the_second_loan_of_the_demo() {
    let w = deploy();
    w.set_xlm_price(0_0950000);
    assert_eq!(thousandths(w.health()), 966);
    let repay = |amount| request(REPAY, &w.usdc, amount);
    assert_eq!(w.keeper_submit_closed(&[repay(10 * ONE)]), Err(Refusal::Blend(PoolError::InvalidHf)), "small");
    assert!(w.open_auction(&w.account, 50), "L1");
    let cancel = request(CANCEL_AUCTION, &w.account, 0);
    assert_eq!(w.keeper_submit(&[repay(127 * ONE), cancel]), Ok(()), "P2");
    assert!(!w.has_auction());
    assert_eq!(thousandths(w.health()), 1_250);
}

fn keeper_transfer(w: &World, amount: i128) -> Result<(), Refusal> {
    let args = std::vec![scval(&w.e, w.account.clone()), scval(&w.e, w.thief.clone()), scval(&w.e, amount)];
    w.sign(&w.keeper, w.rule_w, &w.usdc, "transfer", args);
    w.outcome(TokenClient::new(&w.e, &w.usdc).try_transfer(&w.account, &w.thief, &amount))
}

fn thousandths(health: i128) -> i128 {
    health * 1_000 / ONE
}
