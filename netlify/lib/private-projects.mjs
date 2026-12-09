import { acceptedArtifactUrl, blueprintView, readWorkflow } from "./workflow-state.mjs";

const FUNCTION_URL = "/api/projects";

function response(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "Netlify-CDN-Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

export function json(body, status = 200) {
  return response(JSON.stringify(body), status, { "Content-Type": "application/json" });
}

function projectUrl(id, artifact, commit) {
  const params = new URLSearchParams({ project: id });
  if (artifact) params.set("artifact", artifact);
  if (commit) params.set("commit", commit);
  return FUNCTION_URL + "?" + params;
}

export function projectRoles(project, user) {
  const has = role => Boolean(project.role && user?.roles?.includes(role));
  const maintainer = has(project.role + "-maintainer");
  return {
    contributor: has(project.role),
    reviewer: maintainer || has(project.role + "-reviewer"),
    maintainer,
  };
}

export function configuredProjects(value, anonymousProjects = "") {
  const projects = JSON.parse(value ?? "[]");
  const ids = new Set();
  const anonymousIds = new Set(anonymousProjects.split(",").map(id => id.trim()));
  for (const project of projects) {
    if (
      !/^[a-z0-9-]+$/.test(project.id ?? "") ||
      ids.has(project.id) ||
      !project.name ||
      (project.public !== undefined && typeof project.public !== "boolean") ||
      (project.anonymousSubmissions !== undefined && typeof project.anonymousSubmissions !== "boolean") ||
      (project.anonymousSubmissions && !project.public) ||
      (!project.public && !project.role) ||
      !/^[\w.-]+\/[\w.-]+$/.test(project.repository ?? "") ||
      !/^[a-f0-9]{40}$/i.test(project.commit ?? "") ||
      !Array.isArray(project.artifacts) ||
      project.artifacts.some(file => typeof file !== "string" || !/^[\w.-]+\.(zip|json)$/.test(file))
    ) {
      throw new Error("Invalid private project configuration");
    }
    ids.add(project.id);
  }
  return projects.map(project => ({
    ...project,
    anonymousSubmissions: Boolean(project.public && (project.anonymousSubmissions || anonymousIds.has(project.id))),
  }));
}

async function githubRequest(project, path, token, requestFile, accept) {
  if (!token) throw new Error("Missing repository credential");
  const repository = project.repository.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`https://api.github.com/repos/${repository}/${path}`);
  const result = await requestFile(url, {
    headers: {
      Accept: accept,
      Authorization: `Bearer ${token}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!result.ok) throw Object.assign(new Error("Could not read the project repository"), { status: result.status });
  return result;
}

export function githubFile(project, file, token, requestFile = fetch) {
  return githubRequest(project, `contents/${encodeURIComponent(file)}?ref=${encodeURIComponent(project.commit)}`,
    token, requestFile, "application/vnd.github.raw+json");
}

export async function githubMainCommit(project, token, requestFile = fetch) {
  const info = await (await githubRequest(project, "git/ref/heads/main", token,
    requestFile, "application/vnd.github+json")).json();
  if (info.ref !== "refs/heads/main" || info.object?.type !== "commit" ||
      !/^[a-f0-9]{40}$/.test(info.object.sha)) {
    throw new Error("Invalid main branch reference");
  }
  return info.object.sha;
}

export async function serveProjects(request, { getUser, getAgent, env, store, requestFile = fetch }) {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("project");
    const artifact = searchParams.get("artifact");
    const projects = configuredProjects(env.WORKBENCH_PRIVATE_PROJECTS, env.WORKBENCH_ANONYMOUS_PROJECTS);
    const authorization = request.headers.get("authorization");
    const agent = authorization && await getAgent(authorization);
    if (authorization && !agent) return json({ error: "Upload token is invalid or expired" }, 401);

    if (!id) {
      const user = !agent && await getUser();
      return json({
        signedIn: Boolean(user),
        projects: projects.flatMap(project => {
          const roles = projectRoles(project, user);
          if (!project.public && agent?.projectId !== project.id && !roles.contributor && !roles.reviewer) return [];
          return [{
            name: project.name, manifest: projectUrl(project.id), canUpload: roles.contributor,
            canReview: roles.reviewer, canMaintain: roles.maintainer,
          }];
        }),
      });
    }

    const project = projects.find(project => project.id === id);
    if (!project?.public && (!project || agent?.projectId !== project.id)) {
      const user = !agent && await getUser();
      if (agent) return json({ error: "Not found" }, 404);
      if (!user) return json({ error: "Sign in to view this project" }, 401);
      if (!project || !Object.values(projectRoles(project, user)).some(Boolean)) {
        return json({ error: "Not found" }, 404);
      }
    }
    if (!project || (artifact && !project.artifacts.includes(artifact))) {
      return json({ error: "Not found" }, 404);
    }

    const state = await readWorkflow(store, project.id);
    const blueprint = blueprintView(state);
    if (artifact) {
      const commit = searchParams.get("commit") ?? project.commit;
      const published = state?.blueprints.some(item => item.tasks.some(task =>
        task.sourceCommit === commit && task.links.some(link => link.href === artifact)));
      if (commit !== project.commit && !published) return json({ error: "Not found" }, 404);
      const result = await githubFile({ ...project, commit }, artifact, env.WORKBENCH_GITHUB_TOKEN, requestFile);
      return response(result.body, 200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${artifact}"`,
      });
    }

    const manifest = blueprint ? {
      description: blueprint.description,
      blueprintVersion: blueprint.version,
      tasks: blueprint.tasks.map(({ specDigest, inputs, accepted, ...task }) => ({
        ...task,
        inputs: inputs.map(item => ({
          result: item.id, name: item.artifact, sha256: item.sha256,
          href: acceptedArtifactUrl(project.id, item.id),
        })),
        accepted: accepted ? {
          result: accepted.id, name: accepted.artifact, sha256: accepted.sha256,
          conclusion: accepted.conclusion, href: acceptedArtifactUrl(project.id, accepted.id),
        } : null,
      })),
    } : await (await githubFile(project, "project.json", env.WORKBENCH_GITHUB_TOKEN, requestFile)).json();
    manifest.projectId = project.id;
    manifest.sourceCommit = blueprint?.commit ?? project.commit;
    manifest.anonymousSubmissions = Boolean(project.anonymousSubmissions);
    for (const task of manifest.tasks) {
      task.links = (task.links ?? [])
        .filter(link => project.artifacts.includes(link.href))
        .map(link => ({ label: link.label, href: projectUrl(project.id, link.href, task.sourceCommit) }));
    }
    return json(manifest);
  } catch {
    return json({ error: "Configured projects are currently unavailable" }, 503);
  }
}
