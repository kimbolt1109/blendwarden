extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext, ContractExecutable, CreateContractHostFnContext},
    testutils::{Address as _, EnvTestConfig, Events as _},
    vec, Address, BytesN, Env, Error, IntoVal, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{
    rules::{check_requests, DELETE_LIQUIDATION_AUCTION, MAX_REQUESTS, REPAY, SUPPLY_COLLATERAL},
    BlendGuard, BlendGuardClient, GuardError, Request, WardenParams,
};

const RULE: u32 = 7;
const CAP: i128 = 150_0000000;

struct Fixture<'a> {
    e: Env,
    guard: BlendGuardClient<'a>,
    account: Address,
    keeper: Address,
    usdc: Address,
    params: WardenParams,
}

fn rule(e: &Env, id: u32, context_type: ContextRuleType, keeper: &Address) -> ContextRule {
    ContextRule {
        id,
        context_type,
        name: String::from_str(e, "BlendWarden"),
        signers: vec![e, Signer::Delegated(keeper.clone())],
        signer_ids: vec![e, 0],
        policies: Vec::new(e),
        policy_ids: Vec::new(e),
        valid_until: None,
    }
}

fn fixture<'a>(allow_claim: bool) -> Fixture<'a> {
    let e = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    e.mock_all_auths();
    let guard = BlendGuardClient::new(&e, &e.register(BlendGuard, ()));
    let (account, keeper, usdc, pool) =
        (Address::generate(&e), Address::generate(&e), Address::generate(&e), Address::generate(&e));
    let params = WardenParams {
        pool: pool.clone(),
        caps: Map::from_array(&e, [(usdc.clone(), CAP)]),
        max_requests: 4,
        allow_claim,
    };
    let f = Fixture { e, guard, account, keeper, usdc, params };
    f.guard.install(&f.params, &f.rule_w(), &f.account);
    f
}

impl Fixture<'_> {
    fn rule_w(&self) -> ContextRule {
        rule(&self.e, RULE, ContextRuleType::CallContract(self.params.pool.clone()), &self.keeper)
    }

    fn req(&self, request_type: u32, address: &Address, amount: i128) -> Request {
        Request { request_type, address: address.clone(), amount }
    }

    fn call(&self, contract: &Address, fn_name: &str, args: Vec<Val>) -> Context {
        Context::Contract(ContractContext { contract: contract.clone(), fn_name: Symbol::new(&self.e, fn_name), args })
    }

    fn submit(&self, requests: &[Request]) -> Context {
        let a = &self.account;
        self.submit_as(a, a, a, requests)
    }

    fn submit_as(&self, from: &Address, spender: &Address, to: &Address, requests: &[Request]) -> Context {
        let mut list = Vec::new(&self.e);
        requests.iter().for_each(|r| list.push_back(r.clone()));
        let args = (from.clone(), spender.clone(), to.clone(), list).into_val(&self.e);
        self.call(&self.params.pool, "submit_with_allowance", args)
    }

    fn enforce(&self, context: Context) -> Result<(), Error> {
        let signers = vec![&self.e, Signer::Delegated(self.keeper.clone())];
        self.enforce_with(context, signers, self.rule_w())
    }

    fn enforce_with(&self, context: Context, signers: Vec<Signer>, rule: ContextRule) -> Result<(), Error> {
        match self.guard.try_enforce(&context, &signers, &rule, &self.account) {
            Ok(_) => Ok(()),
            Err(error) => Err(error.expect("contract error")),
        }
    }
}

fn refused(error: GuardError) -> Result<(), Error> {
    Err(Error::from_contract_error(error as u32))
}

#[test]
fn accepts_repay_collateral_and_cancel_for_the_account_itself() {
    let f = fixture(false);
    let (u, a) = (&f.usdc, &f.account);
    assert_eq!(f.enforce(f.submit(&[f.req(REPAY, u, CAP)])), Ok(()));
    assert_eq!(f.enforce(f.submit(&[f.req(SUPPLY_COLLATERAL, u, 1)])), Ok(()));
    let cancel = f.req(DELETE_LIQUIDATION_AUCTION, a, 0);
    assert_eq!(f.enforce(f.submit(&[f.req(REPAY, u, 5), cancel.clone()])), Ok(()));
    assert_eq!(f.enforce(f.submit(&[cancel])), Ok(()));
}

#[test]
fn e1_not_installed() {
    let f = fixture(false);
    let other = rule(&f.e, RULE + 1, ContextRuleType::CallContract(f.params.pool.clone()), &f.keeper);
    let signers = vec![&f.e, Signer::Delegated(f.keeper.clone())];
    let context = f.submit(&[f.req(REPAY, &f.usdc, 1)]);
    assert_eq!(f.enforce_with(context, signers, other), refused(GuardError::NotInstalled));
}

#[test]
fn e2_no_signer() {
    let f = fixture(false);
    let context = f.submit(&[f.req(REPAY, &f.usdc, 1)]);
    assert_eq!(f.enforce_with(context, Vec::new(&f.e), f.rule_w()), refused(GuardError::NoSigner));
}

#[test]
fn e3_wrong_contract() {
    let f = fixture(false);
    let other = Address::generate(&f.e);
    assert_eq!(f.enforce(f.call(&other, "submit_with_allowance", Vec::new(&f.e))), refused(GuardError::WrongContract));
    let create = Context::CreateContractHostFn(CreateContractHostFnContext {
        executable: ContractExecutable::Wasm(BytesN::from_array(&f.e, &[0; 32])),
        salt: BytesN::from_array(&f.e, &[0; 32]),
    });
    assert_eq!(f.enforce(create), refused(GuardError::WrongContract));
}

#[test]
fn e4_wrong_function() {
    let f = fixture(false);
    let args = |f: &Fixture| f.submit(&[f.req(REPAY, &f.usdc, 1)]);
    let Context::Contract(call) = args(&f) else { unreachable!() };
    for name in ["submit", "flash_loan", "withdraw", "set_status", "claim"] {
        assert_eq!(
            f.enforce(f.call(&f.params.pool, name, call.args.clone())),
            refused(GuardError::WrongFunction),
            "{name}"
        );
    }
}

#[test]
fn e5_wrong_arity() {
    let f = fixture(true);
    let a = f.account.clone();
    let short: Vec<Val> = (a.clone(), a.clone(), a.clone()).into_val(&f.e);
    assert_eq!(f.enforce(f.call(&f.params.pool, "submit_with_allowance", short)), refused(GuardError::WrongArity));
    let long: Vec<Val> = (a.clone(), vec![&f.e, 0u32], a.clone(), a).into_val(&f.e);
    assert_eq!(f.enforce(f.call(&f.params.pool, "claim", long)), refused(GuardError::WrongArity));
}

#[test]
fn e6_not_self_in_any_position() {
    let f = fixture(true);
    let (a, k, r) = (&f.account, &f.keeper, [f.req(REPAY, &f.usdc, 1)]);
    for context in [f.submit_as(k, a, a, &r), f.submit_as(a, k, a, &r), f.submit_as(a, a, k, &r)] {
        assert_eq!(f.enforce(context), refused(GuardError::NotSelf));
    }
    let claim = |from: &Address, to: &Address| {
        f.call(&f.params.pool, "claim", (from.clone(), vec![&f.e, 0u32], to.clone()).into_val(&f.e))
    };
    assert_eq!(f.enforce(claim(a, a)), Ok(()));
    assert_eq!(f.enforce(claim(a, k)), refused(GuardError::NotSelf));
    assert_eq!(f.enforce(claim(k, a)), refused(GuardError::NotSelf));
    let not_an_address: Vec<Val> = (1u32, a.clone(), a.clone(), Vec::<Request>::new(&f.e)).into_val(&f.e);
    assert_eq!(
        f.enforce(f.call(&f.params.pool, "submit_with_allowance", not_an_address)),
        refused(GuardError::NotSelf)
    );
}

#[test]
fn e7_bad_requests() {
    let f = fixture(false);
    let a = f.account.clone();
    let not_a_list: Vec<Val> = (a.clone(), a.clone(), a.clone(), 5u32).into_val(&f.e);
    assert_eq!(
        f.enforce(f.call(&f.params.pool, "submit_with_allowance", not_a_list)),
        refused(GuardError::BadRequests)
    );
}

/// A list whose *elements* have the wrong shape must not slip through: the SDK
/// decodes `Vec<T>` lazily, element by element.
#[test]
fn e7_wrong_element_shape_is_refused() {
    let f = fixture(false);
    let a = f.account.clone();
    let wrong: Vec<Val> = (a.clone(), a.clone(), a, vec![&f.e, 5u32, 6u32]).into_val(&f.e);
    let context = f.call(&f.params.pool, "submit_with_allowance", wrong);
    assert_eq!(f.enforce(context), refused(GuardError::BadRequests));
}

#[test]
fn e8_request_count() {
    let f = fixture(false);
    assert_eq!(f.enforce(f.submit(&[])), refused(GuardError::RequestCount));
    let r = f.req(REPAY, &f.usdc, 1);
    assert_eq!(f.enforce(f.submit(&[r.clone(), r.clone(), r.clone(), r.clone()])), Ok(()));
    assert_eq!(
        f.enforce(f.submit(&[r.clone(), r.clone(), r.clone(), r.clone(), r])),
        refused(GuardError::RequestCount)
    );
}

#[test]
fn e9_every_other_request_type_is_refused() {
    let f = fixture(false);
    for t in (0..=20).filter(|t| ![SUPPLY_COLLATERAL, REPAY, DELETE_LIQUIDATION_AUCTION].contains(t)) {
        assert_eq!(f.enforce(f.submit(&[f.req(t, &f.usdc, 1)])), refused(GuardError::TypeNotAllowed), "type {t}");
        let hidden = [f.req(REPAY, &f.usdc, 1), f.req(t, &f.usdc, 1)];
        assert_eq!(f.enforce(f.submit(&hidden)), refused(GuardError::TypeNotAllowed), "type {t} after a repay");
    }
}

#[test]
fn e10_reserve_without_a_cap() {
    let f = fixture(false);
    let other = Address::generate(&f.e);
    assert_eq!(f.enforce(f.submit(&[f.req(REPAY, &other, 1)])), refused(GuardError::ReserveNotAllowed));
}

#[test]
fn e11_amount_and_split_amounts() {
    let f = fixture(false);
    for amount in [0, -1, i128::MIN, CAP + 1, i128::MAX] {
        assert_eq!(f.enforce(f.submit(&[f.req(REPAY, &f.usdc, amount)])), refused(GuardError::AmountOutOfRange));
    }
    let half = CAP / 2;
    let fits = [f.req(REPAY, &f.usdc, half), f.req(SUPPLY_COLLATERAL, &f.usdc, CAP - half)];
    assert_eq!(f.enforce(f.submit(&fits)), Ok(()));
    let split = [f.req(REPAY, &f.usdc, CAP), f.req(SUPPLY_COLLATERAL, &f.usdc, 1)];
    assert_eq!(f.enforce(f.submit(&split)), refused(GuardError::AmountOutOfRange), "the cap covers the whole call");
}

#[test]
fn e12_cancel_must_be_last_empty_and_for_the_account() {
    let f = fixture(false);
    let (u, a) = (&f.usdc, &f.account);
    let cancel = f.req(DELETE_LIQUIDATION_AUCTION, a, 0);
    let cases = [
        std::vec![cancel.clone(), f.req(REPAY, u, 1)],
        std::vec![cancel.clone(), cancel.clone()],
        std::vec![f.req(DELETE_LIQUIDATION_AUCTION, a, 1)],
        std::vec![f.req(DELETE_LIQUIDATION_AUCTION, &f.keeper, 0)],
    ];
    for case in cases {
        assert_eq!(f.enforce(f.submit(&case)), refused(GuardError::BadCancel));
    }
}

#[test]
fn install_refuses_bad_parameters_and_the_wrong_rule_type() {
    let f = fixture(false);
    let invalid = Error::from_contract_error(GuardError::InvalidParams as u32);
    let good = &f.params;
    let mut many = good.caps.clone();
    (0..MAX_REQUESTS).for_each(|_| many.set(Address::generate(&f.e), 1));
    let bad = [
        WardenParams { caps: Map::new(&f.e), ..good.clone() },
        WardenParams { caps: Map::from_array(&f.e, [(f.usdc.clone(), 0)]), ..good.clone() },
        WardenParams { caps: many, ..good.clone() },
        WardenParams { max_requests: 0, ..good.clone() },
        WardenParams { max_requests: MAX_REQUESTS + 1, ..good.clone() },
    ];
    for params in bad {
        assert_eq!(f.guard.try_install(&params, &f.rule_w(), &f.account).unwrap_err().unwrap(), invalid);
    }
    for context_type in [ContextRuleType::Default, ContextRuleType::CallContract(f.usdc.clone())] {
        let r = rule(&f.e, RULE, context_type, &f.keeper);
        assert_eq!(f.guard.try_install(good, &r, &f.account).unwrap_err().unwrap(), invalid);
    }
}

#[test]
fn set_params_changes_caps_but_never_the_pool() {
    let f = fixture(false);
    let lower = WardenParams { caps: Map::from_array(&f.e, [(f.usdc.clone(), 10)]), ..f.params.clone() };
    f.guard.set_params(&f.account, &RULE, &lower);
    assert_eq!(f.guard.get_params(&f.account, &RULE), Some(lower.clone()));
    assert_eq!(f.enforce(f.submit(&[f.req(REPAY, &f.usdc, 11)])), refused(GuardError::AmountOutOfRange));
    let moved = WardenParams { pool: Address::generate(&f.e), ..lower.clone() };
    assert!(f.guard.try_set_params(&f.account, &RULE, &moved).is_err());
    assert!(f.guard.try_set_params(&f.account, &(RULE + 1), &lower).is_err(), "nothing to change on another rule");
}

#[test]
fn install_change_and_uninstall_need_the_account() {
    let f = fixture(false);
    f.e.set_auths(&[]);
    assert!(f.guard.try_install(&f.params, &f.rule_w(), &f.account).is_err());
    assert!(f.guard.try_set_params(&f.account, &RULE, &f.params).is_err());
    assert!(f.guard.try_uninstall(&f.rule_w(), &f.account).is_err());
}

#[test]
fn uninstall_removes_the_parameters_and_emits() {
    let f = fixture(false);
    f.guard.uninstall(&f.rule_w(), &f.account);
    assert_eq!(f.e.events().all().events().len(), 1);
    assert_eq!(f.guard.get_params(&f.account, &RULE), None);
    assert_eq!(f.enforce(f.submit(&[f.req(REPAY, &f.usdc, 1)])), refused(GuardError::NotInstalled));
    assert!(f.guard.try_uninstall(&f.rule_w(), &f.account).is_err());
}

/// SplitMix64: seeded, so a failure is reproducible.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn pick<T: Clone>(&mut self, items: &[T]) -> T {
        items[(self.next() % items.len() as u64) as usize].clone()
    }
}

/// The rules written a second time, as whole-list statements instead of a loop,
/// so that a slip in one version shows up as a disagreement.
fn allowed(params: &WardenParams, account: &Address, list: &[Request]) -> bool {
    let is_move = |r: &Request| r.request_type == SUPPLY_COLLATERAL || r.request_type == REPAY;
    let count_ok = (1..=params.max_requests as usize).contains(&list.len());
    let types_ok = list.iter().all(|r| is_move(r) || r.request_type == DELETE_LIQUIDATION_AUCTION);
    let positive = list.iter().filter(|r| is_move(r)).all(|r| r.amount > 0);
    let within_caps = list.iter().filter(|r| is_move(r)).all(|r| {
        let same = list.iter().filter(|o| is_move(o) && o.address == r.address);
        let total = same.fold(0i128, |sum, o| sum.saturating_add(o.amount));
        params.caps.get(r.address.clone()).is_some_and(|cap| total <= cap)
    });
    let cancels_ok = list
        .iter()
        .enumerate()
        .filter(|(_, r)| !is_move(r))
        .all(|(i, r)| i == list.len() - 1 && r.amount == 0 && r.address == *account);
    count_ok && types_ok && positive && within_caps && cancels_ok
}

#[test]
fn random_request_lists_agree_with_the_second_implementation() {
    let e = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    e.cost_estimate().budget().reset_unlimited();
    let [account, thief, usdc, xlm, other]: [Address; 5] = core::array::from_fn(|_| Address::generate(&e));
    let params = WardenParams {
        pool: Address::generate(&e),
        caps: Map::from_array(&e, [(usdc.clone(), 100), (xlm.clone(), 40)]),
        max_requests: 4,
        allow_claim: false,
    };
    let mut rng = Rng(0x0B1E_4D3A_2026_1223);
    let (mut accepted, mut rejected) = (0u32, 0u32);
    for case in 0..20_000 {
        let len = rng.next() % 6;
        let list: std::vec::Vec<Request> = (0..len)
            .map(|_| match rng.next() % 4 {
                0 => Request {
                    request_type: (rng.next() % 12) as u32,
                    address: rng.pick(&[account.clone(), thief.clone(), usdc.clone(), xlm.clone(), other.clone()]),
                    amount: rng.pick(&[i128::MIN, -1, 0, 1, 40, 41, 100, 101, i128::MAX]),
                },
                1 => Request { request_type: DELETE_LIQUIDATION_AUCTION, address: account.clone(), amount: 0 },
                _ => Request {
                    request_type: rng.pick(&[REPAY, SUPPLY_COLLATERAL]),
                    address: rng.pick(&[usdc.clone(), xlm.clone()]),
                    amount: rng.pick(&[1, 20, 40, 60]),
                },
            })
            .collect();
        let mut requests = Vec::new(&e);
        list.iter().for_each(|r| requests.push_back(r.clone()));
        let got = check_requests(&e, &params, &account, &requests).is_ok();
        assert_eq!(got, allowed(&params, &account, &list), "case {case}: {list:?}");
        if got {
            accepted += 1
        } else {
            rejected += 1
        }
    }
    std::println!("20000 random request lists: {accepted} accepted, {rejected} refused, 0 disagreements");
    assert!(accepted > 1_000 && rejected > 1_000, "both outcomes must be well covered");
}
