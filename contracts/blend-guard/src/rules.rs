//! The decision itself: pure functions with no storage and no auth, so the same
//! code can be unit tested, fuzzed, and lifted into another protocol's guard.

use soroban_sdk::{contracttype, Address, Env, Map, Vec};

use crate::GuardError;

/// Blend v2 request types the keeper may use (`pool/src/pool/actions.rs`).
pub const SUPPLY_COLLATERAL: u32 = 2;
pub const REPAY: u32 = 5;
pub const DELETE_LIQUIDATION_AUCTION: u32 = 9;

/// Upper bound for `WardenParams::max_requests` and for the number of caps.
pub const MAX_REQUESTS: u32 = 8;

/// Field names and types match Blend v2's `Request`, so the pool's own argument
/// decodes into it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WardenParams {
    /// The one Blend pool the rule covers.
    pub pool: Address,
    /// Allowed reserve -> most the keeper may move into the pool in one call.
    pub caps: Map<Address, i128>,
    /// Longest request list accepted, 1 to [`MAX_REQUESTS`].
    pub max_requests: u32,
    /// Lets the keeper claim emissions, to the account itself only.
    pub allow_claim: bool,
}

pub fn check_params(params: &WardenParams) -> Result<(), GuardError> {
    let caps_ok =
        !params.caps.is_empty() && params.caps.len() <= MAX_REQUESTS && params.caps.values().iter().all(|cap| cap > 0);
    if !caps_ok || params.max_requests == 0 || params.max_requests > MAX_REQUESTS {
        return Err(GuardError::InvalidParams);
    }
    Ok(())
}

/// Accepts only requests that move the account's own tokens into its own
/// position, or cancel its own liquidation as the last step.
pub fn check_requests(
    e: &Env,
    params: &WardenParams,
    account: &Address,
    requests: &Vec<Request>,
) -> Result<(), GuardError> {
    let count = requests.len();
    if count == 0 || count > params.max_requests {
        return Err(GuardError::RequestCount);
    }
    let mut spent: Map<Address, i128> = Map::new(e);
    for (i, request) in requests.try_iter().enumerate() {
        let request = request.map_err(|_| GuardError::BadRequests)?;
        match request.request_type {
            SUPPLY_COLLATERAL | REPAY => {
                let cap = params.caps.get(request.address.clone()).ok_or(GuardError::ReserveNotAllowed)?;
                if request.amount <= 0 {
                    return Err(GuardError::AmountOutOfRange);
                }
                let total = spent
                    .get(request.address.clone())
                    .unwrap_or(0)
                    .checked_add(request.amount)
                    .filter(|total| *total <= cap)
                    .ok_or(GuardError::AmountOutOfRange)?;
                spent.set(request.address, total);
            }
            DELETE_LIQUIDATION_AUCTION => {
                let last = i as u32 == count - 1;
                if !last || request.amount != 0 || request.address != *account {
                    return Err(GuardError::BadCancel);
                }
            }
            _ => return Err(GuardError::TypeNotAllowed),
        }
    }
    Ok(())
}
