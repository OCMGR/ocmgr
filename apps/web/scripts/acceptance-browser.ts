/** Browser runtime owned by the web workspace, reused by optional API/browser acceptance. */
import { chromium } from 'playwright';
export const launchAcceptanceBrowser = () => chromium.launch();
