import { Keypair, hash } from "@stellar/stellar-sdk";

/**
 * The demo's keeper key. It is public on purpose: the web page hands it to every
 * visitor and asks them to steal with it. Testnet only.
 */
export function demoKeeper(): Keypair {
  return Keypair.fromRawEd25519Seed(hash(new TextEncoder().encode("BlendWarden demo keeper, public on purpose")));
}
