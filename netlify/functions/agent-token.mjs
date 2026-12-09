import { getStore } from "@netlify/blobs";
import { getUser, verifyRequestOrigin } from "@netlify/identity";
import { issueToken } from "../lib/submissions.mjs";

export const config = { path: "/api/agent-token" };

export default request => issueToken(request, {
  getUser,
  verifyOrigin: verifyRequestOrigin,
  store: getStore("workbench-evidence"),
  env: process.env,
});
