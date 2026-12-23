#![no_std]
//! A price feed whose owner types in the prices. For the demo and the tests only:
//! it lets them drop the XLM price on purpose. It has the two SEP-40 functions
//! that a Blend pool reads.

use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol};

#[contracttype]
#[derive(Clone)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
enum DataKey {
    Owner,
    Price(Address),
}

#[contract]
pub struct DemoOracle;

#[contractimpl]
impl DemoOracle {
    pub fn __constructor(e: &Env, owner: Address) {
        e.storage().instance().set(&DataKey::Owner, &owner);
    }

    pub fn set_price(e: &Env, asset: Address, price: i128) {
        let owner: Address = e.storage().instance().get(&DataKey::Owner).unwrap();
        owner.require_auth();
        e.storage().instance().set(&DataKey::Price(asset), &price);
    }

    pub fn decimals(_e: &Env) -> u32 {
        7
    }

    pub fn lastprice(e: &Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(address) = asset else { return None };
        let price = e.storage().instance().get(&DataKey::Price(address))?;
        Some(PriceData { price, timestamp: e.ledger().timestamp() })
    }
}
