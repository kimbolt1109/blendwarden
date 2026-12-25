#![no_std]
//! A thin contract around OpenZeppelin's `stellar-accounts` 0.8.0, which it uses
//! unchanged. Its own part is a constructor that creates the owner's admin rule.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    Address, BytesN, Env, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    add_context_rule, do_check_auth, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType,
    ExecutionEntryPoint, Signer, SmartAccount, SmartAccountError,
};

#[contract]
pub struct WardenAccount;

#[contractimpl]
impl WardenAccount {
    pub fn __constructor(e: &Env, owner: Signer) {
        add_context_rule(
            e,
            &ContextRuleType::Default,
            &String::from_str(e, "owner"),
            None,
            &Vec::from_array(e, [owner]),
            &Map::new(e),
        );
    }
}

#[contractimpl]
impl CustomAccountInterface for WardenAccount {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for WardenAccount {}

#[contractimpl(contracttrait)]
impl ExecutionEntryPoint for WardenAccount {}
