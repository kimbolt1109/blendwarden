//! A Blend v2 deployment on the test host, set up like the mainnet Fixed v2.1
//! pool (XLM collateral factor 0.75, USDC liability factor 0.95), with a smart
//! account that supplied 10,000 XLM at $0.12 and borrowed 700 USDC. Its wallet
//! holds another 1,000 XLM and 1,700 USDC.
//!
//! Setup runs with mocked authorization. Every call for the account that is under
//! test carries signed authorization entries and nothing else.

use blend_guard::{BlendGuardClient, WardenParams};
use demo_oracle::{Asset, DemoOracleClient};
use harness::{backstop, comet, emitter, pool, pool_factory};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{ScVal, SorobanAuthorizedInvocation},
    Address, BytesN, Env, IntoVal, Map, String, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRuleType, Signer};
use warden_account::WardenAccountClient;

use crate::{
    refusal::Refusal,
    signing::{invocation, scval, Auth, Key},
};

/// SHA-256 of "Test SDF Network ; September 2015".
pub const TESTNET_ID: [u8; 32] = [
    0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd, 0x44, 0xb3, 0x3f, 0xbb,
    0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec, 0xd4, 0x72,
];

pub const ONE: i128 = 1_0000000;
/// Blend's rates have twelve decimals.
const RATE: i128 = 1_000_000_000_000;

/// Blend's request types.
pub const SUPPLY: u32 = 0;
pub const WITHDRAW: u32 = 1;
pub const SUPPLY_COLLATERAL: u32 = 2;
pub const WITHDRAW_COLLATERAL: u32 = 3;
pub const BORROW: u32 = 4;
pub const REPAY: u32 = 5;
pub const FILL_LIQUIDATION: u32 = 6;
pub const FILL_BAD_DEBT: u32 = 7;
pub const FILL_INTEREST: u32 = 8;
pub const CANCEL_AUCTION: u32 = 9;

/// Pool statuses its admin can set.
pub const ON_ICE: u32 = 2;
pub const FROZEN: u32 = 4;

/// The rule that the account's constructor makes for the owner's own key.
pub const OWNER_RULE: u32 = 0;

/// The guard's limits. The account lets the pool pull the same amounts in total.
pub const USDC_CAP: i128 = 300 * ONE;
pub const XLM_CAP: i128 = 500 * ONE;
pub const COLLATERAL: i128 = 10_000 * ONE;
pub const DEBT: i128 = 700 * ONE;

// The files that get deployed, not the Rust source, so these tests cover the real thing.
pub const GUARD_WASM: &[u8] = include_bytes!("../../../../wasm/blend_guard.wasm");
pub const ACCOUNT_WASM: &[u8] = include_bytes!("../../../../wasm/warden_account.wasm");
pub const ORACLE_WASM: &[u8] = include_bytes!("../../../../wasm/demo_oracle.wasm");

#[derive(Clone, Copy, PartialEq)]
pub enum Rule {
    /// Rule W with the guard.
    Guarded,
    /// The same rule with no policy: the setup OpenZeppelin issue #1016 warns about.
    Unguarded,
}

pub struct World<'a> {
    pub e: Env,
    pub pool: Address,
    pub pool_client: pool::Client<'a>,
    pub oracle: DemoOracleClient<'a>,
    pub usdc: Address,
    pub xlm: Address,
    pub blnd: Address,
    pub account: Address,
    pub owner: Key,
    pub keeper: Key,
    /// Where stolen money would go. A contract address, because a plain account
    /// cannot receive an issued asset without opening a trustline first.
    pub thief: Address,
    pub guard: BlendGuardClient<'a>,
    pub rule_w: u32,
    pub backstop: backstop::Client<'a>,
    pub emitter: emitter::Client<'a>,
    pub nonce: std::cell::Cell<i64>,
}

pub fn reserve(index: u32, c_factor: u32, l_factor: u32) -> pool::ReserveConfig {
    pool::ReserveConfig {
        decimals: 7,
        c_factor,
        l_factor,
        util: 0_7500000,
        max_util: 0_9500000,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        index,
        supply_cap: 100_000_000 * ONE,
        enabled: true,
    }
}

impl<'a> World<'a> {
    pub fn new(rule: Rule) -> Self {
        let e = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        e.mock_all_auths();
        e.ledger().set_network_id(TESTNET_ID);
        e.ledger().set_timestamp(1_766_000_000);
        e.ledger().set_sequence_number(100);

        let admin = Address::generate(&e);
        let token = || e.register_stellar_asset_contract_v2(admin.clone()).address();
        let (blnd, usdc, xlm) = (token(), token(), token());
        let (backstop, emitter, factory) = deploy_blend(&e, &admin, &blnd, &usdc);

        let oracle = DemoOracleClient::new(&e, &e.register(ORACLE_WASM, (admin.clone(),)));
        oracle.set_price(&usdc, &ONE);
        oracle.set_price(&xlm, &0_1200000);

        let pool = factory.deploy(
            &admin,
            &String::from_str(&e, "warden"),
            // Fixed, so the pool's address and the pinned signatures stay the same.
            &BytesN::from_array(&e, &[7; 32]),
            &oracle.address,
            &0_1000000,
            &4,
            &ONE,
        );
        let pool_client = pool::Client::new(&e, &pool);
        pool_client.queue_set_reserve(&usdc, &reserve(0, 0_9500000, 0_9500000));
        pool_client.set_reserve(&usdc);
        pool_client.queue_set_reserve(&xlm, &reserve(1, 0_7500000, 0_7500000));
        pool_client.set_reserve(&xlm);
        pool_client.set_emissions_config(&vec![
            &e,
            pool::ReserveEmissionMetadata { res_index: 0, res_type: 0, share: 0_5000000 },
            pool::ReserveEmissionMetadata { res_index: 1, res_type: 1, share: 0_5000000 },
        ]);
        backstop.deposit(&admin, &pool, &(50_000 * ONE));
        pool_client.set_status(&3);
        pool_client.update_status();
        pool_client.set_status(&0);

        let lender = Address::generate(&e);
        StellarAssetClient::new(&e, &usdc).mint(&lender, &(10_000 * ONE));
        pool_client.submit(&lender, &lender, &lender, &vec![&e, request(SUPPLY, &usdc, 5_000 * ONE)]);

        let (owner, keeper) = (Key::new(&e, 1), Key::new(&e, 2));
        let account = e.register(ACCOUNT_WASM, (Signer::Delegated(owner.address.clone()),));
        let guard = BlendGuardClient::new(&e, &e.register(GUARD_WASM, ()));

        StellarAssetClient::new(&e, &xlm).mint(&account, &(11_000 * ONE));
        StellarAssetClient::new(&e, &usdc).mint(&account, &(1_000 * ONE));
        pool_client.submit(
            &account,
            &account,
            &account,
            &vec![&e, request(SUPPLY_COLLATERAL, &xlm, COLLATERAL), request(BORROW, &usdc, DEBT)],
        );
        let live_until = e.ledger().sequence() + 40_000;
        TokenClient::new(&e, &usdc).approve(&account, &pool, &USDC_CAP, &live_until);
        TokenClient::new(&e, &xlm).approve(&account, &pool, &XLM_CAP, &live_until);

        let params = WardenParams {
            pool: pool.clone(),
            repay: Map::from_array(&e, [(usdc.clone(), USDC_CAP)]),
            collateral: Map::from_array(&e, [(xlm.clone(), XLM_CAP)]),
            max_requests: 4,
            allow_claim: true,
        };
        let policies: Map<Address, Val> = match rule {
            Rule::Guarded => Map::from_array(&e, [(guard.address.clone(), params.into_val(&e))]),
            Rule::Unguarded => Map::new(&e),
        };
        let rule_w = WardenAccountClient::new(&e, &account)
            .add_context_rule(
                &ContextRuleType::CallContract(pool.clone()),
                &String::from_str(&e, "BlendWarden"),
                &Some(e.ledger().sequence() + 40_000),
                &vec![&e, Signer::Delegated(keeper.address.clone())],
                &policies,
            )
            .id;
        e.set_auths(&[]);

        World {
            thief: Address::generate(&e),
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
            emitter,
            nonce: std::cell::Cell::new(1),
        }
    }

    /// Signs one contract call for the account and arms it for the next call.
    pub fn sign(&self, signer: &Key, rule_id: u32, contract: &Address, name: &str, args: std::vec::Vec<ScVal>) {
        self.sign_tree(signer, std::vec![rule_id], invocation(contract, name, args));
    }

    /// Signs a call together with the calls it makes, naming one rule for each.
    pub fn sign_tree(&self, signer: &Key, rule_ids: std::vec::Vec<u32>, call: SorobanAuthorizedInvocation) {
        let auth = Auth { account: self.account.clone(), rule_ids, signer: Some(signer), signed_by: None };
        auth.set(&self.e, self.next_nonce(), call);
    }

    pub fn next_nonce(&self) -> i64 {
        self.nonce.replace(self.nonce.get() + 2)
    }

    pub fn list(&self, requests: &[pool::Request]) -> Vec<pool::Request> {
        Vec::from_slice(&self.e, requests)
    }

    pub fn submit_args(&self, to: &Address, list: &Vec<pool::Request>) -> std::vec::Vec<ScVal> {
        let (e, a) = (&self.e, &self.account);
        std::vec![scval(e, a.clone()), scval(e, a.clone()), scval(e, to.clone()), scval(e, list.clone())]
    }

    /// The result of a `try_` call, or who refused it.
    pub fn outcome<T, C, E>(&self, result: Result<Result<T, C>, E>) -> Result<T, Refusal> {
        match result {
            Ok(Ok(value)) => Ok(value),
            _ => Err(Refusal::of_last_call(&self.e, &self.guard.address, &self.account, &self.pool)),
        }
    }

    /// The keeper's call, signed by the keeper alone under one of its rules. Blend sends
    /// whatever the requests take out of the pool to `to`.
    pub fn submit_under(&self, rule_id: u32, to: &Address, requests: &[pool::Request]) -> Result<(), Refusal> {
        let list = self.list(requests);
        self.sign(&self.keeper, rule_id, &self.pool, "submit_with_allowance", self.submit_args(to, &list));
        self.outcome(self.pool_client.try_submit_with_allowance(&self.account, &self.account, to, &list)).map(drop)
    }

    pub fn keeper_submit_to(&self, to: &Address, requests: &[pool::Request]) -> Result<(), Refusal> {
        self.submit_under(self.rule_w, to, requests)
    }

    pub fn keeper_submit(&self, requests: &[pool::Request]) -> Result<(), Refusal> {
        self.keeper_submit_to(&self.account, requests)
    }

    /// One unit of the collateral, back to the account. It makes Blend check the loan's health.
    pub fn closing(&self) -> pool::Request {
        request(WITHDRAW_COLLATERAL, &self.xlm, 1)
    }

    /// The keeper's usual call: the requests, and the closing request after them.
    pub fn keeper_submit_closed(&self, requests: &[pool::Request]) -> Result<(), Refusal> {
        self.keeper_submit(&[requests, &[self.closing()]].concat())
    }

    /// Collects the account's BLND rewards, signed by the keeper alone.
    pub fn keeper_claim(&self, to: &Address) -> Result<(), Refusal> {
        let (e, ids) = (&self.e, vec![&self.e, 0u32, 3u32]);
        let args = std::vec![scval(e, self.account.clone()), scval(e, ids.clone()), scval(e, to.clone())];
        self.sign(&self.keeper, self.rule_w, &self.pool, "claim", args);
        self.outcome(self.pool_client.try_claim(&self.account, &ids, to)).map(drop)
    }

    /// A signed attempt to give `keys` a new rule on the account. Returns the rule's id.
    pub fn add_rule_as(
        &self,
        (signer, rule_id): (&Key, u32),
        kind: ContextRuleType,
        keys: &[&Key],
        policies: Map<Address, Val>,
    ) -> Result<u32, Refusal> {
        let e = &self.e;
        let name = String::from_str(e, "Extra");
        let signers = Vec::from_iter(e, keys.iter().map(|key| Signer::Delegated(key.address.clone())));
        let until: Option<u32> = None;
        let args = std::vec![
            scval(e, kind.clone()),
            scval(e, name.clone()),
            scval(e, until),
            scval(e, signers.clone()),
            scval(e, policies.clone())
        ];
        self.sign(signer, rule_id, &self.account, "add_context_rule", args);
        let account = WardenAccountClient::new(e, &self.account);
        self.outcome(account.try_add_context_rule(&kind, &name, &until, &signers, &policies)).map(|rule| rule.id)
    }

    /// The owner gives the keeper key one more rule.
    pub fn add_keeper_rule(&self, covers: &Address, policies: Map<Address, Val>) -> u32 {
        let kind = ContextRuleType::CallContract(covers.clone());
        self.add_rule_as((&self.owner, OWNER_RULE), kind, &[&self.keeper], policies).unwrap()
    }

    /// Runs a step that is not under test, such as the pool admin's, without signatures.
    pub fn unsigned<T>(&self, step: impl FnOnce() -> T) -> T {
        self.e.mock_all_auths();
        let result = step();
        self.e.set_auths(&[]);
        result
    }

    pub fn mint(&self, token: &Address, to: &Address, amount: i128) {
        self.unsigned(|| StellarAssetClient::new(&self.e, token).mint(to, &amount));
    }

    /// Replaces what the pool may still pull from the account's wallet.
    pub fn owner_allows(&self, token: &Address, amount: i128) {
        let until = self.e.ledger().sequence() + 40_000;
        self.unsigned(|| TokenClient::new(&self.e, token).approve(&self.account, &self.pool, &amount, &until));
    }

    pub fn balance(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.e, token).balance(who)
    }

    /// Somebody's XLM, USDC and BLND outside the pool.
    pub fn wallet(&self, who: &Address) -> [i128; 3] {
        [&self.xlm, &self.usdc, &self.blnd].map(|token| self.balance(token, who))
    }

    /// (collateral XLM, USDC debt) in token units, from the pool's own rates.
    pub fn position(&self) -> (i128, i128) {
        let positions = self.pool_client.get_positions(&self.account);
        let rate = |asset: &Address| self.pool_client.get_reserve(asset).data;
        let collateral = positions.collateral.get(1).unwrap_or(0) * rate(&self.xlm).b_rate / RATE;
        let debt = positions.liabilities.get(0).unwrap_or(0) * rate(&self.usdc).d_rate / RATE;
        (collateral, debt)
    }

    /// What the account holds of XLM, USDC and BLND: its wallet, plus what it lent to
    /// the pool, minus what it owes.
    pub fn holdings(&self) -> [i128; 3] {
        let positions = self.pool_client.get_positions(&self.account);
        let in_pool = |asset: &Address, index: u32| {
            let data = self.pool_client.get_reserve(asset).data;
            let lent = positions.collateral.get(index).unwrap_or(0) + positions.supply.get(index).unwrap_or(0);
            let owed = positions.liabilities.get(index).unwrap_or(0);
            lent * data.b_rate / RATE - owed * data.d_rate / RATE
        };
        let [xlm, usdc, blnd] = self.wallet(&self.account);
        [xlm + in_pool(&self.xlm, 1), usdc + in_pool(&self.usdc, 0), blnd]
    }

    /// Effective collateral over effective debt, times 10^7.
    pub fn health(&self) -> i128 {
        let (collateral, debt) = self.position();
        let effective_collateral = collateral * self.xlm_price() / ONE * 75 / 100;
        let effective_debt = debt * 100 / 95;
        effective_collateral * ONE / effective_debt
    }

    pub fn xlm_price(&self) -> i128 {
        self.oracle.lastprice(&Asset::Stellar(self.xlm.clone())).unwrap().price
    }

    pub fn set_xlm_price(&self, price: i128) {
        self.unsigned(|| self.oracle.set_price(&self.xlm, &price));
    }

    pub fn set_status(&self, status: u32) {
        self.unsigned(|| self.pool_client.set_status(&status));
    }

    /// Others borrow nearly all of the pool's XLM, and a day of interest does the rest.
    pub fn lend_out_all_xlm(&self) {
        let (lender, borrower) = (Address::generate(&self.e), Address::generate(&self.e));
        self.mint(&self.xlm, &lender, 1_000 * ONE);
        self.mint(&self.usdc, &borrower, 5_000 * ONE);
        let submit = |who: &Address, requests: &[pool::Request]| {
            self.unsigned(|| self.pool_client.submit(who, who, who, &self.list(requests)))
        };
        submit(&lender, &[request(SUPPLY, &self.xlm, 1_000 * ONE)]);
        submit(
            &borrower,
            &[request(SUPPLY_COLLATERAL, &self.usdc, 5_000 * ONE), request(BORROW, &self.xlm, 9_999 * ONE)],
        );
        submit(&lender, &[request(WITHDRAW, &self.xlm, 1_000 * ONE)]);
        self.pass_ledgers(17_280);
    }

    /// Five seconds per ledger, as on the network.
    pub fn pass_ledgers(&self, count: u32) {
        self.e.ledger().with_mut(|l| {
            l.sequence_number += count;
            l.timestamp += 5 * u64::from(count);
        });
    }

    /// Puts a share of a loan up for auction: its collateral against its USDC debt.
    /// Anyone may do that, but Blend only accepts it for an unhealthy loan and a fitting share.
    pub fn open_auction(&self, borrower: &Address, percent: u32) -> bool {
        let collateral = self.pool_client.get_positions(borrower).collateral;
        let mut lot = Vec::new(&self.e);
        for (index, asset) in self.pool_client.get_reserve_list().iter().enumerate() {
            if collateral.contains_key(index as u32) {
                lot.push_back(asset);
            }
        }
        let bid = vec![&self.e, self.usdc.clone()];
        self.pool_client.try_new_auction(&0, borrower, &bid, &lot, &percent).is_ok()
    }

    /// The same with the largest share Blend accepts.
    pub fn open_largest_auction(&self, borrower: &Address) {
        assert!((1..=100).rev().any(|percent| self.open_auction(borrower, percent)), "the loan can be liquidated");
    }

    pub fn has_auction(&self) -> bool {
        self.pool_client.try_get_auction(&0, &self.account).is_ok()
    }

    /// One week of BLND emissions reaching the pool's users.
    pub fn accrue_emissions(&self) {
        let week = || {
            self.e.ledger().with_mut(|l| {
                l.timestamp += 7 * 24 * 60 * 60 + 1;
                l.sequence_number += 1_000;
            })
        };
        self.unsigned(|| {
            self.backstop.add_reward(&self.pool, &None);
            // The first round only starts the backstop's clock.
            for _ in 0..2 {
                week();
                self.emitter.distribute();
                self.backstop.distribute();
            }
            self.pool_client.gulp_emissions();
            week();
        });
    }
}

pub fn request(request_type: u32, address: &Address, amount: i128) -> pool::Request {
    pool::Request { request_type, address: address.clone(), amount }
}

/// `BlendFixture::deploy` from blend-contract-sdk 2.25.0, on soroban-sdk 28.
fn deploy_blend<'a>(
    e: &Env,
    admin: &Address,
    blnd: &Address,
    usdc: &Address,
) -> (backstop::Client<'a>, emitter::Client<'a>, pool_factory::Client<'a>) {
    e.cost_estimate().budget().reset_unlimited();
    let emitter = e.register(emitter::WASM, ());
    let (backstop, factory) = (Address::generate(e), Address::generate(e));
    let comet = e.register(comet::WASM, ());
    StellarAssetClient::new(e, blnd).mint(admin, &(1_000 * ONE * 2_001));
    StellarAssetClient::new(e, usdc).mint(admin, &(25 * ONE * 2_001));
    let comet_client = comet::Client::new(e, &comet);
    comet_client.init(
        admin,
        &vec![e, blnd.clone(), usdc.clone()],
        &vec![e, 0_8000000, 0_2000000],
        &vec![e, 1_000 * ONE, 25 * ONE],
        &0_0030000,
    );
    comet_client.join_pool(&(199_900 * ONE), &vec![e, 1_000 * ONE * 2_000, 25 * ONE * 2_000], admin);
    StellarAssetClient::new(e, blnd).set_admin(&emitter);
    emitter::Client::new(e, &emitter).initialize(blnd, &backstop, &comet);
    e.register_at(
        &backstop,
        backstop::WASM,
        (comet, emitter.clone(), blnd.clone(), usdc.clone(), factory.clone(), Vec::<(Address, i128)>::new(e)),
    );
    let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
    let meta = pool_factory::PoolInitMeta { backstop: backstop.clone(), blnd_id: blnd.clone(), pool_hash };
    e.register_at(&factory, pool_factory::WASM, (meta,));
    e.cost_estimate().budget().reset_default();
    (backstop::Client::new(e, &backstop), emitter::Client::new(e, &emitter), pool_factory::Client::new(e, &factory))
}
