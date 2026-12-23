import "@fontsource-variable/familjen-grotesk/index.css";
import "./style.css";
import type { Report } from "../../demo/report.ts";
import { startCalculator } from "./calculator.ts";
import { byId } from "./dom.ts";
import { showSteps, startChallenge } from "./loan.ts";

/** Written by `npm run demo`. Missing until the demo has run on testnet. */
const found = import.meta.glob<Report>("../../../deployments/testnet.json", { eager: true, import: "default" });
const report = Object.values(found)[0];

if (report) {
  startChallenge(report);
  showSteps(report);
} else {
  const notice = byId("notice");
  notice.textContent = "The demo pool is not on the test network yet, so no loan can be opened so far.";
  notice.hidden = false;
  byId("proof").closest("section")!.hidden = true;
}
startCalculator();
