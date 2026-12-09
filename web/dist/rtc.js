const start = document.querySelector("#start");
const close = document.querySelector("#close");
const status = document.querySelector("#status");
const context = document.querySelector("#context");
const send = document.querySelector("#send");
const message = document.querySelector("#message");
const invitation = document.querySelector("#invitation");
const joinLink = document.querySelector("#join-link");

const fragment = new URLSearchParams(location.hash.slice(1));
const guest = fragment.has("room") && fragment.has("token");
const params = new URLSearchParams(location.search);
const controller = new AbortController();
let peer;
let channel;
let session;

if (guest) start.textContent = "Join session";
context.textContent = guest ? "Join your peer’s session." : (params.get("task") ?? "Choose a task from the task board.");

async function api(query, { method = "GET", token, body, signal = controller.signal } = {}) {
  const headers = {};
  if (token) headers.Authorization = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/rtc?" + new URLSearchParams(query), {
    method, headers, body: body && JSON.stringify(body), signal, redirect: "error",
  });
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Could not reach the signaling service.");
  return data;
}

function addMessage(who, text) {
  const row = document.createElement("li");
  row.textContent = `${who} · ${text}`;
  document.querySelector("#messages").append(row);
}

function useChannel(dataChannel) {
  channel = dataChannel;
  function opened() {
    status.textContent = "Connected. Messages go directly to your peer.";
    send.hidden = false;
  }
  channel.addEventListener("open", opened);
  if (channel.readyState === "open") opened();
  channel.addEventListener("message", event => {
    if (typeof event.data === "string" && event.data.length <= 8000) addMessage("Peer", event.data);
  });
  channel.addEventListener("close", () => {
    send.hidden = true;
    if (!controller.signal.aborted) status.textContent = "Peer disconnected.";
  });
}

async function gather() {
  if (peer.iceGatheringState === "complete") return;
  await new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", changed);
      resolve();
    }
    function changed() {
      if (peer.iceGatheringState === "complete") finish();
    }
    const timer = setTimeout(finish, 15_000);
    peer.addEventListener("icegatheringstatechange", changed);
  });
}

async function waitForPeer(token) {
  while (!controller.signal.aborted && Date.now() < session.expiresAt) {
    const result = await api({ room: session.room }, { token });
    if (result.signal) return result.signal;
    await new Promise(resolve => setTimeout(resolve, 2500));
  }
  throw new Error("The pairing link expired.");
}

start.addEventListener("click", async () => {
  start.hidden = true;
  close.hidden = false;
  try {
    if (guest) {
      const room = fragment.get("room");
      const token = fragment.get("token");
      const result = await api({ room }, { token });
      session = { ...result, room, token };
    } else {
      const result = await api({ project: params.get("project"), task: params.get("task") }, { method: "POST" });
      session = { ...result, token: result.hostToken };
    }
    const { room, token, iceServers } = session;
    const current = session.context;
    context.textContent = `${current.project} · ${current.task} · Revision ${current.revision}`;
    peer = new RTCPeerConnection({ iceServers });
    peer.addEventListener("connectionstatechange", () => {
      if (peer.connectionState === "failed") {
        status.textContent = "Could not establish a direct connection between the networks.";
      }
    });

    if (guest) {
      status.textContent = "Connecting to the host…";
      peer.addEventListener("datachannel", event => useChannel(event.channel));
      await peer.setRemoteDescription(session.signal ?? await waitForPeer(token));
      await peer.setLocalDescription(await peer.createAnswer());
      await gather();
      await api({ room }, { method: "PUT", token, body: peer.localDescription.toJSON() });
    } else {
      useChannel(peer.createDataChannel("workbench"));
      status.textContent = "Preparing a pairing link…";
      await peer.setLocalDescription(await peer.createOffer());
      await gather();
      await api({ room }, { method: "PUT", token, body: peer.localDescription.toJSON() });
      const url = new URL("./rtc.html", location.href);
      url.hash = new URLSearchParams({ room, token: session.guestToken });
      joinLink.value = url.href;
      invitation.hidden = false;
      status.textContent = "Share the pairing link with one peer.";
      await peer.setRemoteDescription(await waitForPeer(token));
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      status.textContent = `${error.message} Reload to start again.`;
      peer?.close();
    }
  }
});

document.querySelector("#copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(joinLink.value);
    status.textContent = "Pairing link copied.";
  } catch {
    joinLink.select();
  }
});

send.addEventListener("submit", event => {
  event.preventDefault();
  if (channel?.readyState !== "open" || !message.value.trim()) return;
  channel.send(message.value);
  addMessage("You", message.value);
  send.reset();
});

close.addEventListener("click", () => {
  controller.abort();
  peer?.close();
  invitation.hidden = true;
  close.hidden = true;
  send.hidden = true;
  status.textContent = "Session closed.";
  if (session && !guest) {
    api({ room: session.room }, { method: "DELETE", token: session.token, signal: null }).catch(() => {});
  }
});
