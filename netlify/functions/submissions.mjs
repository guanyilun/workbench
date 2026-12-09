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

export default request => serveSubmissions(request, {
  getUser,
  store: getStore("workbench-evidence"),
  env: process.env,
});
