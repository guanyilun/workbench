import test from "node:test";
import assert from "node:assert/strict";
import { serveRooms, sweepRooms } from "../netlify/lib/rooms.mjs";
import { sha256 } from "../netlify/lib/workflow-state.mjs";

function fixture() {
  const data = new Map();
  let sequence = 0;
  let now = Date.parse("2026-12-10T12:00:00Z");
  const store = {
    async get(key) { return structuredClone(data.get(key)?.data ?? null); },
    async getWithMetadata(key) { return structuredClone(data.get(key) ?? null); },
    async setJSON(key, value, { onlyIfNew, onlyIfMatch } = {}) {
      if ((onlyIfNew && data.has(key)) || (onlyIfMatch && data.get(key)?.etag !== onlyIfMatch)) {
        return { modified: false };
      }
      data.set(key, { data: structuredClone(value), etag: String(++sequence) });
      return { modified: true };
    },
    async *list() { yield { blobs: [...data.keys()].map(key => ({ key })) }; },
    async delete(key) { data.delete(key); },
  };
  const call = async (query = {}, body, token, key) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const headers = raw ? { "Content-Type": "application/json", "Idempotency-Key": key ?? sha256(raw) } : {};
    if (token) headers.Authorization = "Bearer " + token;
    const request = new Request("https://workbench.example/api/rooms?" + new URLSearchParams(query), {
      method: raw ? "POST" : "GET", headers, body: raw,
    });
    const response = await serveRooms(request, store, () => now);
    return { status: response.status, body: await response.json() };
  };
  return { store, call, advance(days) { now += days * 86_400_000; }, sweep: () => sweepRooms(store, now) };
}

test("offline room handoff uses one message flow and keeps only selected evidence", async () => {
  const { call, store } = fixture();
  const { body: { room, token } } = await call({}, {});
  const blueprint = { type: "blueprint", text: "Compute the synthetic sum.", files: [
    { name: "input.txt", content: "2 + 2" },
  ] };
  assert.equal((await call({ room }, blueprint)).status, 401);
  const first = await call({ room }, blueprint, token);
  assert.equal(first.status, 201);
  const input = (await call({ room, message: first.body.id })).body;
  assert.equal(input.files[0].content, "2 + 2");

  const before = (await call({ room })).body;
  const result = { type: "submission", blueprint: before.blueprint, problem: "sum", text: "Computed sum.", files: [
    { name: "answer.txt", content: "4" }, { name: "scratch.txt", content: "Temporary" },
  ] };
  await Promise.all(Array.from({ length: 3 }, () => call({ room }, result)));
  const anonymous = (await call({ room, after: before.cursor })).body;
  assert.deepEqual(anonymous.messages, []);
  assert.equal(anonymous.cursor, before.cursor + 1);
  const organizer = (await call({ room, after: before.cursor }, undefined, token)).body;
  assert.equal(organizer.messages.length, 1);
  const receipt = organizer.messages[0].id;
  assert.deepEqual((await call({ room, message: receipt })).body.files.map(file => file.content), ["4", "Temporary"]);
  const decision = { type: "decision", submission: receipt, outcome: "accepted", text: "Verified sum.", keep: ["answer.txt"] };
  assert.equal((await call({ room }, decision)).status, 401);
  const accepted = await call({ room }, decision, token);
  assert.equal(accepted.status, 201);
  assert.equal((await call({ room }, decision, token)).body.id, accepted.body.id);
  assert.equal((await call({ room }, { ...decision, outcome: "rejected", keep: [] }, token)).status, 409);
  assert.equal((await call({ room, message: receipt })).body.status, "accepted");
  assert.deepEqual((await call({ room, message: receipt })).body.files, []);
  const feed = (await call({ room, after: anonymous.cursor })).body;
  assert.deepEqual(feed.messages.map(item => item.id), [accepted.body.id]);
  assert.deepEqual((await call({ room, message: accepted.body.id })).body.files.map(file => file.content), ["4"]);
  const discussion = { type: "reply", text: "Thanks for reviewing.", replyTo: accepted.body.id };
  assert.equal((await call({ room }, discussion)).body.replyTo, accepted.body.id);
  assert.equal((await call({ room }, { ...discussion, replyTo: receipt })).status, 400);
  const stored = JSON.stringify(await store.get(room));
  assert.ok(!stored.includes("Temporary") && !stored.includes(token));

  const second = (await call({ room }, { ...blueprint, text: "New problem." }, token)).body;
  assert.equal((await call({ room })).body.blueprint, second.id);
  assert.equal((await call({ room, message: receipt })).body.blueprint, first.body.id);
});

test("rooms enforce access scope, exact retry keys and scheduled expiration", async () => {
  const { call, store, advance, sweep } = fixture();
  const { body: { room, token } } = await call({}, {});
  const { body: other } = await call({}, {});
  assert.equal((await call({ room: other.room }, { type: "blueprint", text: "Test" }, token)).status, 401);
  const blueprint = (await call({ room }, { type: "blueprint", text: "Test" }, token)).body.id;
  assert.equal((await call({ room }, { type: "submission", blueprint: "missing", problem: "test", text: "Result" })).status, 400);
  const key = "x".repeat(32);
  const result = { type: "submission", blueprint, problem: "test", text: "Result", files: [
    { name: "draft.txt", content: "Expired content" },
  ] };
  const { body: message } = await call({ room }, result, undefined, key);
  assert.equal((await call({ room }, { ...result, text: "New result" }, undefined, key)).status, 409);
  advance(2);
  assert.equal((await call({ room, message: message.id })).body.status, "expired");
  await sweep();
  assert.ok(!JSON.stringify(await store.get(room)).includes("Expired content"));
  assert.equal((await call({ room }, { type: "decision", submission: message.id, text: "Late", outcome: "accepted" }, token)).status, 409);
  advance(5);
  await sweep();
  assert.equal(await store.get(room), null);
  assert.equal((await call({ room })).status, 404);
});
