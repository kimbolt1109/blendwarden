use soroban_sdk::contracterror;

/// One code per check, in the order the checks run. The first failure wins, so
/// a refused transaction names the exact rule it broke.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum GuardError {
    /// E1: no parameters stored for this account and context rule.
    NotInstalled = 4201,
    /// E2: nobody signed. OpenZeppelin leaves signer checks to the policies
    /// once a rule has any, so a guard that skips this accepts unsigned calls.
    NoSigner = 4202,
    /// E3: the call is not to the one pool this rule covers.
    WrongContract = 4203,
    /// E4: the function is not `submit_with_allowance` (or `claim`, if enabled).
    WrongFunction = 4204,
    /// E5: wrong number of arguments.
    WrongArity = 4205,
    /// E6: `from`, `spender` or `to` is not the account itself.
    NotSelf = 4206,
    /// E7: the request list does not decode as Blend requests.
    BadRequests = 4207,
    /// E8: the request list is empty or longer than `max_requests`.
    RequestCount = 4208,
    /// E9: a request type other than supply collateral, repay or a closing request. Withdrawing
    /// collateral is a closing request only as the last one, with an amount of 1.
    TypeNotAllowed = 4209,
    /// E10: the token has no cap for this action. One listed only for repaying
    /// cannot be added as collateral, and the other way round.
    ReserveNotAllowed = 4210,
    /// E11: the amount is not positive, or the call's total for this action and token is over its cap.
    AmountOutOfRange = 4211,
    /// E12: a cancel-auction request that is not last, not empty, or not for the account.
    BadCancel = 4212,
    /// Parameters refused at install time.
    InvalidParams = 4213,
    /// E14: each request is fine, but the list does not end with a closing request, so Blend would
    /// not check the loan's health.
    NoHealthCheck = 4214,
}
