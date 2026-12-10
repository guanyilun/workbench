import { timingSafeEqual } from "node:crypto";
import { githubFile, githubMainCommit } from "./private-projects.mjs";
import { sha256 } from "./workflow-state.mjs";

export const isGitReviewCredential = authorization => /^Bearer wr_/.test(authorization ?? "");

export async function canReviewFromGit(project, authorization, env, requestFile) {
  const match = /^Bearer (wr_[A-Za-z0-9_-]{43})$/.exec(authorization ?? "");
  if (!project?.public || !project.anonymousSubmissions || !match) return false;

  const token = env.WORKBENCH_GITHUB_TOKEN;
  const commit = await githubMainCommit(project, token, requestFile);
  let policy;
  try {
    policy = await (await githubFile({ ...project, commit }, "workbench-review-keys.json", token, requestFile)).json();
  } catch (error) {
    if (error.status === 404 || error instanceof SyntaxError) return false;
    throw error;
  }
  if (policy?.version !== 1 || policy.project !== project.id || !Array.isArray(policy.keys)) return false;
  const digest = Buffer.from(sha256(match[1]), "hex");
  const now = Date.now();
  return policy.keys.some(key => key && /^[a-f0-9]{64}$/.test(key.sha256 ?? "") &&
    typeof key.expiresAt === "string" && Date.parse(key.expiresAt) > now &&
    timingSafeEqual(digest, Buffer.from(key.sha256, "hex")));
}
