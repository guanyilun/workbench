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

function agentInstructions(project, task, manifestUrl) {
  const instructions = element("details", undefined, "agent-instructions");
  instructions.append(element("summary", "Work on this task with an agent"));
  const prompt = element("textarea");
  prompt.readOnly = true;
  prompt.rows = 10;
  prompt.setAttribute("aria-label", "Agent prompt");
  const cliUrl = new URL("/workbench.py", location.origin);
  const commit = task.sourceCommit ?? project.sourceCommit;
  prompt.value = [
    "Work on a Scientific Workbench research task.",
    `Download the Workbench CLI from ${cliUrl} and run python3 workbench.py prepare ${project.projectId} ${task.id} --directory workbench-task. If it prints an approval link, show me the link and wait for approval.`,
    `Open task.json in that directory. Confirm task "${task.id}" revision ${task.revision} and sourceCommit ${commit}. The project manifest is at ${manifestUrl}.`,
    "Read the question, inputs, submission format, and acceptance criterion. Then work and run the bundle's checks locally.",
    "Prepare a short report with the commands you ran, measured results, and any failures. Include the proposed solution and evidence as text files.",
    'Write submission.json with project, task, revision, sourceCommit, summary, and files. Each file is an object with name and content strings. Keep the request under 256 KiB.',
    `Set project to "${project.projectId}", task to "${task.id}", revision to ${task.revision}, and sourceCommit to "${commit}".`,
    ...(task.inputs?.length ? [
      "Read the accepted artifacts in the inputs directory. In submission.json, include an inputs array containing the result IDs from task.json in the same order.",
    ] : []),
    project.anonymousSubmissions
      ? "Run python3 workbench.py submit submission.json. This test accepts submissions without signing in."
      : "Run python3 workbench.py submit submission.json. If it prints an approval link, tell me to open it. The CLI uploads automatically after approval.",
    `Report the returned ID. Check the receipt with python3 workbench.py status ${project.projectId} <id>. A received submission is awaiting review.`,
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

  const download = element("a", "Download Workbench CLI");
  download.href = cliUrl;
  download.download = "workbench.py";
  instructions.append(download);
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
  if (task.accepted) {
    const accepted = element("a", "Download accepted artifact");
    accepted.href = webUrl(task.accepted.href, manifestUrl);
    detail.append(element("p", task.accepted.conclusion), accepted);
  }
  for (const input of task.inputs ?? []) {
    const accepted = element("a", "Download prerequisite · " + input.name);
    accepted.href = webUrl(input.href, manifestUrl);
    const line = element("p");
    line.append(accepted);
    detail.append(line);
  }
  if (project.projectId && project.sourceCommit && task.status.toLowerCase() === "ready") {
    detail.append(agentInstructions(project, task, manifestUrl));
    if (project.anonymousSubmissions) {
      const pairing = element("a", "Start live pairing");
      pairing.href = "/rtc.html?" + new URLSearchParams({ project: project.projectId, task: task.id });
      pairing.className = "task-link";
      detail.append(pairing);
    }
  }
  if (entry.canReview) {
    const review = element("a", "Review project submissions");
    review.href = "/manage.html?" + new URLSearchParams({ project: project.projectId });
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

function showAgentApproval(session) {
  const prefix = "#authorize-agent?";
  if (!location.hash.startsWith(prefix)) return;

  const query = new URLSearchParams(location.hash.slice(prefix.length));
  const projectId = query.get("project");
  const request = query.get("request");
  const created = query.get("created");
  const panel = document.querySelector("#agent-approval");
  panel.hidden = false;
  panel.replaceChildren(element("h2", "Authorize an agent"));
  if (!/^[a-z0-9-]+$/.test(projectId ?? "") || !/^[a-f0-9]{64}$/.test(request ?? "") ||
      !/^\d{13}$/.test(created ?? "")) {
    panel.append(element("p", "This approval link is invalid. Ask your agent to start sign-in again."));
    return;
  }
  if (!session?.signedIn) {
    collaboratorAccess.open = true;
    panel.append(element("p", "Sign in below with your invited collaborator account to review this request."));
    return;
  }

  const project = session.projects.find(entry =>
    entry.canUpload && new URL(entry.manifest, location.origin).searchParams.get("project") === projectId
  );
  if (!project) {
    panel.append(element("p", "Your account needs collaborator access to this project."));
    return;
  }

  const feedback = element("p", `Approve access to ${project.name} for the agent that showed you this link.`);
  feedback.setAttribute("role", "status");
  const approve = element("button", "Approve agent", "button");
  approve.type = "button";
  approve.addEventListener("click", async () => {
    approve.disabled = true;
    try {
      const response = await fetch("/api/agent-token?" + query, { method: "POST" });
      const result = await response.json();
      if (!response.ok) {
        feedback.textContent = result.error ?? "Could not approve this agent.";
        return;
      }
      history.replaceState(null, "", location.pathname + location.search);
      approve.remove();
      feedback.textContent = "Agent approved. You can return to your agent.";
    } catch {
      approve.disabled = false;
      feedback.textContent = "Could not approve this agent. Try again.";
    }
  });
  panel.append(feedback, approve);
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
  showAgentApproval(session);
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
