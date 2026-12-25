import type { Said } from "./words.ts";

type Child = Node | string;

/** Builds an element. Text is always inserted as text, never as HTML. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as T;
}

/** The first words stand out, in the colour of good or bad news. */
export const spoken = ({ lead, rest }: Said): Child[] => [el("strong", {}, lead), " ", rest];

/**
 * Runs `work` at each click, once at a time. The button is not disabled meanwhile,
 * because a disabled button loses the keyboard focus.
 */
export function onClick(button: HTMLButtonElement, work: () => Promise<void>): void {
  button.addEventListener("click", async () => {
    if (button.ariaDisabled === "true") return;
    button.ariaDisabled = "true";
    await work();
    button.ariaDisabled = null;
  });
}

const explorer = (kind: "tx" | "contract", id: string) => `https://stellar.expert/explorer/testnet/${kind}/${id}`;

/** `about` tells links with the same text apart for those who hear them. */
export const transactionLink = (hash: string, text = "See the transaction", about = ""): HTMLAnchorElement =>
  el("a", { href: explorer("tx", hash) }, text, ...(about ? [el("span", { class: "unseen" }, `: ${about}`)] : []));

export const contractLink = (id: string): HTMLAnchorElement => el("a", { href: explorer("contract", id) }, id);
