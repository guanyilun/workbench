import { getStore } from "@netlify/blobs";
import { serveRTC } from "../lib/rtc.mjs";

export const config = {
  path: "/api/rtc",
  rateLimit: {
    action: "rate_limit", aggregateBy: ["ip"], windowLimit: 80, windowSize: 60,
  },
};

export default request => serveRTC(request, {
  store: getStore("workbench-rtc"),
  workflowStore: getStore("workbench-evidence"),
  env: process.env,
});
