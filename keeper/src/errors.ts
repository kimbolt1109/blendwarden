/** Tells a contract's refusal apart from every other fault, and puts it into words. */

import { xdr } from "@stellar/stellar-sdk";

export const KNOWN_ERRORS: Readonly<Record<number, string>> = {
  9: "The token: the pool may not take that much, because the allowance is used up or has ended",
  10: "The token: the account does not hold that much",
  1200: "Blend: this request does not fit the loan, for example because no auction is open",
  1205: "Blend: the loan would still be unhealthy",
  1206: "Blend: this pool status does not allow it",
  1207: "Blend: too much of this token is lent out",
  1210: "Blend: a price is missing or more than a day old",
  1212: "Blend: a liquidation auction is in progress",
  1217: "Blend: the loan does not have that much collateral",
  1220: "Blend: the pool takes no more of this token",
  1223: "Blend: this token is closed for new collateral",
  1224: "Blend: the collateral would be worth less than the pool's minimum",
  3000: "The account: it has no rule with this number",
  3002: "The account: the key's rule does not cover this contract, or has ended",
  3016: "The account: the key does not belong to this rule",
  4201: "BlendWarden: not installed",
  4202: "BlendWarden: nobody signed",
  4203: "BlendWarden: not the pool this rule is for",
  4204: "BlendWarden: function not allowed",
  4205: "BlendWarden: wrong number of arguments",
  4206: "BlendWarden: the money would leave the account",
  4207: "BlendWarden: the requests cannot be read",
  4208: "BlendWarden: no requests, or too many in one call",
  4209: "BlendWarden: request type not allowed",
  4210: "BlendWarden: token not allowed for this",
  4211: "BlendWarden: amount outside the limit",
  4212: "BlendWarden: the cancel request is not in its proper form",
  4213: "BlendWarden: these limits are not valid",
  4214: "BlendWarden: the call does not end with a request that makes Blend check the loan",
};

export function explain(code: number): string {
  return `${KNOWN_ERRORS[code] ?? "A contract refused"} (${code})`;
}

/**
 * The error code a contract gave, or undefined when something else went wrong.
 * `report` is the host's text: the error first, then its log with the newest line on top.
 */
export function refusalCode(report: string): number | undefined {
  const kind = /Error\((\w+), /.exec(report)?.[1];
  // When a smart account turns a call down, the host only says "Auth" and keeps the account's reason in the log.
  if (kind !== "Contract" && kind !== "Auth") return undefined;
  const code = /Error\(Contract, #(\d+)\)/.exec(report)?.[1];
  return code === undefined ? undefined : Number(code);
}

/** The same kind of text, made from what a node keeps about a transaction that failed on the ledger. */
export function reportOf(events: xdr.DiagnosticEvent[]): string {
  return events
    .toReversed()
    .flatMap(({ event }) => {
      const { topics, data } = event.body.v0;
      return [...topics, data].flatMap(errorsIn);
    })
    .join("\n");
}

function errorsIn(value: xdr.ScVal): string[] {
  if (value.type === "scvVec") return (value.vec ?? []).flatMap(errorsIn);
  if (value.type !== "scvError") return [];
  const { error } = value;
  return [error.type === "sceContract" ? `Error(Contract, #${error.contractCode})` : `Error(${error.type.slice("sce".length)}, )`];
}

/** RPC servers answer with plain objects, and `fetch` hides its reason in `cause`. */
export function messageOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error);
  const { message, cause } = error as { message?: unknown; cause?: unknown };
  if (typeof message !== "string") return JSON.stringify(error);
  return cause ? `${message} (${messageOf(cause)})` : message;
}
