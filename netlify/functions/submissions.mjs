import { getStore } from "@netlify/blobs";
import { getUser } from "@netlify/identity";
import { serveSubmissions } from "../lib/submissions.mjs";

export const config = {
  path: "/api/submissions",
  rateLimit: {
    action: "rate_limit",
    aggregateBy: ["ip"],
    windowSize: 60,
    windowLimit: 15,
  },
};

export default request => {
  const store = getStore("workbench-evidence");
  return serveSubmissions(request, { getUser, store, workflowStore: store, env: process.env });
};
