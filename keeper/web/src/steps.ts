import type { Report, Step } from "../../demo/report.ts";
import { byId, el, spoken, transactionLink } from "./dom.ts";
import { stepAnswer } from "./words.ts";

/** What `npm run demo` recorded on the test network. */
export function showSteps({ steps }: Report): void {
  for (const part of ["theft", "attempt", "rescue"] as const) {
    byId(`${part}-steps`).replaceChildren(...steps.filter((step) => step.part === part).map(entry));
  }
}

function entry(step: Step): HTMLElement {
  const said = stepAnswer(step);
  const link = step.hash ? [transactionLink(step.hash, "See the transaction", step.what)] : [];
  const answer = said.lead ? [el("span", {}, ...spoken(said))] : [];
  return el("li", { class: said.tone }, el("span", {}, step.what), ...answer, ...link);
}
