import type { Report } from "../../demo/report.ts";
import { byId, el, spoken, transactionLink } from "./dom.ts";
import { stepAnswer } from "./words.ts";

/** What `npm run demo` recorded on the test network. */
export function showSteps({ steps }: Report): void {
  byId("steps").replaceChildren(
    ...steps.map((step) => {
      const said = stepAnswer(step);
      const link = step.hash ? [transactionLink(step.hash, "See the transaction", step.what)] : [];
      return el("li", { class: said.tone }, el("span", {}, step.what), el("span", {}, ...spoken(said)), ...link);
    }),
  );
}
