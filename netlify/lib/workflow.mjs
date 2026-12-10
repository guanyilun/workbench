import { configuredProjects, githubFile, json, projectRoles } from "./private-projects.mjs";
import { canReviewFromGit, isGitReviewCredential } from "./git-review.mjs";
import {
  acceptSubmission, acceptedArtifactUrl, blueprintView, currentBlueprint, publishBlueprint, readWorkflow,
  sha256, strongJSON, submissionKey, WorkflowError,
} from "./workflow-state.mjs";

const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;

const withoutActor = ({ actor, ...fields }) => fields;

async function downloadResult(store, project, state, result) {
  const decision = state?.decisions.find(item => item.id === result);
  if (!decision) return json({ error: "Accepted artifact not found" }, 404);
  const record = await store.get(submissionKey(project.id, decision.submission), strongJSON);
  const file = record?.files.find(item => item.name === decision.artifact);
  if (!file || sha256(file.content) !== decision.sha256) {
    return json({ error: "Accepted artifact is temporarily unavailable" }, 503);
  }
  return new Response(file.content, { headers: {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${decision.artifact}"`,
    "Cache-Control": "private, no-store",
    "Netlify-CDN-Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  } });
}

export async function serveWorkflow(request, { store, env, getUser, getAgent, verifyOrigin, requestFile }) {
  if (!["GET", "POST"].includes(request.method)) return json({ error: "Use GET or POST" }, 405);
  const query = new URL(request.url).searchParams;

  try {
    const project = configuredProjects(env.WORKBENCH_PRIVATE_PROJECTS, env.WORKBENCH_ANONYMOUS_PROJECTS)
      .find(entry => entry.id === query.get("project"));
    if (!project) return json({ error: "Project not found" }, 404);
    const bearer = request.headers.get("authorization");
    const gitCredential = request.method === "GET" && isGitReviewCredential(bearer);
    const agent = bearer && !gitCredential && await getAgent(bearer);
    if (bearer && !agent && !gitCredential) return json({ error: "Workspace token is invalid or expired" }, 401);
    const gitReviewer = gitCredential && await canReviewFromGit(project, bearer, env, requestFile);
    if (gitCredential && !gitReviewer) return json({ error: "Git reviewer access is invalid or expired" }, 401);
    const user = !agent && !gitReviewer && await getUser();
    const roles = projectRoles(project, user);

    if (request.method === "GET") {
      if (!project.public && agent?.projectId !== project.id && !roles.contributor && !roles.reviewer) {
        return json({ error: "Project access is required" }, 401);
      }

      const state = await readWorkflow(store, project.id);
      const result = query.get("result");
      if (result) return await downloadResult(store, project, state, result);

      const after = Number(query.get("after") ?? 0);
      const events = state?.events ?? [];
      if (!Number.isSafeInteger(after) || after < 0 || after > events.length) {
        return json({ error: "Invalid activity cursor" }, 400);
      }
      const page = events.slice(after, after + 100);
      const cursor = page.at(-1)?.cursor ?? after;
      const blueprint = blueprintView(state);
      const tasks = blueprint?.tasks ?? (await (
        await githubFile(project, "project.json", env.WORKBENCH_GITHUB_TOKEN, requestFile)
      ).json()).tasks.map(task => ({ ...task, sourceCommit: project.commit, inputs: [] }));
      return json({
        project: project.id,
        blueprint: blueprint ? { version: blueprint.version, sourceCommit: blueprint.commit } : null,
        registeredCommit: project.commit,
        gitRelease: state?.gitRelease?.commit ?? null,
        ready: tasks.filter(task => task.status === "Ready" && (blueprint || !task.requires?.length)).map(task => ({
          task: task.id, revision: task.revision, sourceCommit: task.sourceCommit,
          inputs: task.inputs.map(item => ({
            decision: item.id, filename: item.artifact, sha256: item.sha256, href: acceptedArtifactUrl(project.id, item.id),
          })),
        })),
        cursor,
        hasMore: cursor < events.length,
        events: page.filter(item => gitReviewer || roles.reviewer || item.type !== "submission_received").map(withoutActor),
      });
    }

    if (!user) return json({ error: "Sign in as a project maintainer" }, 401);
    if (!roles.maintainer) return json({ error: "The project maintainer role is required" }, 403);
    try {
      verifyOrigin(request);
    } catch {
      return json({ error: "Invalid request origin" }, 403);
    }
    const action = await request.json().catch(() => null);
    if (action?.type === "publish") {
      const { commit, baseCommit } = action;
      if (!COMMIT.test(commit ?? "") || !COMMIT.test(baseCommit ?? "")) {
        return json({ error: "Specify full Git commits for the new and current blueprints" }, 400);
      }
      const known = currentBlueprint(await readWorkflow(store, project.id));
      if (known?.commit === commit) return json({ version: known.version, sourceCommit: known.commit });

      const readManifest = async pin => (await githubFile(
        { ...project, commit: pin }, "project.json", env.WORKBENCH_GITHUB_TOKEN, requestFile,
      )).json();
      const baseline = await readManifest(project.commit);
      const manifest = commit === project.commit ? baseline : await readManifest(commit);
      const published = await publishBlueprint(store, project, baseline, manifest, commit, baseCommit, user.id);
      return json({ version: published.version, sourceCommit: published.commit });
    }
    if (action?.type === "accept") {
      const { submission, artifact, conclusion } = action;
      if (!HASH.test(submission ?? "") || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(artifact ?? "") ||
          typeof conclusion !== "string" || !conclusion.trim() || conclusion.length > 1000) {
        return json({ error: "Specify the submission ID, artifact filename, and a scoped conclusion" }, 400);
      }
      const record = await store.get(submissionKey(project.id, submission), strongJSON);
      if (!record) return json({ error: "Submission not found" }, 404);
      const decision = await acceptSubmission(store, record, artifact, conclusion.trim(), user.id);
      return json({ ...withoutActor(decision), href: acceptedArtifactUrl(project.id, decision.id) });
    }
    return json({ error: "Choose publish or accept" }, 400);
  } catch (error) {
    if (error instanceof WorkflowError) return json({ error: error.message }, error.status);
    return json({ error: "Project workflow is currently unavailable" }, 503);
  }
}
