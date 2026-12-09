import { getStore } from "@netlify/blobs";
import { serveWorkflowSync } from "../lib/workflow-sync.mjs";

export const config = {
  path: "/api/workflow-sync",
  rateLimit: { action: "rate_limit", aggregateBy: ["ip"], windowLimit: 12, windowSize: 60 },
};

export default request => serveWorkflowSync(request, {
  env: process.env, store: getStore("workbench-evidence"),
});
