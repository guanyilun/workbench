import { getUser } from "@netlify/identity";
import { serveProjects } from "../lib/private-projects.mjs";

export default request => serveProjects(request, { getUser, env: process.env });
