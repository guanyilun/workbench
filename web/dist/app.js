const registryUrl = new URL("./projects.json", location.href);
const projects = document.querySelector("#projects");
const description = document.querySelector("#project-description");
const tasks = document.querySelector("#tasks");
const detail = document.querySelector("#detail");
const workspace = document.querySelector(".workspace");
const loadStatus = document.querySelector(".load-status");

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

async function readJson(url) {
  const response = await fetch(url);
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
    const project = await readJson(manifestUrl);
    if (!signal.aborted) showProject(project, manifestUrl);
  } catch {
    if (!signal.aborted) loadStatus.textContent = "This project could not load.";
  }
}

async function start() {
  try {
    const registry = await readJson(registryUrl);
    if (!registry.projects.length) {
      loadStatus.textContent = "No projects have been registered yet.";
      return;
    }

    for (const [index, entry] of registry.projects.entries()) {
      const option = element("option", entry.name);
      option.value = index;
      projects.append(option);
    }

    let request;
    function onProjectChange() {
      request?.abort();
      request = new AbortController();
      return loadProject(registry.projects[projects.value], request.signal);
    }

    document.querySelector("#project-choice").hidden = false;
    projects.addEventListener("change", onProjectChange);
    await onProjectChange();
  } catch {
    loadStatus.textContent = "The project registry could not load.";
  }
}

start();
