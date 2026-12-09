const registryUrl = new URL("./projects.json", location.href);
const projects = document.querySelector("#projects");
const description = document.querySelector("#project-description");
const tasks = document.querySelector("#tasks");
const detail = document.querySelector("#detail");
const workspace = document.querySelector(".workspace");
const loadStatus = document.querySelector(".load-status");
const signIn = document.querySelector("#sign-in");
const collaboratorAccess = document.querySelector("#collaborator-access");
const signOut = document.querySelector("#sign-out");
const sessionStatus = document.querySelector("#session-status");
const projectsApi = "/api/projects";
const sessionApi = "/.netlify/functions/session";

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function webUrl(path, base) {
  const url = new URL(path, base);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Expected an HTTP or HTTPS URL");
  }
  return url;
}

async function readJson(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json();
}

function agentInstructions(project, task, manifestUrl, entry) {
  const instructions = element("details", undefined, "agent-instructions");
  instructions.append(element("summary", "Work on this task with an agent"));
  const prompt = element("textarea");
  prompt.readOnly = true;
  prompt.rows = 10;
  prompt.setAttribute("aria-label", "Agent prompt");
  const uploadUrl = new URL("/api/submissions", location.origin);
  prompt.value = [
    "Work on a Scientific Workbench research task.",
    `Fetch the JSON project manifest at ${manifestUrl}. Select task "${task.id}" revision ${task.revision} and confirm sourceCommit is ${project.sourceCommit}.`,
    "Read the task question, inputs, submission format, and acceptance criterion. Resolve task links relative to the manifest URL and download the task bundle. If project requests require sign-in, use the upload token as a Bearer token on those Workbench API requests too. Send the token only to this Workbench origin. Work and run the supplied local checks in your own environment.",
    "Prepare a short report with the commands you ran, measured results, and any failures. Include the proposed solution and evidence as text files. Ask me to review the evidence before uploading.",
    `After I approve, POST JSON to ${uploadUrl} with Authorization: Bearer followed by the value of the WORKBENCH_TOKEN environment variable. If it is missing, give me the submission JSON and ask for a token. Keep the token out of prompts, files, and logs.`,
    'Use the fields project, task, revision, sourceCommit, summary, and files. Each file is an object with name and content strings. Send Content-Type: application/json. The complete request may be up to 256 KiB.',
    `Set project to "${project.projectId}", task to "${task.id}", revision to ${task.revision}, and sourceCommit to "${project.sourceCommit}".`,
    `Report the returned ID. Use GET ${uploadUrl}?id=<id> with the same authorization to check the receipt. A received submission is awaiting review.`,
  ].join("\n\n");
  const feedback = element("p");
  feedback.setAttribute("role", "status");
  const copy = element("button", "Copy agent prompt", "button");
  copy.type = "button";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(prompt.value);
      feedback.textContent = "Prompt copied.";
    } catch {
      prompt.select();
      feedback.textContent = "Use your keyboard shortcut to copy the selected prompt.";
    }
  });
  instructions.append(prompt, copy);

  if (entry.canUpload) {
    const create = element("button", "Get an upload token");
    create.type = "button";
    create.addEventListener("click", async () => {
      create.disabled = true;
      try {
        const query = new URLSearchParams({ project: project.projectId });
        const response = await fetch("/api/agent-token?" + query, { method: "POST" });
        if (!response.ok) throw new Error("Token request failed");
        const { token } = await response.json();
        const value = element("input");
        value.type = "password";
        value.readOnly = true;
        value.value = token;
        value.setAttribute("aria-label", "Upload token");
        const copyToken = element("button", "Copy token");
        copyToken.type = "button";
        copyToken.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(token);
            feedback.textContent = "Token copied. Set WORKBENCH_TOKEN in your agent's environment.";
          } catch {
            value.type = "text";
            value.select();
            feedback.textContent = "Copy the selected token and set WORKBENCH_TOKEN in your agent's environment.";
          }
        });
        create.replaceWith(value, copyToken);
        feedback.textContent = "Token ready. It expires in two hours.";
      } catch {
        create.disabled = false;
        feedback.textContent = "Could not create a token. Check your collaborator access and try again.";
      }
    });
    instructions.append(create);
  } else {
    instructions.append(element("p", "Invited collaborators can sign in to get an upload token."));
  }
  instructions.append(feedback);
  return instructions;
}

function showTask(task, project, manifestUrl, entry) {
  const sections = element("div", undefined, "sections");
  for (const { title, text } of task.sections ?? []) {
    const section = element("section");
    section.append(element("h3", title), element("p", text));
    sections.append(section);
  }

  const links = element("div", undefined, "actions");
  for (const { label, href } of task.links ?? []) {
    const link = element("a", label);
    link.href = webUrl(href, manifestUrl);
    links.append(link);
  }

  detail.replaceChildren(
    element("h2", task.title),
    element("p", `${task.id} · Revision ${task.revision} · ${task.status}`, "mono meta"),
    element("p", task.question),
    sections,
    links
  );
  if (project.projectId && project.sourceCommit && task.status.toLowerCase() === "ready") {
    detail.append(agentInstructions(project, task, manifestUrl, entry));
  }
  if (entry.canReview) {
    const review = element("a", "View submission IDs");
    review.href = "/api/submissions?" + new URLSearchParams({ project: project.projectId });
    detail.append(review);
  }
}

function showProject(project, manifestUrl, entry) {
  tasks.replaceChildren();
  detail.replaceChildren(element("p", "This project has no published tasks."));
  const taskButtons = [];

  for (const task of project.tasks) {
    const button = element("button", task.title, "task-link");
    button.type = "button";
    button.addEventListener("click", () => selectTask(task, button));
    taskButtons.push(button);
    tasks.append(button);
  }

  function selectTask(task, button) {
    for (const item of taskButtons) {
      item.setAttribute("aria-pressed", String(item === button));
    }
    showTask(task, project, manifestUrl, entry);
  }

  if (taskButtons.length) selectTask(project.tasks[0], taskButtons[0]);
  description.textContent = project.description ?? "";
  workspace.hidden = false;
  loadStatus.hidden = true;
}

async function loadProject(entry, signal) {
  workspace.hidden = true;
  description.textContent = "";
  loadStatus.hidden = false;
  loadStatus.textContent = "Loading project…";
  try {
    const manifestUrl = webUrl(entry.manifest, registryUrl);
    const project = await readJson(manifestUrl, signal);
    if (!signal.aborted) showProject(project, manifestUrl, entry);
  } catch {
    if (!signal.aborted) {
      loadStatus.textContent = "This project could not load. Reload to check whether your session expired.";
    }
  }
}

async function changeSession(data, button) {
  sessionStatus.textContent = "";
  button.disabled = true;
  try {
    const response = await fetch(sessionApi, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!response.ok) throw new Error("Session update failed");
    location.reload();
  } catch {
    sessionStatus.textContent = "Could not complete that request. Check your credentials or invite link and try again.";
    button.disabled = false;
  }
}

async function privateProjects() {
  const token = new URLSearchParams(location.hash.slice(1)).get("invite_token");
  if (token) {
    history.replaceState(null, "", location.pathname + location.search);
    collaboratorAccess.open = true;
    document.querySelector("#sign-in-title").textContent = "Accept invite";
    document.querySelector("#email-label").hidden = true;
    signIn.elements.email.required = false;
    signIn.elements.password.autocomplete = "new-password";
    signIn.querySelector("button").textContent = "Set password";
  }

  const session = await readJson(projectsApi).catch(() => null);
  if (!session && !token) return [];
  collaboratorAccess.hidden = Boolean(session?.signedIn && !token);
  signOut.hidden = !session?.signedIn;
  signIn.addEventListener("submit", event => {
    event.preventDefault();
    const { email, password } = Object.fromEntries(new FormData(signIn));
    const data = token ? { action: "invite", token, password } : { action: "login", email, password };
    changeSession(data, signIn.querySelector("button"));
  });
  signOut.addEventListener("click", () => changeSession({ action: "logout" }, signOut));
  return session?.projects ?? [];
}

async function start() {
  try {
    const [registry, restricted] = await Promise.all([readJson(registryUrl), privateProjects()]);
    const entries = [...registry.projects, ...restricted];
    if (!entries.length) {
      loadStatus.textContent = "No projects have been registered yet.";
      return;
    }

    for (const [index, entry] of entries.entries()) {
      const option = element("option", entry.name);
      option.value = index;
      projects.append(option);
    }

    let request;
    function onProjectChange() {
      request?.abort();
      request = new AbortController();
      return loadProject(entries[projects.value], request.signal);
    }

    document.querySelector("#project-choice").hidden = false;
    projects.addEventListener("change", onProjectChange);
    await onProjectChange();
  } catch {
    loadStatus.textContent = "The project registry could not load.";
  }
}

start();
