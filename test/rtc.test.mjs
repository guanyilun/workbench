import assert from "node:assert/strict";
import test from "node:test";
import { serveRTC } from "../netlify/lib/rtc.mjs";

function setup() {
  const records = new Map();
  const store = {
    get: async key => records.get(key) ?? null,
    delete: async key => records.delete(key),
    setJSON: async (key, value, options) => {
      if (options?.onlyIfNew && records.has(key)) return { modified: false };
      records.set(key, value);
      return { modified: true };
    },
  };
  const project = {
    id: "stripe-pilot", name: "Stripe recovery pilot", repository: "example/pilot",
    commit: "a".repeat(40), public: true, artifacts: [],
  };
  const env = {
    WORKBENCH_PRIVATE_PROJECTS: JSON.stringify([project, { ...project, id: "other" }]),
    WORKBENCH_ANONYMOUS_PROJECTS: "stripe-pilot",
    WORKBENCH_GITHUB_TOKEN: "mock",
  };
  let time = Date.now();
  const call = (query, options) => serveRTC(new Request("https://example.test/api/rtc?" + query, options), {
    env,
    store,
    now: () => time,
    requestFile: async () => Response.json({ tasks: [
      { id: "recover", status: "Ready", revision: 1 },
      { id: "followup", status: "Planned", revision: 1 },
    ] }),
  });
  return { call, records, expire: () => { time += 16 * 60 * 1000; } };
}

function send(token, type, suffix = "") {
  return {
    method: "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ type, sdp: "v=0\r\n" + suffix }),
  };
}

test("two scoped peers can exchange one offer and one answer", async () => {
  const { call, records } = setup();
  assert.equal((await call("project=other&task=recover", { method: "POST" })).status, 404);
  assert.equal((await call("project=stripe-pilot&task=followup", { method: "POST" })).status, 404);
  const created = await call("project=stripe-pilot&task=recover", { method: "POST" });
  assert.equal(created.status, 201);
  const { room, hostToken, guestToken } = await created.json();
  assert.ok(!JSON.stringify([...records]).includes(hostToken));
  assert.ok(!JSON.stringify([...records]).includes(guestToken));
  const query = "room=" + room;
  const hostHeaders = { Authorization: "Bearer " + hostToken };
  const guestHeaders = { Authorization: "Bearer " + guestToken };

  assert.equal((await call(query)).status, 401);
  assert.equal((await call(query, { headers: { Authorization: "Bearer " + "a".repeat(43) } })).status, 403);
  assert.equal((await call(query, send(guestToken, "offer"))).status, 400);
  assert.equal((await call(query, send(hostToken, "offer"))).status, 201);
  assert.equal((await call(query, send(hostToken, "offer"))).status, 200);
  assert.equal((await call(query, send(hostToken, "offer", "different"))).status, 409);
  assert.equal((await (await call(query, { headers: guestHeaders })).json()).signal.type, "offer");
  assert.equal((await call(query, send(guestToken, "answer"))).status, 201);
  assert.equal((await (await call(query, { headers: hostHeaders })).json()).signal.type, "answer");
  assert.equal((await call(query, { method: "DELETE", headers: guestHeaders })).status, 403);
  assert.equal((await call(query, { method: "DELETE", headers: hostHeaders })).status, 204);
  assert.equal(records.size, 0);
});

test("expired pairing links stop exposing signaling", async () => {
  const { call, expire } = setup();
  const session = await (await call("project=stripe-pilot&task=recover", { method: "POST" })).json();
  expire();
  const answer = await call("room=" + session.room, { headers: { Authorization: "Bearer " + session.guestToken } });
  assert.equal(answer.status, 404);
});
