//! A Blend v2 deployment on the test host, set up like the mainnet Fixed v2.1
//! pool (XLM collateral factor 0.75, USDC liability factor 0.95), with a smart
//! account that supplied 10,000 XLM at $0.12 and borrowed 700 USDC.
//!
//! Setup runs with mocked authorization. Every test then calls the pool with
//! signed authorization entries only.

use blend_guard::{BlendGuardClient, WardenParams};
use demo_oracle::{Asset, DemoOracleClient};
use harness::{backstop, comet, emitter, pool, pool_factory};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, Map, String, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRuleType, Signer};
use warden_account::WardenAccountClient;

use crate::signing::{invocation, scval, Auth, Key};

/// SHA-256 of "Test SDF Network ; September 2015".
const TESTNET_ID: [u8; 32] = [
    0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd, 0x44, 0xb3, 0x3f, 0xbb,
    0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec, 0xd4, 0x72,
];

pub const ONE: i128 = 1_0000000;
pub const SUPPLY: u32 = 0;
pub const SUPPLY_COLLATERAL: u32 = 2;
pub const WITHDRAW_COLLATERAL: u32 = 3;
pub const BORROW: u32 = 4;
pub const REPAY: u32 = 5;
pub const CANCEL_AUCTION: u32 = 9;

/// Blend pool error codes.
pub const INVALID_POOL_STATUS: u32 = 1206;
pub const AUCTION_IN_PROGRESS: u32 = 1212;

pub const USDC_CAP: i128 = 300 * ONE;
pub const XLM_CAP: i128 = 500 * ONE;
pub const COLLATERAL: i128 = 10_000 * ONE;
pub const DEBT: i128 = 700 * ONE;

// The files that get deployed, not the Rust source, so these tests cover the real thing.
const GUARD_WASM: &[u8] = include_bytes!("../../../../wasm/blend_guard.wasm");
const ACCOUNT_WASM: &[u8] = include_bytes!("../../../../wasm/warden_account.wasm");
const ORACLE_WASM: &[u8] = include_bytes!("../../../../wasm/demo_oracle.wasm");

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
    backstop: backstop::Client<'a>,
    emitter: emitter::Client<'a>,
    nonce: std::cell::Cell<i64>,
}

fn reserve(index: u32, c_factor: u32, l_factor: u32) -> pool::ReserveConfig {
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
            caps: Map::from_array(&e, [(usdc.clone(), USDC_CAP), (xlm.clone(), XLM_CAP)]),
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
    pub fn sign(
        &self,
        signer: &Key,
        rule_id: u32,
        contract: &Address,
        name: &str,
        args: std::vec::Vec<soroban_sdk::xdr::ScVal>,
    ) {
        let auth = Auth { account: self.account.clone(), rule_id, signer: Some(signer), signed_by: None };
        auth.set(&self.e, self.next_nonce(), invocation(contract, name, args));
    }

    pub fn next_nonce(&self) -> i64 {
        self.nonce.replace(self.nonce.get() + 2)
    }

    pub fn list(&self, requests: &[pool::Request]) -> Vec<pool::Request> {
        let mut list = Vec::new(&self.e);
        requests.iter().for_each(|r| list.push_back(r.clone()));
        list
    }

    pub fn submit_args(&self, to: &Address, list: &Vec<pool::Request>) -> std::vec::Vec<soroban_sdk::xdr::ScVal> {
        let (e, a) = (&self.e, &self.account);
        std::vec![scval(e, a.clone()), scval(e, a.clone()), scval(e, to.clone()), scval(e, list.clone())]
    }

    /// The keeper's call, signed by the keeper alone, sending any refund to `to`.
    pub fn keeper_submit_to(&self, to: &Address, requests: &[pool::Request]) -> bool {
        self.keeper_try(to, requests).is_ok()
    }

    /// Same call, with the contract error code when the pool refuses it.
    pub fn keeper_try(&self, to: &Address, requests: &[pool::Request]) -> Result<(), Option<soroban_sdk::Error>> {
        let list = self.list(requests);
        self.sign(&self.keeper, self.rule_w, &self.pool, "submit_with_allowance", self.submit_args(to, &list));
        match self.pool_client.try_submit_with_allowance(&self.account, &self.account, to, &list) {
            Ok(_) => Ok(()),
            Err(error) => Err(error.ok()),
        }
    }

    pub fn keeper_submit(&self, requests: &[pool::Request]) -> bool {
        self.keeper_submit_to(&self.account.clone(), requests)
    }

    pub fn balance(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.e, token).balance(who)
    }

    /// (collateral XLM, USDC debt) in token units, from the pool's own rates.
    pub fn position(&self) -> (i128, i128) {
        let positions = self.pool_client.get_positions(&self.account);
        let rate = |asset: &Address| self.pool_client.get_reserve(asset).data;
        let collateral = positions.collateral.get(1).unwrap_or(0) * rate(&self.xlm).b_rate / 1_000_000_000_000;
        let debt = positions.liabilities.get(0).unwrap_or(0) * rate(&self.usdc).d_rate / 1_000_000_000_000;
        (collateral, debt)
    }

    /// Everything the account owns of one asset: wallet, plus what it lent to the
    /// pool, minus what it owes.
    pub fn net_holding(&self, asset: &Address, index: u32) -> i128 {
        let positions = self.pool_client.get_positions(&self.account);
        let data = self.pool_client.get_reserve(asset).data;
        let lent = positions.collateral.get(index).unwrap_or(0) + positions.supply.get(index).unwrap_or(0);
        let owed = positions.liabilities.get(index).unwrap_or(0);
        self.balance(asset, &self.account) + lent * data.b_rate / 1_000_000_000_000
            - owed * data.d_rate / 1_000_000_000_000
    }

    /// Effective collateral over effective debt, times 10^7.
    pub fn health(&self) -> i128 {
        let (collateral, debt) = self.position();
        let price = self.oracle.lastprice(&Asset::Stellar(self.xlm.clone())).unwrap().price;
        let effective_collateral = collateral * price / ONE * 75 / 100;
        let effective_debt = debt * 100 / 95;
        effective_collateral * ONE / effective_debt
    }

    pub fn set_xlm_price(&self, price: i128) {
        self.e.mock_all_auths();
        self.oracle.set_price(&self.xlm, &price);
        self.e.set_auths(&[]);
    }

    pub fn set_status(&self, status: u32) {
        self.e.mock_all_auths();
        self.pool_client.set_status(&status);
        self.e.set_auths(&[]);
    }

    pub fn open_auction(&self, percent: u32) {
        let (bid, lot) = (vec![&self.e, self.usdc.clone()], vec![&self.e, self.xlm.clone()]);
        self.pool_client.new_auction(&0, &self.account, &bid, &lot, &percent);
    }

    pub fn has_auction(&self) -> bool {
        self.pool_client.try_get_auction(&0, &self.account).is_ok()
    }

    /// One week of BLND emissions reaching the pool's users.
    pub fn accrue_emissions(&self) {
        let e = &self.e;
        e.mock_all_auths();
        let week = |e: &Env| {
            e.ledger().with_mut(|l| {
                l.timestamp += 7 * 24 * 60 * 60 + 1;
                l.sequence_number += 1_000;
            })
        };
        self.backstop.add_reward(&self.pool, &None);
        // The first round only starts the backstop's clock.
        for _ in 0..2 {
            week(e);
            self.emitter.distribute();
            self.backstop.distribute();
        }
        self.pool_client.gulp_emissions();
        week(e);
        e.set_auths(&[]);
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
