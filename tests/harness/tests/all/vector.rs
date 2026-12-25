//! Pins the exact bytes of an accepted keeper authorization, so the TypeScript
//! keeper can be checked against them. After a deliberate change, rewrite the
//! file with `UPDATE_VECTOR=1 cargo test -p harness vector`.

use soroban_sdk::{
    xdr::{Limits, WriteXdr},
    Address,
};

use crate::{
    signing::{invocation, Auth, EXPIRATION_LEDGER},
    world::*,
};

const FILE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../keeper/test/accepted-entries.json");

#[test]
fn the_pool_accepts_the_entries_the_typescript_keeper_must_build() {
    let w = World::new(Rule::Guarded);
    let list = w.list(&[request(REPAY, &w.usdc, 110 * ONE), w.closing()]);
    let args = w.submit_args(&w.account, &list);
    let nonce = w.next_nonce();
    let auth =
        Auth { account: w.account.clone(), rule_ids: std::vec![w.rule_w], signer: Some(&w.keeper), signed_by: None };
    let entries = auth.entries(&w.e, nonce, invocation(&w.pool, "submit_with_allowance", args.clone()));
    w.e.set_auths(&entries);
    w.pool_client.submit_with_allowance(&w.account, &w.account, &w.account, &list);

    let vector = format!(
        "{{\n  \"account\": \"{}\",\n  \"pool\": \"{}\",\n  \"usdc\": \"{}\",\n  \"xlm\": \"{}\",\n  \"ruleId\": {},\n  \"keeperSeedByte\": 2,\n  \"nonce\": {nonce},\n  \"expirationLedger\": {EXPIRATION_LEDGER},\n  \"args\": {},\n  \"entries\": {}\n}}\n",
        text(&w.account), text(&w.pool), text(&w.usdc), text(&w.xlm), w.rule_w, hex_list(&args), hex_list(&entries),
    );
    if std::env::var_os("UPDATE_VECTOR").is_some() {
        std::fs::write(FILE, &vector).unwrap();
    }
    let saved = std::fs::read_to_string(FILE).expect("run once with UPDATE_VECTOR=1").replace("\r\n", "\n");
    assert!(saved == vector, "keeper/test/accepted-entries.json is out of date");
}

fn text(address: &Address) -> String {
    let mut strkey = [0; 56];
    address.to_string().copy_into_slice(&mut strkey);
    String::from_utf8(strkey.to_vec()).unwrap()
}

fn hex_list<T: WriteXdr>(items: &[T]) -> String {
    let hex = |item: &T| -> String {
        let bytes = item.to_xdr(Limits::none()).unwrap();
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    };
    let lines: Vec<String> = items.iter().map(|item| format!("    \"{}\"", hex(item))).collect();
    format!("[\n{}\n  ]", lines.join(",\n"))
}
