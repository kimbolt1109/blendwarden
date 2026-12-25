extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext, ContractExecutable, CreateContractHostFnContext},
    testutils::{storage::Persistent as _, Address as _, EnvTestConfig, Events as _, Ledger as _},
    vec, Address, BytesN, Env, Error, IntoVal, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{
    rules::{check_requests, DELETE_LIQUIDATION_AUCTION, MAX_REQUESTS, REPAY, SUPPLY_COLLATERAL, WITHDRAW_COLLATERAL},
    BlendGuard, BlendGuardClient, DataKey, GuardError, Request, WardenParams, DAY_IN_LEDGERS, TTL_EXTEND_TO,
};

const RULE: u32 = 7;
const REPAY_CAP: i128 = 150_0000000;
const COLLATERAL_CAP: i128 = 500_0000000;

struct Fixture<'a> {
    e: Env,
    guard: BlendGuardClient<'a>,
    account: Address,
    keeper: Address,
    /// Listed for repaying only.
    usdc: Address,
    /// Listed as collateral only.
    xlm: Address,
    params: WardenParams,
}

fn caps<const N: usize>(e: &Env, entries: [(&Address, i128); N]) -> Map<Address, i128> {
    Map::from_array(e, entries.map(|(token, cap)| (token.clone(), cap)))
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
    let [account, keeper, usdc, xlm, pool] = core::array::from_fn(|_| Address::generate(&e));
    let params = WardenParams {
        pool,
        repay: caps(&e, [(&usdc, REPAY_CAP)]),
        collateral: caps(&e, [(&xlm, COLLATERAL_CAP)]),
        max_requests: 4,
        allow_claim,
    };
    let f = Fixture { e, guard, account, keeper, usdc, xlm, params };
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

    /// The usual closing request: one unit of the collateral.
    fn closing(&self) -> Request {
        self.req(WITHDRAW_COLLATERAL, &self.xlm, 1)
    }

    /// The requests, and the closing request after them.
    fn closed(&self, requests: &[Request]) -> Context {
        self.submit(&[requests, &[self.closing()]].concat())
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
fn accepts_repay_and_collateral_with_a_closing_request() {
    let f = fixture(false);
    let (repay, add) = (f.req(REPAY, &f.usdc, REPAY_CAP), f.req(SUPPLY_COLLATERAL, &f.xlm, COLLATERAL_CAP));
    let cancel = f.req(DELETE_LIQUIDATION_AUCTION, &f.account, 0);
    let one_unit = |token| f.req(WITHDRAW_COLLATERAL, token, 1);
    for closing in [cancel, one_unit(&f.xlm), one_unit(&f.usdc), one_unit(&Address::generate(&f.e))] {
        for moves in [std::vec![], std::vec![&repay], std::vec![&add], std::vec![&repay, &add]] {
            let list: std::vec::Vec<_> = moves.into_iter().chain([&closing]).cloned().collect();
            assert_eq!(f.enforce(f.submit(&list)), Ok(()), "{list:?}");
        }
    }
}

#[test]
fn e1_not_installed() {
    let f = fixture(false);
    let other = rule(&f.e, RULE + 1, ContextRuleType::CallContract(f.params.pool.clone()), &f.keeper);
    let signers = vec![&f.e, Signer::Delegated(f.keeper.clone())];
    let context = f.closed(&[f.req(REPAY, &f.usdc, 1)]);
    assert_eq!(f.enforce_with(context, signers, other), refused(GuardError::NotInstalled));
}

#[test]
fn e2_no_signer() {
    let f = fixture(false);
    let context = f.closed(&[f.req(REPAY, &f.usdc, 1)]);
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
    let Context::Contract(call) = f.closed(&[f.req(REPAY, &f.usdc, 1)]) else { unreachable!() };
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
    let requests = vec![&f.e, f.req(REPAY, &f.usdc, 1), f.closing()];
    let ids = vec![&f.e, 0u32];
    let submit_with_3: Vec<Val> = (a.clone(), a.clone(), a.clone()).into_val(&f.e);
    let submit_with_5: Vec<Val> = (a.clone(), a.clone(), a.clone(), requests, 0u32).into_val(&f.e);
    let claim_with_2: Vec<Val> = (a.clone(), ids.clone()).into_val(&f.e);
    let claim_with_4: Vec<Val> = (a.clone(), ids, a.clone(), a).into_val(&f.e);
    for args in [submit_with_3, submit_with_5] {
        assert_eq!(f.enforce(f.call(&f.params.pool, "submit_with_allowance", args)), refused(GuardError::WrongArity));
    }
    for args in [claim_with_2, claim_with_4] {
        assert_eq!(f.enforce(f.call(&f.params.pool, "claim", args)), refused(GuardError::WrongArity));
    }
}

#[test]
fn e6_not_self_in_any_position() {
    let f = fixture(true);
    let (a, k, r) = (&f.account, &f.keeper, [f.req(REPAY, &f.usdc, 1), f.closing()]);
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
    assert_eq!(f.enforce(f.closed(&[r.clone(), r.clone(), r.clone()])), Ok(()));
    let one_too_many = f.closed(&[r.clone(), r.clone(), r.clone(), r]);
    assert_eq!(f.enforce(one_too_many), refused(GuardError::RequestCount), "the closing request counts");
}

#[test]
fn e9_every_other_request_type_is_refused() {
    let f = fixture(false);
    let known = [SUPPLY_COLLATERAL, REPAY, WITHDRAW_COLLATERAL, DELETE_LIQUIDATION_AUCTION];
    for t in (0..=20).filter(|t| !known.contains(t)) {
        let (repay, other) = (f.req(REPAY, &f.usdc, 1), f.req(t, &f.usdc, 1));
        for context in [
            f.closed(std::slice::from_ref(&other)),
            f.closed(&[repay.clone(), other.clone()]),
            f.submit(&[repay, other]),
        ] {
            assert_eq!(f.enforce(context), refused(GuardError::TypeNotAllowed), "type {t}");
        }
    }
}

/// The only withdrawal that passes is one unit, as the last request.
#[test]
fn e9_any_other_withdrawal_is_refused() {
    let f = fixture(false);
    let (repay, one_unit) = (f.req(REPAY, &f.usdc, 1), f.closing());
    for amount in [i128::MIN, -1, 0, 2, COLLATERAL_CAP, i128::MAX] {
        let list = [repay.clone(), f.req(WITHDRAW_COLLATERAL, &f.xlm, amount)];
        assert_eq!(f.enforce(f.submit(&list)), refused(GuardError::TypeNotAllowed), "{amount} units");
    }
    let cancel = f.req(DELETE_LIQUIDATION_AUCTION, &f.account, 0);
    for after in [repay, one_unit.clone(), cancel] {
        assert_eq!(f.enforce(f.submit(&[one_unit.clone(), after])), refused(GuardError::TypeNotAllowed), "not last");
    }
}

/// Each token has one job: a cap for repaying does not let the keeper lock the
/// same token up as collateral, and the other way round.
#[test]
fn e10_token_without_a_cap_for_this_action() {
    let f = fixture(false);
    let unlisted = Address::generate(&f.e);
    for (action, token) in
        [(REPAY, &unlisted), (SUPPLY_COLLATERAL, &unlisted), (SUPPLY_COLLATERAL, &f.usdc), (REPAY, &f.xlm)]
    {
        assert_eq!(f.enforce(f.closed(&[f.req(action, token, 1)])), refused(GuardError::ReserveNotAllowed));
    }
}

#[test]
fn e11_amount_and_split_amounts() {
    let f = fixture(false);
    for (action, token, cap) in [(REPAY, &f.usdc, REPAY_CAP), (SUPPLY_COLLATERAL, &f.xlm, COLLATERAL_CAP)] {
        for amount in [0, -1, i128::MIN, cap + 1, i128::MAX] {
            assert_eq!(f.enforce(f.closed(&[f.req(action, token, amount)])), refused(GuardError::AmountOutOfRange));
        }
        let half = cap / 2;
        assert_eq!(f.enforce(f.closed(&[f.req(action, token, half), f.req(action, token, cap - half)])), Ok(()));
        let split = [f.req(action, token, cap), f.req(action, token, 1)];
        assert_eq!(f.enforce(f.closed(&split)), refused(GuardError::AmountOutOfRange), "the cap covers the whole call");
    }
}

#[test]
fn e11_a_token_listed_for_both_actions_has_one_total_per_action() {
    let f = fixture(false);
    let both = WardenParams { collateral: caps(&f.e, [(&f.usdc, 10)]), ..f.params.clone() };
    f.guard.set_params(&f.account, &RULE, &both);
    let (repay, add) = (f.req(REPAY, &f.usdc, REPAY_CAP), f.req(SUPPLY_COLLATERAL, &f.usdc, 10));
    assert_eq!(f.enforce(f.closed(&[repay.clone(), add.clone()])), Ok(()));
    for one_more in [f.req(REPAY, &f.usdc, 1), f.req(SUPPLY_COLLATERAL, &f.usdc, 1)] {
        let list = [repay.clone(), add.clone(), one_more];
        assert_eq!(f.enforce(f.closed(&list)), refused(GuardError::AmountOutOfRange));
    }
}

#[test]
fn e12_cancel_must_be_last_empty_and_for_the_account() {
    let f = fixture(false);
    let (u, a) = (&f.usdc, &f.account);
    let cancel = f.req(DELETE_LIQUIDATION_AUCTION, a, 0);
    let cases = [
        std::vec![cancel.clone(), f.req(REPAY, u, 1)],
        std::vec![cancel.clone(), cancel.clone()],
        std::vec![cancel.clone(), f.closing()],
        std::vec![f.req(DELETE_LIQUIDATION_AUCTION, a, 1)],
        std::vec![f.req(DELETE_LIQUIDATION_AUCTION, &f.keeper, 0)],
    ];
    for case in cases {
        assert_eq!(f.enforce(f.submit(&case)), refused(GuardError::BadCancel));
    }
}

/// Without a closing request Blend would not check the loan's health.
#[test]
fn e14_a_list_must_end_with_a_closing_request() {
    let f = fixture(false);
    let (repay, add) = (f.req(REPAY, &f.usdc, 1), f.req(SUPPLY_COLLATERAL, &f.xlm, 1));
    for list in [std::vec![repay.clone()], std::vec![add.clone()], std::vec![repay.clone(), add, repay.clone()]] {
        assert_eq!(f.enforce(f.submit(&list)), refused(GuardError::NoHealthCheck));
    }
    let over_the_cap = f.submit(&[repay, f.req(REPAY, &f.usdc, REPAY_CAP)]);
    assert_eq!(f.enforce(over_the_cap), refused(GuardError::AmountOutOfRange), "a fault in a request is named first");
}

#[test]
fn install_refuses_bad_parameters_and_the_wrong_rule_type() {
    let f = fixture(false);
    let invalid = Error::from_contract_error(GuardError::InvalidParams as u32);
    let good = &f.params;
    let none = Map::new(&f.e);
    let mut full = good.repay.clone();
    (1..MAX_REQUESTS).for_each(|_| full.set(Address::generate(&f.e), 1));
    let bad = [
        WardenParams { repay: none.clone(), collateral: none.clone(), ..good.clone() },
        WardenParams { repay: caps(&f.e, [(&f.usdc, 0)]), ..good.clone() },
        WardenParams { collateral: caps(&f.e, [(&f.xlm, -1)]), ..good.clone() },
        WardenParams { repay: full.clone(), ..good.clone() },
        WardenParams { max_requests: 1, ..good.clone() },
        WardenParams { max_requests: MAX_REQUESTS + 1, ..good.clone() },
    ];
    for params in bad {
        assert_eq!(f.guard.try_install(&params, &f.rule_w(), &f.account).unwrap_err().unwrap(), invalid);
    }
    for context_type in [ContextRuleType::Default, ContextRuleType::CallContract(f.usdc.clone())] {
        let r = rule(&f.e, RULE, context_type, &f.keeper);
        assert_eq!(f.guard.try_install(good, &r, &f.account).unwrap_err().unwrap(), invalid);
    }
    for params in [
        WardenParams { collateral: none.clone(), ..good.clone() },
        WardenParams { repay: none.clone(), ..good.clone() },
        WardenParams { repay: full, collateral: none, ..good.clone() },
        WardenParams { max_requests: 2, ..good.clone() },
        WardenParams { max_requests: MAX_REQUESTS, ..good.clone() },
    ] {
        f.guard.install(&params, &f.rule_w(), &f.account);
    }
}

#[test]
fn set_params_changes_caps_but_never_the_pool() {
    let f = fixture(false);
    let lower = WardenParams { repay: caps(&f.e, [(&f.usdc, 10)]), ..f.params.clone() };
    f.guard.set_params(&f.account, &RULE, &lower);
    assert_eq!(f.guard.get_params(&f.account, &RULE), Some(lower.clone()));
    assert_eq!(f.enforce(f.closed(&[f.req(REPAY, &f.usdc, 11)])), refused(GuardError::AmountOutOfRange));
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
    assert_eq!(f.enforce(f.closed(&[f.req(REPAY, &f.usdc, 1)])), refused(GuardError::NotInstalled));
    assert!(f.guard.try_uninstall(&f.rule_w(), &f.account).is_err());
}

/// Stellar archives an entry that nobody renews. Saving the limits renews them, and so does every
/// call of the keeper.
#[test]
fn limits_stay_alive_while_the_keeper_works() {
    let f = fixture(false);
    let key = DataKey::Params(f.account.clone(), RULE);
    let time_left = || f.e.as_contract(&f.guard.address, || f.e.storage().persistent().get_ttl(&key));
    assert_eq!(time_left(), TTL_EXTEND_TO, "after saving");
    f.e.ledger().with_mut(|l| l.sequence_number += 2 * DAY_IN_LEDGERS);
    assert_eq!(time_left(), TTL_EXTEND_TO - 2 * DAY_IN_LEDGERS);
    assert_eq!(f.enforce(f.closed(&[f.req(REPAY, &f.usdc, 1)])), Ok(()));
    assert_eq!(time_left(), TTL_EXTEND_TO, "after a call");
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
    let Some((closing, moves)) = list.split_last() else { return false };
    let is_cancel =
        *closing == Request { request_type: DELETE_LIQUIDATION_AUCTION, address: account.clone(), amount: 0 };
    let is_one_unit = closing.request_type == WITHDRAW_COLLATERAL && closing.amount == 1;
    let within_caps = moves.iter().all(|r| {
        let caps = match r.request_type {
            REPAY => &params.repay,
            SUPPLY_COLLATERAL => &params.collateral,
            _ => return false,
        };
        let same = moves.iter().filter(|o| o.request_type == r.request_type && o.address == r.address);
        let total = same.fold(0i128, |sum, o| sum.saturating_add(o.amount));
        r.amount > 0 && caps.get(r.address.clone()).is_some_and(|cap| total <= cap)
    });
    list.len() <= params.max_requests as usize && (is_cancel || is_one_unit) && within_caps
}

#[test]
fn random_request_lists_agree_with_the_second_implementation() {
    let e = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    e.cost_estimate().budget().reset_unlimited();
    // `both` has a cap for each action, the other two for one.
    let [account, thief, usdc, xlm, both, other]: [Address; 6] = core::array::from_fn(|_| Address::generate(&e));
    let params = WardenParams {
        pool: Address::generate(&e),
        repay: caps(&e, [(&usdc, 100), (&both, 40)]),
        collateral: caps(&e, [(&xlm, 40), (&both, 60)]),
        max_requests: 4,
        allow_claim: false,
    };
    let mut rng = Rng(0x0B1E_4D3A_2026_1223);
    let (mut accepted, mut rejected) = (0u32, 0u32);
    for case in 0..20_000 {
        let len = rng.next() % 6;
        let list: std::vec::Vec<Request> = (1..=len)
            .map(|place| match (rng.next() % 8, place == len) {
                (0, _) => Request {
                    request_type: (rng.next() % 12) as u32,
                    address: rng.pick(&[&account, &thief, &usdc, &xlm, &both, &other]).clone(),
                    amount: rng.pick(&[i128::MIN, -1, 0, 1, 2, 40, 41, 100, 101, i128::MAX]),
                },
                (1, false) | (1..=2, true) => {
                    Request { request_type: DELETE_LIQUIDATION_AUCTION, address: account.clone(), amount: 0 }
                }
                (2, false) | (3..=5, true) => Request {
                    request_type: WITHDRAW_COLLATERAL,
                    address: rng.pick(&[&xlm, &other]).clone(),
                    amount: rng.pick(&[1, 1, 1, 2]),
                },
                _ => Request {
                    request_type: rng.pick(&[REPAY, SUPPLY_COLLATERAL]),
                    address: rng.pick(&[&usdc, &xlm, &both, &both]).clone(),
                    amount: rng.pick(&[1, 20, 40, 60]),
                },
            })
            .collect();
        let mut requests = Vec::new(&e);
        list.iter().for_each(|r| requests.push_back(r.clone()));
        let got = check_requests(&params, &account, &requests).is_ok();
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
