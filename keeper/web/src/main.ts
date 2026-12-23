import "@fontsource-variable/familjen-grotesk/index.css";
import "./style.css";
import { demoKeeper } from "../../demo/keeper-key.ts";
import type { Report } from "../../demo/report.ts";
import { showAttempts, showSteps } from "./attempts.ts";
import { byId } from "./dom.ts";
import { startCalculator } from "./calculator.ts";

/** Written by `npm run demo`. Missing until the demo has run on testnet. */
const found = import.meta.glob<Report>("../../../deployments/testnet.json", { eager: true, import: "default" });
const report = Object.values(found)[0];

byId("key").textContent = demoKeeper().secret();
if (report) {
  showAttempts(report);
  showSteps(report);
} else {
  const notice = byId("notice");
  notice.textContent = "The test loans are not on the network yet, so there is nothing to try here so far.";
  notice.hidden = false;
  byId("proof").closest("section")!.hidden = true;
}
startCalculator();
