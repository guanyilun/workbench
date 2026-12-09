import { getStore } from "@netlify/blobs";
import { getUser } from "@netlify/identity";
import { serveSubmissions } from "../lib/submissions.mjs";

export const config = { path: "/api/submissions" };

export default request => serveSubmissions(request, {
  getUser,
  store: getStore("workbench-evidence"),
  env: process.env,
});
