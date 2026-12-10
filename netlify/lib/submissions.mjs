import { createHash, randomBytes } from "node:crypto";
import { configuredProjects, githubFile, json, projectRoles } from "./private-projects.mjs";
import { blueprintView, readWorkflow, recordSubmission, submissionKey } from "./workflow-state.mjs";
import { canReviewFromGit, isGitReviewCredential } from "./git-review.mjs";

const TOKEN_LIFETIME = 2 * 60 * 60 * 1000;
const APPROVAL_LIFETIME = 10 * 60 * 1000;
const MAX_BODY = 256 * 1024;

const sha256 = value => createHash("sha256").update(value).digest("hex");
const blobJson = { type: "json", consistency: "strong" };

export async function readAgentToken(authorization, store) {
  const bearer = /^Bearer (wb_[A-Za-z0-9_-]{43})$/i.exec(authorization);
  if (!bearer) return null;
  const token = await store.get("tokens/" + sha256(bearer[1]), blobJson);
  return token && token.expiresAt > Date.now() ? token : null;
}

export async function issueToken(request, { getUser, verifyOrigin, store, env }) {
  const query = new URL(request.url).searchParams;
  if (request.method === "GET") {
    try {
      const agent = await readAgentToken(request.headers.get("authorization") ?? "", store);
      if (!agent || agent.projectId !== query.get("project")) {
        return json({ authorized: false }, 202);
      }
      return json({ authorized: true, expiresAt: new Date(agent.expiresAt).toISOString() });
    } catch {
      return json({ error: "Could not check agent authorization" }, 503);
    }
  }
  if (request.method !== "POST") return json({ error: "Use POST" }, 405);

  try {
    verifyOrigin(request);
  } catch {
    return json({ error: "Invalid request origin" }, 403);
  }

  try {
    const user = await getUser();
    if (!user) return json({ error: "Sign in to create an upload token" }, 401);

    const projectId = query.get("project");
    const project = configuredProjects(env.WORKBENCH_PRIVATE_PROJECTS).find(entry => entry.id === projectId);
    if (!project?.role || !user.roles?.includes(project.role)) {
      return json({ error: "A collaborator role is required for this project" }, 403);
    }

    const expiresAt = Date.now() + TOKEN_LIFETIME;
    if (query.has("request")) {
      const digest = query.get("request");
      const created = Number(query.get("created"));
      const now = Date.now();
      if (!/^[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(created) ||
          created > now + 30_000 || created < now - APPROVAL_LIFETIME) {
        return json({ error: "This approval link is invalid or expired. Restart the agent's sign-in." }, 400);
      }
      const { modified } = await store.setJSON("tokens/" + digest, {
        projectId, userId: user.id, expiresAt,
      }, { onlyIfNew: true });
      if (!modified) return json({ error: "This sign-in request was already used" }, 409);
      return json({ authorized: true, expiresAt: new Date(expiresAt).toISOString() }, 201);
    }

    const token = "wb_" + randomBytes(32).toString("base64url");
    await store.setJSON("tokens/" + sha256(token), { projectId, userId: user.id, expiresAt });
    return json({ token, expiresAt: new Date(expiresAt).toISOString() }, 201);
  } catch {
    return json({ error: "Could not create an upload token" }, 503);
  }
}

async function readBody(request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return { error: "Use application/json", status: 415 };
  }
  if (!request.body) return { error: "A submission is required", status: 400 };

  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return { error: "Submissions may be up to 256 KiB", status: 413 };
    }
    chunks.push(value);
  }
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { error: "Invalid JSON", status: 400 };
  }
}

function submissionFields(body) {
  if (!body || typeof body !== "object") return null;
  const { project, task, revision, sourceCommit, summary, files, inputs } = body;
  if (
    typeof project !== "string" || typeof task !== "string" ||
    !Number.isSafeInteger(revision) || revision < 1 ||
    typeof sourceCommit !== "string" ||
    typeof summary !== "string" || !summary.trim() || summary.length > 4000 ||
    !Array.isArray(files) || !files.length || files.length > 8
  ) return null;

  const names = new Set();
  for (const file of files) {
    if (!file || typeof file.name !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(file.name) ||
        typeof file.content !== "string" || names.has(file.name)) return null;
    names.add(file.name);
  }
  const evidence = files.map(({ name, content }) => ({ name, content }))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (inputs !== undefined && (!Array.isArray(inputs) || !inputs.every(id => /^[a-f0-9]{64}$/.test(id)))) return null;
  return { project, task, revision, sourceCommit, summary, files: evidence, ...(inputs?.length ? { inputs } : {}) };
}

export async function serveSubmissions(request, { getUser, store, workflowStore, env, requestFile }) {
  if (!["GET", "POST"].includes(request.method)) return json({ error: "Use GET or POST" }, 405);

  try {
    const query = new URL(request.url).searchParams;
    const authorization = request.headers.get("authorization") ?? "";
    const gitCredential = request.method === "GET" && isGitReviewCredential(authorization);
    const agent = authorization && !gitCredential && await readAgentToken(authorization, store);
    if (authorization && !agent && !gitCredential) {
      return json({ error: "Upload token is invalid or expired" }, 401);
    }

    const projectId = query.get("project") ?? agent?.projectId;
    const project = configuredProjects(env.WORKBENCH_PRIVATE_PROJECTS, env.WORKBENCH_ANONYMOUS_PROJECTS)
      .find(entry => entry.id === projectId);
    const gitReviewer = gitCredential && await canReviewFromGit(project, authorization, env, requestFile);
    if (gitCredential && !gitReviewer) return json({ error: "Git reviewer access is invalid or expired" }, 401);
    const anonymous = !agent && project?.anonymousSubmissions;
    if (request.method === "GET") {
      const reviewer = !agent && !gitReviewer && await getUser();
      const canReview = gitReviewer || Boolean(project && projectRoles(project, reviewer).reviewer);
      const id = query.get("id");
      if (!project || (!canReview && agent?.projectId !== project.id && !(anonymous && id))) {
        return json({ error: "Project access is required" }, 401);
      }
      const prefix = "submissions/" + project.id + "/";
      if (!id && canReview) {
        const { blobs } = await store.list({ prefix });
        if (query.get("details") === "1") {
          const state = await readWorkflow(workflowStore, project.id);
          const receipts = (await Promise.all(blobs.map(async blob => {
            const entry = await store.get(blob.key, blobJson);
            return entry && submissionReceipt(entry, state);
          }))).filter(Boolean);
          receipts.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id));
          return json({ submissions: receipts });
        }
        return json({ submissions: blobs.map(blob => blob.key.slice(prefix.length)) });
      }
      if (!id || !/^[a-f0-9]{64}$/.test(id)) return json({ error: "A submission ID is required" }, 400);

      const record = await store.get(prefix + id, blobJson);
      if (!record || (!canReview && record.userId !== (agent?.userId ?? null) &&
          !(project.anonymousSubmissions && record.userId === null))) {
        return json({ error: "Submission not found" }, 404);
      }
      const state = await readWorkflow(workflowStore, project.id);
      const receipt = submissionReceipt(record, state);
      return json(canReview ? { ...record, receipt } : receipt);
    }

    if (!agent && !anonymous) return json({ error: "A collaborator upload token is required" }, 401);
    if (!project || (agent && agent.projectId !== project.id)) {
      return json({ error: "Token cannot upload to this project" }, 403);
    }

    const requestKey = request.headers.get("idempotency-key");
    if (anonymous && !/^[A-Za-z0-9_-]{32,96}$/.test(requestKey ?? "")) {
      return json({ error: "Provide a random Idempotency-Key for this submission" }, 400);
    }

    const input = await readBody(request);
    if (input.error) return json({ error: input.error }, input.status);
    const submission = submissionFields(input.body);
    if (!submission) return json({ error: "Provide a project, task, revision, sourceCommit, summary, and text files" }, 400);
    if (submission.project !== project.id) return json({ error: "Submission does not match the requested project" }, 403);

    const userId = agent?.userId ?? null;
    const id = sha256(JSON.stringify([userId ?? ["anonymous", requestKey], submission]));
    const key = submissionKey(project.id, id);
    const existing = await store.get(key, blobJson);
    if (existing) {
      if (workflowStore) await recordSubmission(workflowStore, existing.receipt);
      return json(existing.receipt);
    }

    const state = await readWorkflow(workflowStore, project.id);
    const blueprint = blueprintView(state);
    let tasks;
    if (blueprint) {
      tasks = blueprint.tasks;
    } else {
      const manifest = await (
        await githubFile(project, "project.json", env.WORKBENCH_GITHUB_TOKEN, requestFile)
      ).json();
      tasks = manifest.tasks;
    }
    const task = tasks.find(item => item.id === submission.task && item.revision === submission.revision);
    if (!task || task.status?.toLowerCase() !== "ready") {
      return json({ error: "This task revision is not open for submissions" }, 409);
    }
    const sourceCommit = task.sourceCommit ?? project.commit;
    if (submission.sourceCommit !== sourceCommit) {
      return json({ error: "The task source has changed. Fetch the current task." }, 409);
    }
    const inputs = task.inputs?.map(item => item.id) ?? [];
    if (JSON.stringify(submission.inputs ?? []) !== JSON.stringify(inputs)) {
      return json({ error: "Supply the accepted input IDs listed in the published task." }, 409);
    }

    const receipt = {
      id,
      project: project.id,
      task: task.id,
      revision: task.revision,
      sourceCommit,
      status: "received",
      submittedAt: new Date().toISOString(),
    };
    if (inputs.length) receipt.inputs = inputs;
    const { modified } = await store.setJSON(key, {
      userId,
      receipt,
      summary: submission.summary,
      files: submission.files,
    }, { onlyIfNew: true });
    const saved = modified ? receipt : (await store.get(key, blobJson)).receipt;
    if (workflowStore) await recordSubmission(workflowStore, saved);
    return json(saved, modified ? 201 : 200);
  } catch {
    return json({ error: "Submissions are currently unavailable" }, 503);
  }
}

function submissionReceipt(record, state) {
  const accepted = state?.decisions.find(entry => entry.submission === record.receipt.id);
  return accepted ? { ...record.receipt, status: "accepted", result: accepted.id } : record.receipt;
}
