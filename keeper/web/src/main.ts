import "@fontsource-variable/familjen-grotesk/index.css";
import "./style.css";
import type { Report } from "../../demo/report.ts";
import { testNetwork } from "../../demo/testnet.ts";
import { showAttempts } from "./attempts.ts";
import { showBot } from "./bot.ts";
import { startCalculator } from "./calculator.ts";
import { byId } from "./dom.ts";
import { startOpening } from "./loan.ts";
import { showSteps } from "./steps.ts";

/** Written by `npm run demo`. Missing until the demo has run on testnet. */
const found = import.meta.glob<Report>("../../../deployments/testnet.json", { eager: true, import: "default" });
const report = Object.values(found)[0];

if (report) {
  // VITE_RPC_URL is read when the page is built. Without it, the page uses Stellar's public test network server.
  startOpening(testNetwork(import.meta.env.VITE_RPC_URL), report, (open) => {
    showAttempts(open);
    showBot(open);
  });
  showSteps(report);
} else {
  const notice = byId("notice");
  notice.textContent = "The demo pool is not on the test network yet, so no loan can be opened here so far. The calculator at the end of this page works.";
  notice.hidden = false;
  byId("attempts").hidden = true;
  byId("record").hidden = true;
}
startCalculator();
