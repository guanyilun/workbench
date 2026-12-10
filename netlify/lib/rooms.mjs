import { randomBytes, timingSafeEqual } from "node:crypto";
import { json } from "./private-projects.mjs";
import { sha256, strongJSON, WorkflowError } from "./workflow-state.mjs";

const DAY = 86_400_000;
const ROOM_TTL = 7 * DAY;
const SUBMISSION_TTL = 2 * DAY;
const MAX_BYTES = 128 * 1024;
const MAX_ROOM_BYTES = 1024 * 1024;
const MAX_MESSAGES = 120;
const PAGE_SIZE = 30;
const ID = /^[a-f0-9]{32}$/;
const FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const newId = () => randomBytes(16).toString("hex");
const timestamp = time => new Date(time).toISOString();

async function readMessage(request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new WorkflowError("Use application/json", 415);
  }
  const chunks = [];
  let size = 0;
  if (!request.body) throw new WorkflowError("Provide a room message", 400);
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new WorkflowError("Messages may be up to 128 KiB", 413);
    }
    chunks.push(value);
  }
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    return { body: JSON.parse(text), digest: sha256(text) };
  } catch {
    throw new WorkflowError("Invalid JSON", 400);
  }
}

function organizer(request, room) {
  const match = /^Bearer (wro_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "");
  return Boolean(match && timingSafeEqual(Buffer.from(sha256(match[1]), "hex"),
    Buffer.from(room.organizer, "hex")));
}

function redactExpired(room, now) {
  let changed = false;
  for (const message of room.messages) {
    if (message.type === "submission" && message.status === "received" && message.expiresAt <= now) {
      message.status = "expired";
      delete message.files;
      delete message.text;
      changed = true;
    }
  }
  return changed;
}

function messageView(message, includeFiles = false) {
  const { key, digest, expiresAt, files, ...view } = message;
  if (expiresAt) view.expiresAt = timestamp(expiresAt);
  if (includeFiles) view.files = files ?? [];
  else view.files = (files ?? []).map(({ name, sha256 }) => ({ name, sha256 }));
  return view;
}

function appendMessage(room, body, key, digest, isOrganizer, now) {
  if (!body || !["blueprint", "submission", "decision", "reply"].includes(body.type) ||
      typeof body.text !== "string" || !body.text.trim() || body.text.length > 8000) {
    throw new WorkflowError("Provide a message type and text of up to 8,000 characters", 400);
  }
  if (["blueprint", "decision"].includes(body.type) && !isOrganizer) {
    throw new WorkflowError("Organizer access is required", 401);
  }
  const existing = room.messages.find(message => message.key === key && message.type === body.type);
  if (existing) {
    if (existing.digest !== digest) throw new WorkflowError("This message key was used for different content");
    return { message: existing, created: false };
  }

  const message = { id: newId(), cursor: room.messages.length + 1, type: body.type, at: timestamp(now),
    text: body.text.trim(), key, digest };
  if (body.type === "decision") {
    const submission = room.messages.find(item => item.id === body.submission && item.type === "submission");
    if (!submission || submission.status !== "received") {
      throw new WorkflowError("This submission is unavailable for a decision");
    }
    const keep = body.keep ?? [];
    if (!["accepted", "rejected"].includes(body.outcome) || !Array.isArray(keep) ||
        (body.outcome === "rejected" && keep.length) || new Set(keep).size !== keep.length ||
        keep.some(name => !submission.files.some(file => file.name === name))) {
      throw new WorkflowError("Provide an outcome and select only submitted files to retain on acceptance", 400);
    }
    message.submission = submission.id;
    message.outcome = body.outcome;
    message.files = submission.files.filter(file => keep.includes(file.name));
    submission.status = body.outcome;
    submission.decision = message.id;
    delete submission.files;
    delete submission.text;
  } else {
    const files = body.files ?? [];
    if (!Array.isArray(files) || files.length > 8 || files.some(file =>
      typeof file?.name !== "string" || !FILENAME.test(file.name) || typeof file.content !== "string") ||
      new Set(files.map(file => file.name)).size !== files.length) {
      throw new WorkflowError("Provide up to eight uniquely named text files", 400);
    }
    message.files = files.map(({ name, content }) => ({ name, content, sha256: sha256(content) }));
    if (body.type === "blueprint") room.blueprint = message.id;
    if (body.type === "reply" && body.replyTo !== undefined) {
      if (!room.messages.some(item => item.id === body.replyTo && item.type !== "submission")) {
        throw new WorkflowError("Reply to a public message in this room", 400);
      }
      message.replyTo = body.replyTo;
    }
    if (body.type === "submission") {
      if (!room.messages.some(item => item.type === "blueprint" && item.id === body.blueprint) ||
          typeof body.problem !== "string" || !body.problem.trim() || body.problem.length > 120) {
        throw new WorkflowError("Reference a blueprint message in this room and name the problem", 400);
      }
      message.blueprint = body.blueprint;
      message.problem = body.problem.trim();
      message.status = "received";
      message.expiresAt = Math.min(room.expiresAt, now + SUBMISSION_TTL);
    }
    const reserve = body.type === "submission" ? 2 : 1;
    const pending = room.messages.filter(item => item.status === "received").length;
    if (room.messages.length + pending + reserve > MAX_MESSAGES) {
      throw new WorkflowError("This pilot room is full. Create a new room.", 413);
    }
  }
  room.messages.push(message);
  if (body.type !== "decision" && Buffer.byteLength(JSON.stringify(room)) > MAX_ROOM_BYTES) {
    throw new WorkflowError("This pilot room has reached its storage limit", 413);
  }
  return { message, created: true };
}

export async function serveRooms(request, store, clock = Date.now) {
  try {
    const params = new URL(request.url).searchParams;
    const id = params.get("room");
    if (request.method === "POST" && id === null) {
      await readMessage(request);
      const room = newId();
      const token = "wro_" + randomBytes(32).toString("base64url");
      const expiresAt = clock() + ROOM_TTL;
      const data = { organizer: sha256(token), expiresAt, blueprint: null, messages: [] };
      if (!(await store.setJSON(room, data, { onlyIfNew: true })).modified) {
        throw new WorkflowError("Could not create room. Retry.", 503);
      }
      return json({ room, token, expiresAt: timestamp(expiresAt) }, 201);
    }
    if (!ID.test(id ?? "")) throw new WorkflowError("Provide a valid room ID", 400);
    if (request.method === "GET") {
      const room = await store.get(id, strongJSON);
      const now = clock();
      if (!room || room.expiresAt <= now) throw new WorkflowError("Room not found or expired", 404);
      redactExpired(room, now);
      const isOrganizer = organizer(request, room);
      if (params.has("message")) {
        const message = room.messages.find(item => item.id === params.get("message"));
        if (!message) throw new WorkflowError("Room message not found", 404);
        return json(messageView(message, true));
      }
      const after = Number(params.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0 || after > room.messages.length) {
        throw new WorkflowError("Invalid room cursor", 400);
      }
      const page = room.messages.slice(after, after + PAGE_SIZE);
      const cursor = after + page.length;
      return json({ room: id, blueprint: room.blueprint, expiresAt: timestamp(room.expiresAt), cursor,
        hasMore: cursor < room.messages.length,
        messages: page.filter(message => isOrganizer || message.type !== "submission")
          .map(message => messageView(message)) });
    }
    if (request.method !== "POST") return json({ error: "Use GET or POST" }, 405);
    const key = request.headers.get("idempotency-key");
    if (!/^[A-Za-z0-9_-]{32,96}$/.test(key ?? "")) {
      throw new WorkflowError("Provide an Idempotency-Key for the room message", 400);
    }
    const { body, digest } = await readMessage(request);
    for (let attempt = 0; attempt < 6; attempt++) {
      const entry = await store.getWithMetadata(id, strongJSON);
      const room = entry?.data;
      const now = clock();
      if (!room || room.expiresAt <= now) throw new WorkflowError("Room not found or expired", 404);
      redactExpired(room, now);
      const { message, created } = appendMessage(room, body, sha256(key), digest, organizer(request, room), now);
      if (!created || (await store.setJSON(id, room, { onlyIfMatch: entry.etag })).modified) {
        return json(messageView(message), created ? 201 : 200);
      }
    }
    throw new WorkflowError("Room changed during this operation. Retry with the same key.", 503);
  } catch (error) {
    if (error instanceof WorkflowError) return json({ error: error.message }, error.status);
    return json({ error: "Could not access room storage. Retry." }, 503);
  }
}

export async function sweepRooms(store, now = Date.now()) {
  for await (const { blobs } of store.list({ paginate: true })) {
    for (let offset = 0; offset < blobs.length; offset += 8) {
      await Promise.all(blobs.slice(offset, offset + 8).map(async ({ key }) => {
        const entry = await store.getWithMetadata(key, strongJSON);
        if (!entry) return;
        if (entry.data.expiresAt <= now) await store.delete(key);
        else if (redactExpired(entry.data, now)) {
          await store.setJSON(key, entry.data, { onlyIfMatch: entry.etag });
        }
      }));
    }
  }
}
