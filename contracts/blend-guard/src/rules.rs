//! The decision itself: pure functions with no storage and no auth, so the same
//! code can be unit tested, fuzzed, and lifted into another protocol's guard.

use soroban_sdk::{contracttype, Address, Map, Vec};

use crate::GuardError;

/// Blend v2 request types the keeper may use (`pool/src/pool/actions.rs`).
pub const SUPPLY_COLLATERAL: u32 = 2;
pub const WITHDRAW_COLLATERAL: u32 = 3;
pub const REPAY: u32 = 5;
pub const DELETE_LIQUIDATION_AUCTION: u32 = 9;

/// Lower bound for `WardenParams::max_requests`: one move and the closing request.
pub const MIN_REQUESTS: u32 = 2;
/// Upper bound for `WardenParams::max_requests` and for the number of caps in both maps together.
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
    /// Token -> most the keeper may repay in one call.
    pub repay: Map<Address, i128>,
    /// Token -> most the keeper may add as collateral in one call. Empty means repay only.
    pub collateral: Map<Address, i128>,
    /// Longest request list accepted, with its closing request: [`MIN_REQUESTS`] to [`MAX_REQUESTS`].
    pub max_requests: u32,
    /// Lets the keeper claim emissions, to the account itself only.
    pub allow_claim: bool,
}

pub fn check_params(params: &WardenParams) -> Result<(), GuardError> {
    let positive = |caps: &Map<Address, i128>| caps.values().iter().all(|cap| cap > 0);
    let valid = (1..=MAX_REQUESTS).contains(&(params.repay.len() + params.collateral.len()))
        && positive(&params.repay)
        && positive(&params.collateral)
        && (MIN_REQUESTS..=MAX_REQUESTS).contains(&params.max_requests);
    if valid {
        Ok(())
    } else {
        Err(GuardError::InvalidParams)
    }
}

/// Accepts requests that move the account's own tokens into its own position,
/// followed by one closing request: cancel the account's own liquidation, or
/// withdraw one unit of its collateral.
///
/// Blend checks the loan's health at the end of a call with either of these, and
/// of no other call accepted here. The guard cannot ask the pool itself, because
/// the pool is already running and Soroban forbids re-entry. So it makes Blend
/// answer: a call that would leave the loan unhealthy fails as a whole.
pub fn check_requests(params: &WardenParams, account: &Address, requests: &Vec<Request>) -> Result<(), GuardError> {
    let count = requests.len();
    if count == 0 || count > params.max_requests {
        return Err(GuardError::RequestCount);
    }
    let (mut repay_left, mut collateral_left) = (params.repay.clone(), params.collateral.clone());
    for (i, request) in requests.try_iter().enumerate() {
        let request = request.map_err(|_| GuardError::BadRequests)?;
        let last = i as u32 == count - 1;
        match request.request_type {
            REPAY => spend(&mut repay_left, request)?,
            SUPPLY_COLLATERAL => spend(&mut collateral_left, request)?,
            WITHDRAW_COLLATERAL if last && request.amount == 1 => return Ok(()),
            DELETE_LIQUIDATION_AUCTION if last && request.amount == 0 && request.address == *account => return Ok(()),
            DELETE_LIQUIDATION_AUCTION => return Err(GuardError::BadCancel),
            _ => return Err(GuardError::TypeNotAllowed),
        }
    }
    Err(GuardError::NoHealthCheck)
}

/// Takes the amount off what is left of the token's cap, so the cap covers the whole call.
fn spend(left: &mut Map<Address, i128>, request: Request) -> Result<(), GuardError> {
    let rest = left.get(request.address.clone()).ok_or(GuardError::ReserveNotAllowed)?;
    if request.amount <= 0 || request.amount > rest {
        return Err(GuardError::AmountOutOfRange);
    }
    left.set(request.address, rest - request.amount);
    Ok(())
}
