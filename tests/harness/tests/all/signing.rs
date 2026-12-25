//! Builds the same two authorization entries a client sends to the network: one
//! for the smart account, one for the keeper's own Ed25519 signature over it.

use std::rc::Rc;

use ed25519_dalek::{Signer as _, SigningKey};
use soroban_sdk::{
    map,
    testutils::Ledger as _,
    xdr::{
        AccountEntry, AccountEntryExt, AccountId, Hash, HashIdPreimage, HashIdPreimageSorobanAuthorization,
        InvokeContractArgs, LedgerEntry, LedgerEntryData, LedgerEntryExt, LedgerKey, LedgerKeyAccount, Limits,
        PublicKey, ScAddress, ScBytes, ScMap, ScSymbol, ScVal, SequenceNumber, SorobanAddressCredentials,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials,
        Thresholds, Uint256, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, Map, TryFromVal, Val, Vec,
};
use stellar_accounts::smart_account::{AuthDigestPreimage, AuthPayload, Signer};

pub const EXPIRATION_LEDGER: u32 = 50_000;

/// An ordinary Stellar account (a G-address) with its secret key.
pub struct Key {
    secret: SigningKey,
    pub address: Address,
}

impl Key {
    pub fn new(e: &Env, seed: u8) -> Self {
        let secret = SigningKey::from_bytes(&[seed; 32]);
        let id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(secret.verifying_key().to_bytes())));
        let key = LedgerKey::Account(LedgerKeyAccount { account_id: id.clone() });
        let entry = LedgerEntry {
            last_modified_ledger_seq: 0,
            data: LedgerEntryData::Account(AccountEntry {
                account_id: id.clone(),
                balance: 100_0000000,
                seq_num: SequenceNumber(0),
                num_sub_entries: 0,
                inflation_dest: None,
                flags: 0,
                home_domain: Default::default(),
                thresholds: Thresholds([1, 0, 0, 0]),
                signers: VecM::default(),
                ext: AccountEntryExt::V0,
            }),
            ext: LedgerEntryExt::V0,
        };
        e.host().add_ledger_entry(&Rc::new(key), &Rc::new(entry), None).unwrap();
        let address = Address::try_from_val(e, &ScAddress::Account(id)).unwrap();
        Key { secret, address }
    }

    /// This key's own yes to a call, for its own address.
    pub fn authorize(&self, e: &Env, nonce: i64, root: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
        entry(&self.address, nonce, self.sign(&payload(e, nonce, &root)), root)
    }

    /// The signature shape the network checks for a classic account:
    /// `[{ public_key, signature }]`.
    fn sign(&self, payload: &BytesN<32>) -> ScVal {
        let bytes = |b: &[u8]| ScVal::Bytes(ScBytes(b.to_vec().try_into().unwrap()));
        let symbol = |s: &str| ScVal::Symbol(ScSymbol(s.try_into().unwrap()));
        let signature = self.secret.sign(&payload.to_array()).to_bytes();
        let entry = ScMap::sorted_from(std::vec![
            (symbol("public_key"), bytes(&self.secret.verifying_key().to_bytes())),
            (symbol("signature"), bytes(&signature)),
        ])
        .unwrap();
        ScVal::Vec(Some(std::vec![ScVal::Map(Some(entry))].try_into().unwrap()))
    }
}

pub fn scval<T: IntoVal<Env, Val>>(e: &Env, value: T) -> ScVal {
    ScVal::try_from_val(e, &value.into_val(e)).unwrap()
}

pub fn invocation(contract: &Address, name: &str, args: std::vec::Vec<ScVal>) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.into(),
            function_name: name.try_into().unwrap(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

fn payload(e: &Env, nonce: i64, root: &SorobanAuthorizedInvocation) -> BytesN<32> {
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: Hash(e.ledger().get().network_id),
        nonce,
        signature_expiration_ledger: EXPIRATION_LEDGER,
        invocation: root.clone(),
    });
    let xdr = preimage.to_xdr(Limits::none()).unwrap();
    e.crypto().sha256(&Bytes::from_slice(e, &xdr)).to_bytes()
}

fn entry(
    address: &Address,
    nonce: i64,
    signature: ScVal,
    root: SorobanAuthorizedInvocation,
) -> SorobanAuthorizationEntry {
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: address.into(),
            nonce,
            signature_expiration_ledger: EXPIRATION_LEDGER,
            signature,
        }),
        root_invocation: root,
    }
}

/// Authorizes `root` for `account`. `signer = None` sends no signature at all;
/// `signed_by` lets a test sign with the wrong key.
pub struct Auth<'k> {
    pub account: Address,
    /// One context rule for each call in the signed tree, the root first.
    pub rule_ids: std::vec::Vec<u32>,
    pub signer: Option<&'k Key>,
    pub signed_by: Option<&'k Key>,
}

impl Auth<'_> {
    pub fn set(&self, e: &Env, nonce: i64, root: SorobanAuthorizedInvocation) {
        e.set_auths(&self.entries(e, nonce, root));
    }

    pub fn entries(
        &self,
        e: &Env,
        nonce: i64,
        root: SorobanAuthorizedInvocation,
    ) -> std::vec::Vec<SorobanAuthorizationEntry> {
        let rule_ids = Vec::from_slice(e, &self.rule_ids);
        let signers = match self.signer {
            Some(key) => map![e, (Signer::Delegated(key.address.clone()), Bytes::new(e))],
            None => Map::new(e),
        };
        let auth_payload = AuthPayload { signers, context_rule_ids: rule_ids.clone() };
        let digest = AuthDigestPreimage {
            account: self.account.clone(),
            signature_payload: payload(e, nonce, &root),
            context_rule_ids: rule_ids,
        };
        let mut entries = std::vec![entry(&self.account, nonce, scval(e, auth_payload), root)];
        if let Some(key) = self.signer {
            let check = invocation(&self.account, "__check_auth", std::vec![scval(e, digest)]);
            let hash = payload(e, nonce + 1, &check);
            let signature = self.signed_by.unwrap_or(key).sign(&hash);
            entries.push(entry(&key.address, nonce + 1, signature, check));
        }
        entries
    }
}
