import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { serveProjects } from "../netlify/lib/private-projects.mjs";
import { issueToken, readAgentToken, serveSubmissions } from "../netlify/lib/submissions.mjs";

const project = { id: "pilot", name: "Pilot", role: "contributor", repository: "owner/pilot",
  commit: "a".repeat(40), artifacts: ["bundle.zip"] };
const env = {
  WORKBENCH_PRIVATE_PROJECTS: JSON.stringify([
    project,
    { ...project, id: "other", role: "other" },
    { ...project, id: "demo", public: true },
  ]),
  WORKBENCH_ANONYMOUS_PROJECTS: "demo,pilot",
  WORKBENCH_GITHUB_TOKEN: "test-token",
};
const task = { id: "check", revision: 1, status: "Ready", links: [{ label: "Bundle", href: "bundle.zip" }] };
const submission = {
  project: "pilot", task: "check", revision: 1, sourceCommit: project.commit,
  summary: "Local verifier passed", files: [{ name: "report.txt", content: "Result" }],
};
const origin = "https://workbench.example";

function harness() {
  const entries = new Map();
  const store = {
    get: async key => entries.get(key) ?? null,
    setJSON: async (key, value, options) => {
      if (options?.onlyIfNew && entries.has(key)) return { modified: false };
      entries.set(key, value);
      return { modified: true };
    },
    list: async ({ prefix }) => ({
      blobs: [...entries.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })),
    }),
  };
  const getUser = async () => ({ id: "test-user", roles: ["contributor"] });
  const verifyOrigin = request => assert.equal(request.headers.get("Origin"), origin);
  const requestFile = async url => {
    assert.equal(url.searchParams.get("ref"), project.commit);
    return Response.json({ tasks: [task, { ...task, id: "follow-up", status: "Planned" }] });
  };
  const issue = async (session = getUser, requestOrigin = origin, params = "") => issueToken(
    new Request(origin + "/api/agent-token?project=pilot" + params, {
      method: "POST", headers: { Origin: requestOrigin },
    }),
    { store, env, getUser: session, verifyOrigin },
  );
  const call = (path, options, session = async () => null) => serveSubmissions(
    new Request(origin + path, options), { store, env, getUser: session, requestFile },
  );
  const fetchProject = (path, options) => serveProjects(new Request(origin + path, options), {
    env, getUser: async () => null, getAgent: auth => readAgentToken(auth, store), requestFile,
  });
  const poll = token => issueToken(new Request(origin + "/api/agent-token?project=pilot", {
    headers: { Authorization: "Bearer " + token },
  }), { store, env });
  return { entries, issue, call, fetchProject, poll };
}

function upload(token, payload = submission) {
  return {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
}

test("only a signed-in collaborator can mint a token from the same origin", async () => {
  const { issue, entries } = harness();
  assert.equal((await issue(async () => null)).status, 401);
  assert.equal((await issue(async () => ({ roles: ["other"] }))).status, 403);
  assert.equal((await issue(undefined, "https://elsewhere.example")).status, 403);
  const { token } = await (await issue()).json();
  assert.ok(token.startsWith("wb_"));
  assert.equal(JSON.stringify([...entries]).includes(token), false);
});

test("agent reads its own private task and a repeated upload returns one receipt", async () => {
  const { issue, call, fetchProject } = harness();
  const { token } = await (await issue()).json();
  const headers = { Authorization: "Bearer " + token };
  const manifest = await fetchProject("/api/projects?project=pilot", { headers });
  assert.equal(manifest.status, 200);
  assert.equal((await manifest.json()).sourceCommit, project.commit);
  assert.equal((await fetchProject("/api/projects?project=other", { headers })).status, 404);

  assert.equal((await call("/api/submissions?project=other", upload(token))).status, 403);
  assert.equal((await call("/api/submissions", upload(token, { ...submission, task: "follow-up" }))).status, 409);
  assert.equal((await call("/api/submissions", upload(token, { ...submission, revision: 2 }))).status, 409);
  assert.equal((await call("/api/submissions", upload(token, { ...submission, sourceCommit: "b".repeat(40) }))).status, 409);

  const attempts = await Promise.all([
    call("/api/submissions", upload(token)),
    call("/api/submissions", upload(token)),
  ]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 201]);
  const [first, retry] = await Promise.all(attempts.map(response => response.json()));
  assert.deepEqual(first, retry);
  assert.equal(first.status, "received");

  const receipt = await call("/api/submissions?id=" + first.id, { headers });
  assert.deepEqual(await receipt.json(), first);
  const review = "/api/submissions?project=pilot&id=" + first.id;
  assert.equal((await call(review, {}, async () => ({ roles: ["contributor"] }))).status, 401);
  const reviewer = async () => ({ roles: ["contributor-reviewer"] });
  const evidence = await (await call(review, {}, reviewer)).json();
  assert.deepEqual(evidence.files, submission.files);
});

test("expired tokens and oversized submissions are rejected", async () => {
  const { issue, call, entries } = harness();
  const { token } = await (await issue()).json();
  const large = { ...submission, files: [{ name: "file.txt", content: "x".repeat(256 * 1024) }] };
  assert.equal((await call("/api/submissions", upload(token, large))).status, 413);
  for (const entry of entries.values()) entry.expiresAt = 0;
  assert.equal((await call("/api/submissions", upload(token))).status, 401);
});

test("browser approval grants only the matching CLI credential and cannot be reused", async () => {
  const { issue, poll, call, entries } = harness();
  const token = "wb_" + "A".repeat(43);
  const digest = createHash("sha256").update(token).digest("hex");
  const request = "&request=" + digest + "&created=";

  assert.equal((await poll(token)).status, 202);
  assert.equal((await issue(undefined, origin, request + (Date.now() - 700_000))).status, 400);
  assert.equal((await issue(async () => null, origin, request + Date.now())).status, 401);
  assert.equal((await issue(undefined, origin, request + Date.now())).status, 201);
  assert.equal((await issue(undefined, origin, request + Date.now())).status, 409);
  assert.equal((await poll(token)).status, 200);
  assert.equal((await poll("wb_" + "B".repeat(43))).status, 202);
  assert.equal((await call("/api/submissions", upload(token))).status, 201);
  assert.equal(JSON.stringify([...entries]).includes(token), false);
});

test("anonymous demo uploads return only a receipt and leave other projects protected", async () => {
  const { call, fetchProject } = harness();
  const manifest = await fetchProject("/api/projects?project=demo");
  assert.equal((await manifest.json()).anonymousSubmissions, true);
  const endpoint = "/api/submissions?project=demo";
  const evidence = { ...submission, project: "demo" };
  const upload = {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "test-".repeat(8) },
    body: JSON.stringify(evidence),
  };

  assert.equal((await call("/api/submissions?project=pilot", upload)).status, 401);
  assert.equal((await call(endpoint, { ...upload, headers: { "Content-Type": "application/json" } })).status, 400);
  const first = await call(endpoint, upload);
  const receipt = await first.json();
  assert.equal(first.status, 201);
  assert.deepEqual(await (await call(endpoint, upload)).json(), receipt);
  assert.deepEqual(await (await call(endpoint + "&id=" + receipt.id)).json(), receipt);
  assert.equal((await call(endpoint)).status, 401);
  const reviewer = async () => ({ roles: ["contributor-reviewer"] });
  const record = await (await call(endpoint + "&id=" + receipt.id, {}, reviewer)).json();
  assert.deepEqual(record.files, evidence.files);
  assert.equal(record.userId, null);
});
