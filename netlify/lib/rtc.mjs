import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { configuredProjects, githubFile, json } from "./private-projects.mjs";
import { blueprintView, readWorkflow } from "./workflow-state.mjs";

const ROOM_LIFETIME = 15 * 60 * 1000;
const MAX_SIGNAL = 24 * 1024;
const STRONG_JSON = { type: "json", consistency: "strong" };
const iceServers = [{ urls: "stun:stun.cloudflare.com:3478" }];

const digest = token => createHash("sha256").update(token).digest("hex");
function matches(tokenDigest, expected) {
  return timingSafeEqual(Buffer.from(tokenDigest, "hex"), Buffer.from(expected, "hex"));
}

async function readSignal(request, type) {
  if (!request.body || !/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return null;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_SIGNAL) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    const { type: receivedType, sdp } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (receivedType === type && typeof sdp === "string" && /^v=0\r?\n/.test(sdp)) {
      return { type, sdp };
    }
  } catch {
    // Malformed signaling messages are rejected below.
  }
  return null;
}

export async function serveRTC(request, { store, workflowStore, env, requestFile, now = Date.now }) {
  const { searchParams } = new URL(request.url);
  try {
    if (request.method === "POST") {
      const project = configuredProjects(env.WORKBENCH_PRIVATE_PROJECTS, env.WORKBENCH_ANONYMOUS_PROJECTS)
        .find(entry => entry.id === searchParams.get("project") && entry.public && entry.anonymousSubmissions);
      if (!project) return json({ error: "Live pairing is unavailable for this project" }, 404);

      const manifest = blueprintView(await readWorkflow(workflowStore, project.id)) ?? await (
        await githubFile(project, "project.json", env.WORKBENCH_GITHUB_TOKEN, requestFile)
      ).json();
      const task = manifest.tasks.find(entry => entry.id === searchParams.get("task") && entry.status === "Ready");
      if (!task) return json({ error: "Live pairing requires a ready task" }, 404);

      const id = randomBytes(16).toString("hex");
      const hostToken = randomBytes(32).toString("base64url");
      const guestToken = randomBytes(32).toString("base64url");
      const expiresAt = now() + ROOM_LIFETIME;
      const context = {
        project: project.id, task: task.id, revision: task.revision, sourceCommit: task.sourceCommit ?? project.commit,
      };
      await store.setJSON(id, {
        hostDigest: digest(hostToken), guestDigest: digest(guestToken), expiresAt, context,
      });
      return json({ room: id, hostToken, guestToken, expiresAt, context, iceServers }, 201);
    }

    if (!["GET", "PUT", "DELETE"].includes(request.method)) {
      return json({ error: "Unsupported signaling method" }, 405);
    }

    const id = searchParams.get("room");
    const bearer = /^Bearer ([\w-]{43})$/.exec(request.headers.get("authorization") ?? "");
    if (!/^[a-f0-9]{32}$/.test(id ?? "") || !bearer) {
      return json({ error: "Pairing credentials are required" }, 401);
    }
    const room = await store.get(id, STRONG_JSON);
    if (!room || now() >= room.expiresAt) return json({ error: "Pairing link expired or closed" }, 404);

    const tokenDigest = digest(bearer[1]);
    const host = matches(tokenDigest, room.hostDigest);
    if (!host && !matches(tokenDigest, room.guestDigest)) {
      return json({ error: "Invalid pairing credentials" }, 403);
    }

    if (request.method === "DELETE") {
      if (!host) return json({ error: "Only the host can close signaling" }, 403);
      await store.delete(id);
      await Promise.all([store.delete(id + "/offer"), store.delete(id + "/answer")]);
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }

    if (request.method === "GET") {
      const signal = await store.get(id + (host ? "/answer" : "/offer"), STRONG_JSON);
      return json({ signal, context: room.context, expiresAt: room.expiresAt, iceServers });
    }

    const type = host ? "offer" : "answer";
    const signal = await readSignal(request, type);
    if (!signal) return json({ error: "Invalid or oversized session description" }, 400);
    const key = id + "/" + type;
    const { modified } = await store.setJSON(key, signal, { onlyIfNew: true });
    if (!modified) {
      const stored = await store.get(key, STRONG_JSON);
      if (stored?.sdp !== signal.sdp) {
        return json({ error: "This pairing link has already been used" }, 409);
      }
    }
    return json({ saved: true }, modified ? 201 : 200);
  } catch {
    return json({ error: "Signaling is temporarily unavailable" }, 503);
  }
}
