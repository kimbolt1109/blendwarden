#![no_std]
//! A policy for OpenZeppelin smart accounts (stellar-accounts v0.8.0) that reads
//! the values *inside* a Blend v2 pool call.
//!
//! A `CallContract(pool)` rule on its own lets its key call every function of the
//! pool, including "withdraw my collateral to the caller". This policy narrows
//! that key to three things: repay the account's own debt, add to its own
//! collateral, and cancel its own liquidation. Every call has to end in a way that
//! makes Blend check the loan's health. `docs/THREAT_MODEL.md` says what a thief can
//! still do with that.

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractevent, contractimpl, contracttype, panic_with_error, Address, Env, Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

mod error;
pub mod rules;
#[cfg(test)]
mod test;

pub use error::GuardError;
pub use rules::{Request, WardenParams};

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Params(Address, u32),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WardenInstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub params: WardenParams,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WardenParamsChanged {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub params: WardenParams,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WardenUninstalled {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
}

#[contract]
pub struct BlendGuard;

#[contractimpl]
impl Policy for BlendGuard {
    type AccountParams = WardenParams;

    /// Stateless apart from keeping its own entry alive, so anyone may call it:
    /// a call outside the account's `__check_auth` authorizes nothing.
    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        let result = load(e, &smart_account, context_rule.id)
            .and_then(|params| check_call(e, &params, &smart_account, &authenticated_signers, context));
        if let Err(error) = result {
            panic_with_error!(e, error);
        }
    }

    fn install(e: &Env, install_params: WardenParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if context_rule.context_type != ContextRuleType::CallContract(install_params.pool.clone()) {
            panic_with_error!(e, GuardError::InvalidParams);
        }
        store(e, &smart_account, context_rule.id, &install_params);
        WardenInstalled { smart_account, context_rule_id: context_rule.id, params: install_params }.publish(e);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = DataKey::Params(smart_account.clone(), context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, GuardError::NotInstalled);
        }
        e.storage().persistent().remove(&key);
        WardenUninstalled { smart_account, context_rule_id: context_rule.id }.publish(e);
    }
}

#[contractimpl]
impl BlendGuard {
    pub fn get_params(e: &Env, smart_account: Address, context_rule_id: u32) -> Option<WardenParams> {
        e.storage().persistent().get(&DataKey::Params(smart_account, context_rule_id))
    }

    /// Changes caps without reinstalling. The pool is fixed for the life of the
    /// rule. The keeper's rule covers calls to the pool, not to this contract, so
    /// only the account's admin rule can authorize this.
    pub fn set_params(e: &Env, smart_account: Address, context_rule_id: u32, params: WardenParams) {
        smart_account.require_auth();
        let current = load(e, &smart_account, context_rule_id).unwrap_or_else(|error| panic_with_error!(e, error));
        if current.pool != params.pool {
            panic_with_error!(e, GuardError::InvalidParams);
        }
        store(e, &smart_account, context_rule_id, &params);
        WardenParamsChanged { smart_account, context_rule_id, params }.publish(e);
    }
}

fn load(e: &Env, smart_account: &Address, context_rule_id: u32) -> Result<WardenParams, GuardError> {
    let key = DataKey::Params(smart_account.clone(), context_rule_id);
    let params = e.storage().persistent().get(&key).ok_or(GuardError::NotInstalled)?;
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    Ok(params)
}

fn store(e: &Env, smart_account: &Address, context_rule_id: u32, params: &WardenParams) {
    if let Err(error) = rules::check_params(params) {
        panic_with_error!(e, error);
    }
    let key = DataKey::Params(smart_account.clone(), context_rule_id);
    e.storage().persistent().set(&key, params);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn check_call(
    e: &Env,
    params: &WardenParams,
    account: &Address,
    signers: &Vec<Signer>,
    context: Context,
) -> Result<(), GuardError> {
    if signers.is_empty() {
        return Err(GuardError::NoSigner);
    }
    let Context::Contract(ContractContext { contract, fn_name, args }) = context else {
        return Err(GuardError::WrongContract);
    };
    if contract != params.pool {
        return Err(GuardError::WrongContract);
    }
    if fn_name == Symbol::new(e, "submit_with_allowance") {
        // submit_with_allowance(from, spender, to, requests)
        if args.len() != 4 {
            return Err(GuardError::WrongArity);
        }
        for i in 0..3 {
            check_self(e, account, args.get_unchecked(i))?;
        }
        let requests = Vec::<Request>::try_from_val(e, &args.get_unchecked(3)).map_err(|_| GuardError::BadRequests)?;
        rules::check_requests(params, account, &requests)
    } else if params.allow_claim && fn_name == Symbol::new(e, "claim") {
        // claim(from, reserve_token_ids, to)
        if args.len() != 3 {
            return Err(GuardError::WrongArity);
        }
        check_self(e, account, args.get_unchecked(0))?;
        check_self(e, account, args.get_unchecked(2))
    } else {
        Err(GuardError::WrongFunction)
    }
}

fn check_self(e: &Env, account: &Address, arg: Val) -> Result<(), GuardError> {
    match Address::try_from_val(e, &arg) {
        Ok(who) if who == *account => Ok(()),
        _ => Err(GuardError::NotSelf),
    }
}
