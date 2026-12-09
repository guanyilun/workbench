import { getStore } from "@netlify/blobs";
import { getUser, verifyRequestOrigin } from "@netlify/identity";
import { readAgentToken } from "../lib/submissions.mjs";
import { serveWorkflow } from "../lib/workflow.mjs";

export const config = { path: "/api/workflow" };

export default request => {
  const store = getStore("workbench-evidence");
  return serveWorkflow(request, {
    store, getUser, verifyOrigin: verifyRequestOrigin, env: process.env,
    getAgent: authorization => readAgentToken(authorization, store),
  });
};
