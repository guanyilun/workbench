import { configuredProjects, githubFile, githubMainCommit, json } from "./private-projects.mjs";
import { importGitRelease, strongJSON, submissionKey, WorkflowError } from "./workflow-state.mjs";

const COMMIT = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;

function parseRelease(value) {
  if (value?.version !== 1 || (value.previousRelease !== null && !COMMIT.test(value.previousRelease ?? "")) ||
      (value.publish !== undefined && !COMMIT.test(value.publish?.baseCommit ?? "")) ||
      !Array.isArray(value.accept) || (!value.publish && !value.accept.length)) {
    throw new WorkflowError("Invalid workbench-release.json", 400);
  }
  const accept = value.accept.map(decision => {
    if (!decision || !DIGEST.test(decision.submission ?? "") || !FILENAME.test(decision.artifact ?? "") ||
        !DIGEST.test(decision.sha256 ?? "") || typeof decision.conclusion !== "string" ||
        !decision.conclusion.trim() || decision.conclusion.length > 1000) {
      throw new WorkflowError("Each Git acceptance needs a receipt, artifact name, digest and conclusion.", 400);
    }
    const { submission, artifact, sha256, conclusion } = decision;
    return { submission, artifact, sha256, conclusion: conclusion.trim() };
  });
  return { previousRelease: value.previousRelease, accept,
    ...(value.publish ? { publish: { baseCommit: value.publish.baseCommit } } : {}) };
}

export async function serveWorkflowSync(request, { env, store, requestFile }) {
  if (request.method !== "POST") return json({ error: "Use POST" }, 405);

  try {
    const { searchParams } = new URL(request.url);
    const project = configuredProjects(env.WORKBENCH_PRIVATE_PROJECTS, env.WORKBENCH_ANONYMOUS_PROJECTS)
      .find(item => item.id === searchParams.get("project") && item.public && item.anonymousSubmissions);
    if (!project) return json({ error: "Git release sync is unavailable for this project" }, 404);

    const token = env.WORKBENCH_GITHUB_TOKEN;
    const commit = await githubMainCommit(project, token, requestFile);
    const readFile = async (pin, filename) => (await githubFile(
      { ...project, commit: pin }, filename, token, requestFile,
    )).json();
    let incoming;
    try {
      incoming = await readFile(commit, "workbench-release.json");
    } catch (error) {
      if (error.status === 404) return json({ error: "No Workbench release is committed to main." }, 404);
      if (error instanceof SyntaxError) return json({ error: "The Git release is not valid JSON." }, 400);
      throw error;
    }
    const release = parseRelease(incoming);
    const [baseline, manifest, records] = await Promise.all([
      release.publish ? readFile(project.commit, "project.json") : null,
      release.publish ? readFile(commit, "project.json") : null,
      Promise.all(release.accept.map(item => store.get(submissionKey(project.id, item.submission), strongJSON))),
    ]);
    const result = await importGitRelease(store, project, baseline, manifest, commit, release, records);
    return json({ project: project.id, commit: result.commit, blueprint: result.blueprint, changed: result.changed });
  } catch (error) {
    if (error instanceof WorkflowError) return json({ error: error.message }, error.status);
    return json({ error: "Could not import the Git release" }, 503);
  }
}
