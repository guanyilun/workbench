const FUNCTION_URL = "/.netlify/functions/projects";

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

function json(body, status = 200) {
  return response(JSON.stringify(body), status, { "Content-Type": "application/json" });
}

function projectUrl(id, artifact) {
  const params = new URLSearchParams({ project: id });
  if (artifact) params.set("artifact", artifact);
  return FUNCTION_URL + "?" + params;
}

function configuredProjects(value) {
  const projects = JSON.parse(value ?? "[]");
  const ids = new Set();
  for (const project of projects) {
    if (
      !/^[a-z0-9-]+$/.test(project.id ?? "") ||
      ids.has(project.id) ||
      !project.name ||
      (project.public !== undefined && typeof project.public !== "boolean") ||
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
  return projects;
}

async function githubFile(project, file, token, requestFile) {
  if (!token) throw new Error("Missing repository credential");
  const repository = project.repository.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`https://api.github.com/repos/${repository}/contents/${encodeURIComponent(file)}`);
  url.searchParams.set("ref", project.commit);
  const result = await requestFile(url, {
    headers: {
      Accept: "application/vnd.github.raw+json",
      Authorization: `Bearer ${token}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!result.ok) throw new Error("Could not read repository file");
  return result;
}

export async function serveProjects(request, { getUser, env, requestFile = fetch }) {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("project");
    const artifact = searchParams.get("artifact");
    const projects = configuredProjects(env.WORKBENCH_PRIVATE_PROJECTS);

    if (!id) {
      const user = await getUser();
      return json({
        signedIn: Boolean(user),
        projects: projects
          .filter(project => project.public || user?.roles?.includes(project.role))
          .map(project => ({ name: project.name, manifest: projectUrl(project.id) })),
      });
    }

    const project = projects.find(project => project.id === id);
    if (!project?.public) {
      const user = await getUser();
      if (!user) return json({ error: "Sign in to view this project" }, 401);
      if (!project || !user.roles?.includes(project.role)) return json({ error: "Not found" }, 404);
    }
    if (!project || (artifact && !project.artifacts.includes(artifact))) {
      return json({ error: "Not found" }, 404);
    }

    const result = await githubFile(project, artifact || "project.json", env.WORKBENCH_GITHUB_TOKEN, requestFile);
    if (artifact) {
      return response(result.body, 200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${artifact}"`,
      });
    }

    const manifest = await result.json();
    for (const task of manifest.tasks) {
      task.links = (task.links ?? [])
        .filter(link => project.artifacts.includes(link.href))
        .map(link => ({ label: link.label, href: projectUrl(project.id, link.href) }));
    }
    return json(manifest);
  } catch {
    return json({ error: "Configured projects are currently unavailable" }, 503);
  }
}
