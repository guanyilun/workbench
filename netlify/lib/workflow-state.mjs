import { createHash } from "node:crypto";

export const strongJSON = { type: "json", consistency: "strong" };
export const submissionKey = (project, id) => `submissions/${project}/${id}`;
export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const currentBlueprint = state => state?.blueprints.at(-1) ?? null;
export const acceptedArtifactUrl = (project, result) => "/api/workflow?" + new URLSearchParams({ project, result });
const keyFor = project => "workflow/" + project;
const emptyState = () => ({ blueprints: [], decisions: [], events: [] });

export class WorkflowError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

export async function readWorkflow(store, project) {
  return store ? (await store.get(keyFor(project), strongJSON)) : null;
}

function event(state, type, fields) {
  state.events.push({ cursor: state.events.length + 1, type, at: new Date().toISOString(), ...fields });
}

async function update(store, project, mutate) {
  const key = keyFor(project);
  for (let attempt = 0; attempt < 6; attempt++) {
    const entry = await store.getWithMetadata(key, strongJSON);
    const state = entry?.data ?? emptyState();
    const length = state.events.length;
    const result = mutate(state);
    if (length === state.events.length) return result;
    const conditions = entry ? { onlyIfMatch: entry.etag } : { onlyIfNew: true };
    if ((await store.setJSON(key, state, conditions)).modified) return result;
  }
  throw new WorkflowError("Project changed during this operation. Retry.", 503);
}

export function recordSubmission(store, receipt) {
  return update(store, receipt.project, state => {
    if (!state.events.some(item => item.type === "submission_received" && item.submission === receipt.id)) {
      event(state, "submission_received", {
        submission: receipt.id, task: receipt.task, revision: receipt.revision,
        sourceCommit: receipt.sourceCommit,
      });
    }
  });
}

function normalizeBlueprint(manifest, commit) {
  if (!Array.isArray(manifest?.tasks)) throw new WorkflowError("The blueprint must contain a task list", 400);
  const tasks = manifest.tasks.map(task => {
    const requires = task?.requires ?? [];
    if (!task || !/^[a-z0-9-]+$/.test(task.id ?? "") || !Number.isSafeInteger(task.revision) || task.revision < 1 ||
        typeof task.title !== "string" || typeof task.question !== "string" ||
        !["Ready", "Planned"].includes(task.status) || !Array.isArray(requires) ||
        !requires.every(input => input && /^[a-z0-9-]+$/.test(input.task) &&
          Number.isSafeInteger(input.revision) && input.revision > 0)) {
      throw new WorkflowError("The blueprint contains an invalid task or prerequisite", 400);
    }
    const { id, title, revision, status, question, sections = [], links = [] } = task;
    if (!Array.isArray(sections) || sections.some(item =>
      !item || typeof item.title !== "string" || typeof item.text !== "string") ||
      !Array.isArray(links) || links.some(item =>
        !item || typeof item.label !== "string" || typeof item.href !== "string")) {
      throw new WorkflowError("Task sections and links must contain text", 400);
    }
    const spec = {
      id, title, revision, status, question,
      requires: requires.map(({ task, revision }) => ({ task, revision }))
        .sort((left, right) => left.task.localeCompare(right.task)),
      sections: sections.map(({ title, text }) => ({ title, text })),
      links: links.map(({ label, href }) => ({ label, href })),
    };
    return { ...spec, sourceCommit: commit, specDigest: sha256(JSON.stringify(spec)) };
  });
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) {
    throw new WorkflowError("The blueprint must contain unique task IDs", 400);
  }

  const visited = new Set();
  const visiting = new Set();
  const byId = new Map(tasks.map(task => [task.id, task]));
  function check(task) {
    if (visited.has(task.id)) return;
    if (visiting.has(task.id)) throw new WorkflowError("Task prerequisites contain a cycle", 400);
    visiting.add(task.id);
    const unique = new Set();
    for (const input of task.requires) {
      const target = byId.get(input.task);
      if (!target || target.revision !== input.revision || unique.has(input.task)) {
        throw new WorkflowError(`Invalid prerequisite for ${task.id}`, 400);
      }
      unique.add(input.task);
      check(target);
    }
    visiting.delete(task.id);
    visited.add(task.id);
  }
  tasks.forEach(check);
  return { commit, description: typeof manifest.description === "string" ? manifest.description : "", tasks };
}

function applyBlueprint(state, project, initial, proposed, baseCommit, actor) {
  const commit = proposed.commit;
  const active = currentBlueprint(state);
  if (active?.commit === commit) return active;
  if ((active?.commit ?? project.commit) !== baseCommit) {
    throw new WorkflowError("The published blueprint changed. Reload before publishing.");
  }
  if (state.blueprints.some(item => item.commit === commit) || (active && commit === project.commit)) {
    throw new WorkflowError("Publish changes at a new commit.");
  }

  const before = blueprintView(state)?.tasks ?? [];
  const history = state.blueprints.length ? state.blueprints : [initial];
  const blueprint = {
    ...proposed,
    version: (active?.version ?? 0) + 1,
    tasks: proposed.tasks.map(task => {
      const latest = history.flatMap(item => item.tasks).filter(item => item.id === task.id)
        .reduce((highest, item) => !highest || item.revision > highest.revision ? item : highest, null);
      if (!latest || task.revision > latest.revision) return task;
      if (task.revision === latest.revision && task.specDigest === latest.specDigest) return latest;
      throw new WorkflowError(`Increase the revision of changed task ${task.id}.`);
    }),
  };
  if (state.blueprints.length === 0 && initial.commit !== commit) {
    state.blueprints.push({ ...initial, version: 0 });
  }
  state.blueprints.push(blueprint);
  event(state, "blueprint_published", { version: blueprint.version, sourceCommit: commit, actor });
  recordReady(state, before);
  return blueprint;
}

export function publishBlueprint(store, project, baseline, manifest, commit, baseCommit, actor) {
  const initial = normalizeBlueprint(baseline, project.commit);
  const proposed = normalizeBlueprint(manifest, commit);
  return update(store, project.id, state => applyBlueprint(state, project, initial, proposed, baseCommit, actor));
}

export function blueprintView(state) {
  const blueprint = currentBlueprint(state);
  if (!blueprint) return null;
  const accepted = new Map(state.decisions.map(item => [item.task + ":" + item.revision, item]));
  return {
    ...blueprint,
    tasks: blueprint.tasks.map(task => {
      const key = task.id + ":" + task.revision;
      const decision = accepted.get(key);
      const inputs = task.requires.flatMap(({ task, revision }) => accepted.get(task + ":" + revision) ?? []);
      let status = task.status;
      if (decision) status = "Accepted";
      else if (status === "Ready" && inputs.length < task.requires.length) status = "Blocked";
      return { ...task, status, accepted: decision ?? null, inputs };
    }),
  };
}

function recordReady(state, before) {
  const previous = new Set(before.filter(task => task.status === "Ready").map(task => task.id + ":" + task.revision));
  for (const task of blueprintView(state).tasks) {
    if (task.status === "Ready" && !previous.has(task.id + ":" + task.revision)) {
      event(state, "task_ready", { task: task.id, revision: task.revision, sourceCommit: task.sourceCommit });
    }
  }
}

function applyAcceptance(state, record, artifact, conclusion, actor) {
  const receipt = record.receipt;
  const file = record.files.find(item => item.name === artifact);
  if (!file) throw new WorkflowError("The submission does not contain that artifact", 400);
  const artifactDigest = sha256(file.content);
  const before = blueprintView(state)?.tasks;
  const task = before?.find(item => item.id === receipt.task && item.revision === receipt.revision &&
    item.sourceCommit === receipt.sourceCommit);
  if (!task) throw new WorkflowError("Publish a blueprint containing this task revision before accepting.");
  if (task.accepted?.submission === receipt.id && task.accepted.artifact === artifact &&
      task.accepted.conclusion === conclusion) return task.accepted;
  if (task.status !== "Ready") throw new WorkflowError("This task revision is blocked or already accepted.");
  const inputs = task.inputs.map(item => item.id);
  if (JSON.stringify(receipt.inputs ?? []) !== JSON.stringify(inputs)) {
    throw new WorkflowError("This submission used different prerequisite results.");
  }

  const decision = {
    id: sha256(JSON.stringify([receipt.project, receipt.id, artifact, artifactDigest])),
    submission: receipt.id, task: receipt.task, revision: receipt.revision,
    sourceCommit: receipt.sourceCommit, artifact, sha256: artifactDigest, conclusion, actor,
    acceptedAt: new Date().toISOString(),
    inputs,
  };
  state.decisions.push(decision);
  event(state, "submission_accepted", { decision: decision.id, task: task.id, revision: task.revision });
  recordReady(state, before);
  return decision;
}

export function acceptSubmission(store, record, artifact, conclusion, actor) {
  return update(store, record.receipt.project, state => applyAcceptance(state, record, artifact, conclusion, actor));
}

export function importGitRelease(store, project, baseline, manifest, commit, release, records) {
  const digest = sha256(JSON.stringify(release));
  const initial = manifest && normalizeBlueprint(baseline, project.commit);
  const proposed = manifest && normalizeBlueprint(manifest, commit);
  return update(store, project.id, state => {
    if (state.gitRelease?.digest === digest) return { ...state.gitRelease, changed: false };
    if ((state.gitRelease?.commit ?? null) !== release.previousRelease) {
      throw new WorkflowError("The release does not follow the last imported Git release.");
    }
    const actor = "git:" + commit;
    if (proposed) applyBlueprint(state, project, initial, proposed, release.publish.baseCommit, actor);
    for (const [index, decision] of release.accept.entries()) {
      const record = records[index];
      const file = record?.files.find(item => item.name === decision.artifact);
      if (!file || sha256(file.content) !== decision.sha256) {
        throw new WorkflowError("A release artifact is missing or differs from its approved digest.");
      }
      applyAcceptance(state, record, decision.artifact, decision.conclusion, actor);
    }
    state.gitRelease = {
      commit, digest, blueprint: currentBlueprint(state)?.commit ?? null,
    };
    event(state, "git_release_imported", { sourceCommit: commit });
    return { ...state.gitRelease, changed: true };
  });
}
