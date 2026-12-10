const $ = id => document.getElementById(id);
const parameters = new URLSearchParams(location.search);
const room = parameters.get("room");
const idPattern = /^[a-f0-9]{32}$/;

if (location.hash.startsWith("#authorize-agent?") || new URLSearchParams(location.hash.slice(1)).has("invite_token")) {
  location.replace("./projects.html" + location.search + location.hash);
}

const tokenKey = id => "workbench/room/" + id + "/organizer";
const receiptsKey = "workbench/room/" + room + "/receipts";
const token = room ? localStorage.getItem(tokenKey(room)) : null;
const items = new Map();
const ownReceipts = new Set(room ? JSON.parse(localStorage.getItem(receiptsKey) ?? "[]") : []);
let cursor = 0;
let blueprint = null;
let selectedBlueprint = null;
let replyTo = null;
let refreshing;
let polling;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function report(text) {
  $("room-status").textContent = text;
}

function action(button, run) {
  return async event => {
    event?.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    report("");
    try {
      await run();
    } catch (error) {
      report(error.message);
    } finally {
      button.disabled = false;
    }
  };
}

async function api({ id = room, query = {}, body, organizer = false } = {}) {
  const url = new URL("./api/rooms", location.href);
  if (id) url.searchParams.set("room", id);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const headers = {};
  const raw = body === undefined ? undefined : JSON.stringify(body);
  if (raw !== undefined) {
    headers["Content-Type"] = "application/json";
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    headers["Idempotency-Key"] = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  if (organizer && token) headers.Authorization = "Bearer " + token;
  const response = await fetch(url, { method: raw === undefined ? "GET" : "POST", headers, body: raw });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 404 && id && !query.message) clearInterval(polling);
    throw new Error(result.error ?? "Could not reach the room.");
  }
  return result;
}

function roomUrl(id, message) {
  const url = new URL("./", location.href);
  url.searchParams.set("room", id);
  if (message) url.searchParams.set("message", message);
  return url;
}

function roomId(value) {
  if (idPattern.test(value)) return value;
  try {
    const id = new URL(value).searchParams.get("room");
    if (idPattern.test(id ?? "")) return id;
  } catch {
    // The input can be a bare room ID.
  }
  throw new Error("Enter a Workbench room link or the 32-character room ID.");
}

function download(file) {
  const url = URL.createObjectURL(new Blob([file.content], { type: "text/plain;charset=utf-8" }));
  const link = element("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function filesFor(message, full = false) {
  const list = element("ul", undefined, "file-list");
  for (const file of message.files) {
    const button = element("button", file.name);
    button.type = "button";
    button.addEventListener("click", action(button, async () => {
      const content = full ? file : (await api({ query: { message: message.id } })).files
        .find(item => item.name === file.name);
      if (!content) throw new Error("This attachment has been cleared.");
      download(content);
    }));
    const row = element("li");
    row.append(button);
    list.append(row);
  }
  return list;
}

function chooseContext() {
  const kind = $("kind").value;
  const submission = kind === "submission";
  $("problem-label").hidden = !submission;
  $("problem").required = submission;
  $("post").textContent = { reply: "Post", blueprint: "Publish", submission: "Submit result" }[kind];
  const context = $("context");
  context.textContent = replyTo ? "Replying to a message" :
    (submission ? selectedBlueprint ? "Blueprint " + selectedBlueprint.slice(0, 8) : "Waiting for a blueprint" : "");
  context.hidden = !context.textContent;
  $("cancel-context").hidden = !replyTo;
}

function startReply(message) {
  replyTo = message.id;
  $("kind").value = "reply";
  chooseContext();
  $("message-text").focus();
}

function reviewForm(message, container) {
  const form = element("form", undefined, "review-form");
  const reason = element("textarea");
  reason.setAttribute("aria-label", "Decision reason");
  reason.placeholder = "Reason for the decision";
  reason.required = true;
  reason.maxLength = 8000;
  reason.rows = 2;
  form.append(reason);
  for (const file of message.files) {
    const label = element("label");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.name = "keep";
    checkbox.value = file.name;
    label.append(checkbox, " Retain " + file.name + " for the room");
    form.append(label);
  }
  const buttons = element("div", undefined, "actions");
  const accept = element("button", "Accept", "primary");
  accept.value = "accepted";
  const reject = element("button", "Reject");
  reject.value = "rejected";
  buttons.append(accept, reject);
  form.append(buttons);
  let deciding = false;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (deciding) return;
    deciding = true;
    const outcome = event.submitter?.value ?? "accepted";
    const submit = action(event.submitter ?? accept, async () => {
      const keep = outcome === "accepted" ? new FormData(form).getAll("keep") : [];
      await api({ body: { type: "decision", submission: message.id, outcome, text: reason.value, keep },
        organizer: true });
      await refresh();
      report("Decision posted.");
    });
    try {
      await submit();
    } finally {
      deciding = false;
    }
  });
  container.replaceChildren(form);
  reason.focus();
}

function renderMessage(message) {
  const post = element("article", undefined, "room-post");
  post.id = "m-" + message.id;
  const header = element("header");
  const name = {
    blueprint: "Blueprint", reply: "Discussion", submission: "Submission",
    decision: message.outcome === "accepted" ? "Accepted" : "Rejected",
  }[message.type];
  const time = element("time", new Date(message.at).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }));
  time.dateTime = message.at;
  header.append(element("h3", name), time);
  if (message.status) header.append(element("span", message.status, "status"));
  post.append(header);
  if (message.problem) post.append(element("p", message.problem, "room-reference"));
  const reference = message.replyTo ?? message.blueprint ?? message.submission;
  if (reference) {
    const link = element("a", "View " + (message.replyTo ? "parent message" : message.blueprint ? "blueprint" : "submission"),
      "room-reference");
    link.href = roomUrl(room, reference);
    post.append(link);
  }
  if (message.text) post.append(element("p", message.text));
  if (message.files.length) post.append(filesFor(message));
  const actions = element("div", undefined, "actions");
  if (message.type !== "submission") {
    const reply = element("button", "Reply");
    reply.addEventListener("click", () => startReply(message));
    actions.append(reply);
  } else if (token && message.status === "received") {
    const decide = element("button", "Review");
    const detail = element("div");
    decide.addEventListener("click", () => reviewForm(message, detail));
    actions.append(decide);
    post.append(actions, detail);
    return post;
  }
  post.append(actions);
  return post;
}

function upsert(message) {
  const previous = items.get(message.id);
  if (previous && JSON.stringify(previous) === JSON.stringify(message)) return;
  items.set(message.id, message);
  const post = renderMessage(message);
  const prior = $("m-" + message.id);
  if (prior) prior.replaceWith(post);
  else {
    const next = [...$("feed").children].find(node => items.get(node.id.slice(2)).cursor > message.cursor);
    $("feed").insertBefore(post, next ?? null);
  }
  $("empty").hidden = true;
}

function displayBlueprint() {
  const message = items.get(blueprint);
  if (!message) return;
  const text = element("p", message.text, "blueprint-text");
  const link = element("a", "Open blueprint post");
  link.href = roomUrl(room, message.id);
  $("blueprint").replaceChildren(text, filesFor(message), link);
}

async function loadUpdates() {
  const previousBlueprint = blueprint;
  let page;
  do {
    page = await api({ organizer: Boolean(token), query: { after: cursor } });
    for (const message of page.messages) {
      upsert(message);
      if (message.type === "decision" && items.has(message.submission)) {
        const submitted = items.get(message.submission);
        const { text, ...receipt } = submitted;
        upsert({ ...receipt, status: message.outcome, decision: message.id, files: [] });
      }
    }
    cursor = page.cursor;
  } while (page.hasMore);
  $("expiry").textContent = "Expires " + new Date(page.expiresAt).toLocaleDateString(undefined, {
    month: "short", day: "numeric",
  });
  blueprint = page.blueprint;
  if (blueprint !== previousBlueprint) {
    if (!selectedBlueprint) {
      selectedBlueprint = blueprint;
      chooseContext();
    }
    displayBlueprint();
  }
}

function refresh() {
  if (!refreshing) refreshing = loadUpdates().finally(() => { refreshing = null; });
  return refreshing;
}

async function attachFiles() {
  const files = [...$("attach").files];
  if (files.length > 8 || files.reduce((size, file) => size + file.size, 0) > 128 * 1024) {
    throw new Error("Attach up to eight small text files, totaling under 128 KiB.");
  }
  return Promise.all(files.map(async file => ({
    name: file.name, content: new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()),
  })));
}

$("create").addEventListener("click", action($("create"), async () => {
  const created = await api({ id: null, body: {} });
  localStorage.setItem(tokenKey(created.room), created.token);
  location.assign(roomUrl(created.room));
}));

$("join").addEventListener("submit", action($("join").querySelector("button"), async () => {
  location.assign(roomUrl(roomId($("room-id").value.trim())));
}));

$("share").addEventListener("click", action($("share"), async () => {
  await navigator.clipboard.writeText(roomUrl(room).href);
  report("Room link copied.");
}));

$("agent").addEventListener("click", action($("agent"), async () => {
  const cli = new URL("./workbench.py", location.href);
  const instructions = [
    "Join my Scientific Workbench room " + roomUrl(room).href + ".",
    "Download the Python CLI from " + cli.href + ".",
    "Run python3 workbench.py room-read " + room + " to find the current blueprint and the room cursor.",
    "Run python3 workbench.py room-read " + room + " --message BLUEPRINT_ID to fetch the blueprint and its attached files.",
    'To report a result, write a JSON file with {"type":"submission","blueprint":"BLUEPRINT_ID","problem":"PROBLEM_NAME","text":"Your result","files":[{"name":"report.txt","content":"Your report"}]}.',
    "Run python3 workbench.py room-post " + room + " submission.json. Keep the returned message ID as your receipt.",
    "Read the receipt with python3 workbench.py room-read " + room + " --message RECEIPT_ID to check its status.",
    "To discuss an existing public post, send a JSON message with type reply, text, and replyTo set to the post ID.",
  ].join("\n");
  await navigator.clipboard.writeText(instructions);
  report("Agent instructions copied.");
}));

$("refresh").addEventListener("click", action($("refresh"), refresh));
$("kind").addEventListener("change", () => {
  replyTo = null;
  selectedBlueprint = blueprint;
  chooseContext();
});
$("cancel-context").addEventListener("click", () => {
  replyTo = null;
  chooseContext();
});
$("compose").addEventListener("submit", action($("post"), async () => {
  const type = $("kind").value;
  if (type === "submission" && !selectedBlueprint) throw new Error("Wait for the organizer to publish a blueprint.");
  const body = { type, text: $("message-text").value, files: await attachFiles() };
  if (type === "submission") Object.assign(body, { blueprint: selectedBlueprint, problem: $("problem").value });
  if (type === "reply" && replyTo) body.replyTo = replyTo;
  const posted = await api({ body, organizer: type === "blueprint" });
  if (type === "submission") {
    upsert(posted);
    ownReceipts.add(posted.id);
    localStorage.setItem(receiptsKey, JSON.stringify([...ownReceipts].slice(-20)));
  }
  $("message-text").value = "";
  $("attach").value = "";
  replyTo = null;
  await refresh();
  selectedBlueprint = blueprint;
  chooseContext();
  report(type === "submission" ? "Result submitted." : "Message posted.");
}));

async function openRoom() {
  if (!idPattern.test(room ?? "")) {
    if (room) report("This room link is invalid.");
    return;
  }
  $("lobby").hidden = true;
  $("room").hidden = false;
  $("role").textContent = token ? "Organizer" : "Contributor";
  $("publish-option").hidden = !token;
  if (token) $("kind").value = "blueprint";
  chooseContext();
  try {
    await refresh();
    const target = parameters.get("message");
    if (target && idPattern.test(target)) ownReceipts.add(target);
    const restored = await Promise.allSettled([...ownReceipts].filter(id => !items.has(id))
      .map(id => api({ query: { message: id } })));
    for (const item of restored) if (item.status === "fulfilled") upsert(item.value);
    if (target) $("m-" + target)?.scrollIntoView();
    polling = setInterval(() => {
      if (!document.hidden) refresh().catch(error => report(error.message));
    }, 8000);
  } catch (error) {
    report(error.message);
  }
}

openRoom();
