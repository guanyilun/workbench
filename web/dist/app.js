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
const projectsApi = "/.netlify/functions/projects";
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

function showTask(task, manifestUrl) {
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
}

function showProject(project, manifestUrl) {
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
    showTask(task, manifestUrl);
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
    if (!signal.aborted) showProject(project, manifestUrl);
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
