/**
 * Builds the two signed authorization entries a keeper call needs.
 *
 * 1. The smart account's entry names the context rule and the keeper.
 * 2. The keeper's own entry signs a digest over the first one.
 *
 * `test/authorize.test.ts` compares the bytes with entries that the Stellar host
 * accepted in the Rust harness.
 */

import { Address, Keypair, hash, xdr } from "@stellar/stellar-sdk";
import { address, bytes, list, struct, symbol, u32 } from "./scval.ts";

export interface CallToAuthorize {
  account: string;
  ruleId: number;
  contract: string;
  functionName: string;
  args: xdr.ScVal[];
}

export interface SigningOptions {
  networkPassphrase: string;
  /** Last ledger in which the signature is valid. */
  expirationLedger: number;
  /** Two different unused numbers, one per entry. */
  nonces: [bigint, bigint];
}

export function authorize(
  call: CallToAuthorize,
  keeper: Keypair,
  options: SigningOptions,
): xdr.SorobanAuthorizationEntry[] {
  const [accountNonce, keeperNonce] = options.nonces;
  if (accountNonce === keeperNonce) throw new RangeError("The two nonces must differ.");

  const ruleIds = list(u32(call.ruleId));
  const root = invocation(call.contract, call.functionName, call.args);
  const accountEntry = entry(
    call.account,
    accountNonce,
    options,
    struct({
      context_rule_ids: ruleIds,
      signers: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: delegated(keeper.publicKey()), val: bytes(new Uint8Array()) }),
      ]),
    }),
    root,
  );

  const digest = struct({
    account: address(call.account),
    context_rule_ids: ruleIds,
    signature_payload: bytes(payload(accountNonce, options, root)),
  });
  const check = invocation(call.account, "__check_auth", [digest]);
  const signature = struct({
    public_key: bytes(keeper.rawPublicKey()),
    signature: bytes(keeper.sign(payload(keeperNonce, options, check))),
  });
  const keeperEntry = entry(
    keeper.publicKey(),
    keeperNonce,
    options,
    list(signature),
    check,
  );
  return [accountEntry, keeperEntry];
}

/** Random positive 63-bit nonces. */
export function freshNonces(): [bigint, bigint] {
  const [a, b] = crypto.getRandomValues(new BigUint64Array(2));
  const first = a! >> 1n;
  const second = b! >> 1n;
  return first === second ? freshNonces() : [first, second];
}

function delegated(publicKey: string): xdr.ScVal {
  return list(symbol("Delegated"), address(publicKey));
}

function invocation(contract: string, functionName: string, args: xdr.ScVal[]): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contract).toScAddress(),
        functionName,
        args,
      }),
    ),
    subInvocations: [],
  });
}

function payload(nonce: bigint, options: SigningOptions, root: xdr.SorobanAuthorizedInvocation): Uint8Array {
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(new TextEncoder().encode(options.networkPassphrase)),
      nonce: xdr.Int64.fromString(nonce.toString()),
      signatureExpirationLedger: options.expirationLedger,
      invocation: root,
    }),
  );
  return hash(preimage.toXDR());
}

function entry(
  who: string,
  nonce: bigint,
  options: SigningOptions,
  signature: xdr.ScVal,
  rootInvocation: xdr.SorobanAuthorizedInvocation,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(who).toScAddress(),
        nonce: xdr.Int64.fromString(nonce.toString()),
        signatureExpirationLedger: options.expirationLedger,
        signature,
      }),
    ),
    rootInvocation,
  });
}
