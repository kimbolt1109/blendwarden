//! Every scenario runs the Blend v2 contract code used by all mainnet pools
//! (`wasm/SHA256SUMS`) with real authorization: the smart account's own
//! `__check_auth`, and an ordinary Stellar key that really signs.
// Amounts have seven decimals, so 0_0950000 reads as 0.095, as in Blend's own tests.
#![allow(clippy::zero_prefixed_literal)]

mod attacks;
mod blend_facts;
mod conservation;
mod crash;
mod demo_run;
mod refusal;
mod rescue;
mod signing;
mod vector;
mod world;
