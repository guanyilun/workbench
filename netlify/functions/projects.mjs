import { getUser } from "@netlify/identity";
import { getStore } from "@netlify/blobs";
import { serveProjects } from "../lib/private-projects.mjs";
import { readAgentToken } from "../lib/submissions.mjs";

export default request => serveProjects(request, {
  getUser,
  store: getStore("workbench-evidence"),
  getAgent: authorization => readAgentToken(authorization, getStore("workbench-evidence")),
  env: process.env,
});
