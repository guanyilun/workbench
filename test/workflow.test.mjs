import test from "node:test";
import assert from "node:assert/strict";
import { serveProjects } from "../netlify/lib/private-projects.mjs";
import { readAgentToken, serveSubmissions } from "../netlify/lib/submissions.mjs";
import { serveWorkflow } from "../netlify/lib/workflow.mjs";
import { serveWorkflowSync } from "../netlify/lib/workflow-sync.mjs";
import { sha256 } from "../netlify/lib/workflow-state.mjs";

const origin = "https://workbench.example";
const initial = "a".repeat(40);
const next = "b".repeat(40);
const bad = "c".repeat(40);
const third = "d".repeat(40);
const cycle = "e".repeat(40);
const basic = { id: "stripe", revision: 1, title: "Recover stripe", question: "Can it recover amplitude?", status: "Ready",
  links: [{ label: "Bundle", href: "bundle.zip" }] };
const followup = { id: "noise", revision: 1, title: "Correlated noise", question: "How does noise change recovery?",
  status: "Ready", requires: [{ task: "stripe", revision: 1 }] };
const project = { id: "pilot", name: "Pilot", role: "pilot", repository: "owner/pilot", public: true,
  anonymousSubmissions: true, commit: initial, artifacts: ["bundle.zip"] };

function fixture() {
  const records = new Map();
  let revision = 0;
  const store = {
    async get(key) { return structuredClone(records.get(key)?.data ?? null); },
    async getWithMetadata(key) { return structuredClone(records.get(key) ?? null); },
    async list({ prefix }) {
      return { blobs: [...records.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })) };
    },
    async setJSON(key, data, conditions = {}) {
      const current = records.get(key);
      if (conditions.onlyIfNew && current) return { modified: false };
      if (conditions.onlyIfMatch && conditions.onlyIfMatch !== current?.etag) return { modified: false };
      records.set(key, { data: structuredClone(data), etag: String(++revision) });
      return { modified: true };
    },
  };
  const manifests = new Map([
    [initial, { tasks: [basic] }],
    [next, { tasks: [basic, followup] }],
    [bad, { tasks: [{ ...basic, question: "Unversioned change" }, followup] }],
    [third, { tasks: [basic, { ...followup, question: "Changed protocol", revision: 2 }] }],
    [cycle, { tasks: [{ ...basic, revision: 2, requires: [{ task: "noise", revision: 2 }] },
      { ...followup, revision: 2, requires: [{ task: "stripe", revision: 2 }] }] }],
  ]);
  const env = { WORKBENCH_PRIVATE_PROJECTS: JSON.stringify([project]), WORKBENCH_GITHUB_TOKEN: "mock" };
  let main = next;
  const releases = new Map();
  const reviewerPolicies = new Map();
  const requestFile = async url => {
    if (url.pathname.endsWith("/git/ref/heads/main")) {
      return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: main } });
    }
    if (url.pathname.endsWith("/workbench-release.json")) {
      const release = releases.get(url.searchParams.get("ref"));
      return release ? Response.json(release) : new Response(null, { status: 404 });
    }
    if (url.pathname.endsWith("/workbench-review-keys.json")) {
      const policy = reviewerPolicies.get(url.searchParams.get("ref"));
      return policy ? Response.json(policy) : new Response(null, { status: 404 });
    }
    if (url.pathname.endsWith("bundle.zip")) return new Response(url.searchParams.get("ref"));
    return Response.json(manifests.get(url.searchParams.get("ref")));
  };
  const maintainer = { id: "maintainer-id", roles: ["pilot-maintainer"] };
  const request = (path, options) => new Request(origin + path, options);
  const deps = (user = null) => ({
    store, workflowStore: store, requestFile, env, getUser: async () => user,
    getAgent: authorization => readAgentToken(authorization, store),
    verifyOrigin: req => assert.equal(req.headers.get("origin"), origin),
  });
  const workflow = (action, user = maintainer, query = "", requestOrigin = origin) => serveWorkflow(
    request("/api/workflow?project=pilot" + query, action ? {
      method: "POST", headers: { Origin: requestOrigin, "Content-Type": "application/json" },
      body: JSON.stringify(action),
    } : {}), deps(user),
  );
  const board = (query = "") => serveProjects(request("/api/projects?project=pilot" + query), deps());
  const submission = (task = basic, commit = initial, inputs = []) => serveSubmissions(
    request("/api/submissions?project=pilot", {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "stable".repeat(10) },
      body: JSON.stringify({
        project: "pilot", task: task.id, revision: task.revision, sourceCommit: commit, inputs,
        summary: "Independent verification completed",
        files: [{ name: "result.py", content: "evidence" }, { name: "notes.txt", content: "private notes" }],
      }),
    }), deps(),
  );
  const sync = () => serveWorkflowSync(request("/api/workflow-sync?project=pilot", {
    method: "POST", body: JSON.stringify({ commit: bad }),
  }), deps());
  const review = (query = "", token, method = "GET") => serveSubmissions(
    request("/api/submissions?project=pilot" + query, {
      method, headers: token ? { Authorization: "Bearer " + token } : {},
    }), deps(),
  );
  const reviewFeed = token => serveWorkflow(request("/api/workflow?project=pilot", {
    headers: { Authorization: "Bearer " + token },
  }), deps());
  return { workflow, board, submission, records, sync, releases, review, reviewFeed, reviewerPolicies,
    setMain: value => { main = value; } };
}

test("publication and acceptance allow an offline agent to retrieve the exact prerequisite", async () => {
  const { workflow, board, submission } = fixture();
  const registered = await (await workflow(null, null)).json();
  assert.equal(registered.blueprint, null);
  assert.deepEqual(registered.ready, [{ task: "stripe", revision: 1, sourceCommit: initial, inputs: [] }]);
  const uploaded = await submission();
  assert.equal(uploaded.status, 201);
  const receipt = await uploaded.json();

  const publication = { type: "publish", commit: next, baseCommit: initial };
  assert.equal((await workflow(publication, null)).status, 401);
  assert.equal((await workflow(publication, { id: "reviewer", roles: ["pilot-reviewer"] })).status, 403);
  assert.equal((await workflow(publication, undefined, "", "https://elsewhere.example")).status, 403);
  assert.equal((await workflow(publication)).status, 200);
  const published = await (await board()).json();
  assert.equal(published.tasks[0].sourceCommit, initial);
  assert.equal(published.tasks[1].status, "Blocked");
  assert.equal(await (await board("&artifact=bundle.zip&commit=" + initial)).text(), initial);
  assert.equal((await board("&artifact=bundle.zip&commit=" + bad)).status, 404);
  assert.equal((await submission(followup, next)).status, 409);

  const before = await (await workflow(null, null)).json();
  assert.equal(before.events.some(event => event.type === "submission_received"), false);
  assert.equal((await (await workflow(null)).json()).events.filter(event => event.type === "submission_received").length, 1);
  const decision = { type: "accept", submission: receipt.id, artifact: "result.py", conclusion: "Verified on the pinned fixtures." };
  const approvals = await Promise.all([workflow(decision), workflow(decision)]);
  assert.deepEqual(approvals.map(item => item.status), [200, 200]);
  const [accepted, repeated] = await Promise.all(approvals.map(item => item.json()));
  assert.deepEqual(accepted, repeated);
  assert.equal(accepted.sha256, sha256("evidence"));

  const activity = await (await workflow(null, null, "&after=" + before.cursor)).json();
  assert.deepEqual(activity.events.map(item => item.type), ["submission_accepted", "task_ready"]);
  assert.equal(activity.ready[0].task, "noise");
  assert.equal(activity.ready[0].inputs[0].decision, accepted.id);
  assert.equal(activity.ready[0].inputs[0].sha256, accepted.sha256);
  const artifact = await workflow(null, null, "&result=" + accepted.id);
  assert.equal(await artifact.text(), "evidence");
  assert.match(artifact.headers.get("Content-Disposition"), /result\.py/);
  const current = await (await board()).json();
  assert.equal(current.tasks[1].inputs[0].result, accepted.id);
  assert.equal(current.tasks[1].status, "Ready");
  assert.equal((await submission(followup, next)).status, 409);
  assert.equal((await submission(followup, next, [accepted.id])).status, 201);
});

test("rejects cycles, stale publication, and changes to an existing task revision", async () => {
  const { workflow } = fixture();
  assert.equal((await workflow({ type: "publish", commit: cycle, baseCommit: initial })).status, 400);
  assert.equal((await workflow({ type: "publish", commit: next, baseCommit: initial })).status, 200);
  assert.equal((await workflow({ type: "publish", commit: bad, baseCommit: next })).status, 409);
  assert.equal((await workflow({ type: "publish", commit: third, baseCommit: initial })).status, 409);
  assert.equal((await workflow({ type: "publish", commit: third, baseCommit: next })).status, 200);
});

test("a Git-authorized release publishes and accepts atomically without a Workbench user", async () => {
  const { workflow, submission, sync, releases, setMain } = fixture();
  const receipt = await (await submission()).json();
  const decision = { submission: receipt.id, artifact: "result.py", sha256: "0".repeat(64),
    conclusion: "Verified on the pinned fixtures." };
  const release = { version: 1, previousRelease: null, publish: { baseCommit: initial }, accept: [decision] };
  releases.set(next, release);
  assert.equal((await sync()).status, 409);
  assert.equal((await (await workflow(null, null)).json()).blueprint, null);

  decision.sha256 = sha256("evidence");
  const imported = await (await sync()).json();
  assert.equal(imported.commit, next);
  assert.equal(imported.changed, true);
  assert.equal((await (await sync()).json()).changed, false);
  const feed = await (await workflow(null, null)).json();
  assert.equal(feed.ready[0].task, "noise");
  assert.equal(feed.ready[0].inputs[0].sha256, decision.sha256);

  setMain(third);
  releases.set(third, { ...release, publish: { baseCommit: next } });
  assert.equal((await sync()).status, 409);
  assert.equal((await (await workflow(null, null)).json()).gitRelease, next);
});

test("a Git reviewer can retrieve private evidence and loses access when the grant expires or disappears", async () => {
  const { submission, review, reviewFeed, reviewerPolicies, setMain } = fixture();
  const { id } = await (await submission()).json();
  const token = "wr_" + "Y".repeat(43);
  const key = { sha256: sha256(token), expiresAt: new Date(Date.now() + 60_000).toISOString() };
  reviewerPolicies.set(next, { version: 1, project: "different-project", keys: [key] });
  assert.equal((await review("&id=" + id, token)).status, 401);
  reviewerPolicies.set(next, { version: 1, project: "pilot", keys: [key] });

  const anonymous = await (await review("&id=" + id)).json();
  assert.equal(anonymous.files, undefined);
  assert.equal((await review("&details=1")).status, 401);
  const list = await (await review("&details=1", token)).json();
  assert.equal(list.submissions[0].id, id);
  assert.ok(list.submissions[0].submittedAt);
  const record = await (await review("&id=" + id, token)).json();
  assert.equal(record.files.find(file => file.name === "notes.txt").content, "private notes");
  assert.equal((await (await reviewFeed(token)).json()).events[0].submission, id);
  assert.equal((await review("", token, "POST")).status, 401);
  assert.equal((await review("&id=" + id, "wr_" + "Z".repeat(43))).status, 401);

  key.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await review("&id=" + id, token)).status, 401);
  key.expiresAt = new Date(Date.now() + 60_000).toISOString();
  setMain(third);
  assert.equal((await reviewFeed(token)).status, 401);
});
