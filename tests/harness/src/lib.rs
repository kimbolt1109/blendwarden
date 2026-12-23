#![no_std]
// This crate holds only clients generated from Blend's contracts, whose functions
// take up to nine arguments.
#![allow(clippy::too_many_arguments)]
//! Blend v2 WASMs (vendored from blend-contract-sdk 2.25.0, see wasm/SHA256SUMS)
//! imported into a soroban-sdk 28 crate, the SDK that OpenZeppelin
//! stellar-accounts 0.8.0 is built on.

pub mod backstop {
    soroban_sdk::contractimport!(file = "../../wasm/backstop.wasm");
}
pub mod emitter {
    soroban_sdk::contractimport!(file = "../../wasm/emitter.wasm");
}
pub mod pool_factory {
    soroban_sdk::contractimport!(file = "../../wasm/pool_factory.wasm");
}
pub mod pool {
    soroban_sdk::contractimport!(file = "../../wasm/pool.wasm");
}
pub mod comet {
    soroban_sdk::contractimport!(file = "../../wasm/comet.wasm");
}
