//! Reads from the Stellar host's own log who refused a call, and why. "It failed"
//! proves little: the test would also pass if Blend had refused for its own reasons.

use blend_guard::GuardError;
use harness::pool::PoolError;
use soroban_sdk::{
    xdr::{ContractEvent, ContractEventBody, ScAddress, ScError, ScVal},
    Address, Env, Error,
};
use stellar_accounts::smart_account::SmartAccountError;

#[derive(Clone, Debug, PartialEq)]
pub enum Refusal {
    Guard(GuardError),
    /// The smart account, before it asks any policy.
    Account(SmartAccountError),
    Blend(PoolError),
    /// Anything else, such as a token or the host's own signature check, in the host's words.
    Host(String),
}

impl Refusal {
    /// The first error in the log is the cause. The later ones are its callers failing in turn.
    pub fn of_last_call(e: &Env, guard: &Address, account: &Address, pool: &Address) -> Self {
        let log = e.host().get_diagnostic_events().unwrap().0;
        let (contract, error, words) =
            log.iter().find_map(|entry| read_error(&entry.event)).expect("a refused call leaves an error in the log");
        let ScError::Contract(code) = error else { return Refusal::Host(words) };
        let code = Error::from_contract_error(code);
        let raised_by = |who: &Address| contract == Some(ScAddress::from(who));
        let named = if raised_by(guard) {
            code.try_into().ok().map(Refusal::Guard)
        } else if raised_by(account) {
            code.try_into().ok().map(Refusal::Account)
        } else if raised_by(pool) {
            code.try_into().ok().map(Refusal::Blend)
        } else {
            None
        };
        named.unwrap_or(Refusal::Host(words))
    }
}

/// The contract that raised an error, the error, and the host's explanation.
fn read_error(event: &ContractEvent) -> Option<(Option<ScAddress>, ScError, String)> {
    let ContractEventBody::V0(body) = &event.body;
    let [ScVal::Symbol(kind), ScVal::Error(error)] = body.topics.as_slice() else { return None };
    if kind.0.as_slice() != b"error" {
        return None;
    }
    let words = match &body.data {
        ScVal::Vec(Some(parts)) => parts.first().unwrap_or(&body.data),
        words => words,
    };
    let words = match words {
        ScVal::String(words) => words.to_string(),
        other => format!("{other:?}"),
    };
    Some((event.contract_id.clone().map(ScAddress::Contract), error.clone(), words))
}
