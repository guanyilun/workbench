const project = new URLSearchParams(location.search).get("project");
const query = new URLSearchParams({ project });
const workflow = "/api/workflow?" + query;
const submissions = "/api/submissions?" + query;
const status = document.querySelector("#review-status");
const publish = document.querySelector("#publish");
const accept = document.querySelector("#accept");
const select = document.querySelector("#submission-select");
const files = document.querySelector("#submission-files");
const summary = document.querySelector("#submission-summary");
let blueprint;
let entry;
let selected;

async function api(url, body) {
  const response = await fetch(url, body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "The request could not be completed.");
  return data;
}

function node(tag, content) {
  const element = document.createElement(tag);
  element.textContent = content;
  return element;
}

async function showSubmission() {
  const id = select.value;
  selected = null;
  accept.hidden = true;
  files.replaceChildren();
  summary.textContent = "";
  if (!id) return;

  const record = await api(submissions + "&id=" + encodeURIComponent(id));
  if (select.value !== id) return;
  selected = record;
  summary.textContent = `${record.receipt.task} · revision ${record.receipt.revision} · ${record.receipt.status}. ${record.summary}`;
  const options = [];
  for (const file of record.files) {
    const evidence = node("details", "");
    evidence.append(node("summary", file.name), node("pre", file.content));
    files.append(evidence);
    options.push(new Option(file.name, file.name));
  }
  accept.elements.artifact.replaceChildren(...options);
  accept.hidden = !entry.canMaintain || !blueprint.blueprint || record.receipt.status === "accepted";
}

async function refresh() {
  const [current, report] = await Promise.all([api(workflow), api(submissions)]);
  blueprint = current;
  const pin = current.blueprint?.sourceCommit ?? current.registeredCommit;
  document.querySelector("#blueprint-current").textContent = current.blueprint
    ? `Published blueprint ${current.blueprint.version} · ${pin.slice(0, 12)}`
    : "Publish a blueprint to start recording task decisions.";
  publish.elements.commit.value = pin;
  publish.hidden = !entry.canMaintain;
  const prior = select.value;
  select.replaceChildren(new Option("Select a submission", ""), ...report.submissions.map(id => new Option(id, id)));
  if (report.submissions.includes(prior)) select.value = prior;
  await showSubmission();
}

function onSubmit(form, body, message) {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      const result = await api(workflow, body());
      status.textContent = message(result);
      if (form === accept) form.elements.conclusion.value = "";
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

onSubmit(publish, () => ({
  type: "publish",
  commit: publish.elements.commit.value.trim(),
  baseCommit: blueprint.blueprint?.sourceCommit ?? blueprint.registeredCommit,
}), result => `Published blueprint ${result.version}.`);

onSubmit(accept, () => ({
  type: "accept",
  submission: selected.receipt.id,
  artifact: accept.elements.artifact.value,
  conclusion: accept.elements.conclusion.value,
}), result => `Accepted ${result.task} revision ${result.revision}. Its artifact is available to project readers.`);

select.addEventListener("change", () => {
  status.textContent = "";
  showSubmission().catch(error => { status.textContent = error.message; });
});

try {
  const session = await api("/api/projects");
  entry = session.projects.find(item => item.canReview &&
    new URL(item.manifest, location.origin).searchParams.get("project") === project);
  if (!entry) throw new Error("Open the task board and sign in with a project reviewer or maintainer account.");
  document.querySelector("#project-title").textContent = "Review " + entry.name;
  await refresh();
  document.querySelector("#project-review").hidden = false;
  status.textContent = "";
} catch (error) {
  status.textContent = error.message;
}
