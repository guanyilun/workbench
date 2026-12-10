#!/usr/bin/env python3
"""Work with agents through Scientific Workbench rooms and project boards."""

import argparse
import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

DEFAULT_ORIGIN = "https://scientific-workbench.netlify.app"
MAX_SUBMISSION = 256 * 1024
APPROVAL_SECONDS = 600
TOKEN_PATTERN = re.compile(r"wb_[A-Za-z0-9_-]{43}")
REVIEW_PATTERN = re.compile(r"wr_[A-Za-z0-9_-]{43}")
ROOM_TOKEN_PATTERN = re.compile(r"wro_[A-Za-z0-9_-]{43}")
PROJECT_PATTERN = re.compile(r"[a-z0-9-]+")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class WorkbenchError(Exception):
    pass


class AccessError(WorkbenchError):
    pass


def api(origin, path, *, token=None, body=None, raw=False, request_key=None, method=None):
    url = urljoin(origin, path)
    if urlsplit(url).netloc != urlsplit(origin).netloc or urlsplit(url).scheme != "https":
        raise WorkbenchError("Workbench can only send requests to the configured HTTPS origin.")
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = "application/json"
    if request_key:
        headers["Idempotency-Key"] = request_key
    request = Request(url, data=body, headers=headers, method=method)
    try:
        with build_opener(NoRedirect()).open(request, timeout=25) as response:
            content = response.read()
            if response.status == 204:
                return None
    except HTTPError as error:
        try:
            message = json.loads(error.read(16_384)).get("error")
        except (ValueError, AttributeError):
            message = None
        reason = message or f"Workbench returned HTTP {error.code}."
        if error.code == 401:
            raise AccessError(reason) from None
        raise WorkbenchError(reason) from None
    except (OSError, URLError) as error:
        raise WorkbenchError(f"Could not reach Workbench: {error}") from None

    if raw:
        return content
    try:
        return json.loads(content)
    except ValueError:
        raise WorkbenchError("Workbench returned invalid JSON.") from None


def token_path(origin, project):
    config_root = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    key = hashlib.sha256(f"{origin}/{project}".encode()).hexdigest()
    return config_root / "scientific-workbench" / (key + ".token")


def cached_token(origin, project, pattern=TOKEN_PATTERN):
    try:
        token = token_path(origin, project).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return token if pattern.fullmatch(token) else None


def save_token(origin, project, token, *, replace=True):
    path = token_path(origin, project)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(token + "\n")
            handle.close()
            if replace:
                temporary.replace(path)
            else:
                try:
                    os.link(temporary, path)
                except FileExistsError:
                    pass
        finally:
            temporary.unlink(missing_ok=True)


def authorize(origin, project):
    if not isinstance(project, str) or not PROJECT_PATTERN.fullmatch(project):
        raise WorkbenchError("Specify a valid project ID.")
    query = urlencode({"project": project})
    endpoint = "/api/agent-token?" + query
    token = cached_token(origin, project)
    if token and api(origin, endpoint, token=token).get("authorized"):
        return token

    token = "wb_" + secrets.token_urlsafe(32)
    approval = urlencode({
        "project": project,
        "request": hashlib.sha256(token.encode()).hexdigest(),
        "created": int(time.time() * 1000),
    })
    print(
        f"Ask the contributor to open this link in their browser and approve agent access:\n"
        f"{origin}/#authorize-agent?{approval}\nWaiting for approval (up to 10 minutes).",
        file=sys.stderr,
        flush=True,
    )

    deadline = time.monotonic() + APPROVAL_SECONDS
    while time.monotonic() < deadline:
        time.sleep(4)
        if api(origin, endpoint, token=token).get("authorized"):
            save_token(origin, project, token)
            return token
    raise WorkbenchError("Agent approval timed out. Run the command again to get a new link.")


def manifest(origin, project):
    path = "/api/projects?" + urlencode({"project": project})
    token = cached_token(origin, project)
    try:
        return api(origin, path, token=token), token
    except AccessError:
        try:
            return api(origin, path), None
        except AccessError:
            token = authorize(origin, project)
            return api(origin, path, token=token), token


def review_key_name(project):
    if not PROJECT_PATTERN.fullmatch(project):
        raise WorkbenchError("Specify a valid project ID.")
    return "/review/" + project


def reviewer_token(origin, project):
    token = cached_token(origin, review_key_name(project), REVIEW_PATTERN)
    if not token:
        raise WorkbenchError("Run review-init and commit the reviewer key fingerprint to the project repository first.")
    return token


def enable_review(origin, project, repository):
    local_name = review_key_name(project)
    if not (repository / ".git").exists():
        raise WorkbenchError("Specify the root of the project's Git checkout.")
    path = repository / "workbench-review-keys.json"
    if path.is_symlink():
        raise WorkbenchError("The reviewer grant must be a regular repository file.")
    if path.exists():
        policy = json.loads(path.read_text(encoding="utf-8"))
        if (not isinstance(policy, dict) or policy.get("version") != 1 or
                policy.get("project") != project or not isinstance(policy.get("keys"), list) or
                not all(isinstance(key, dict) for key in policy["keys"])):
            raise WorkbenchError("The existing reviewer grant is invalid or belongs to a different project.")
    else:
        policy = {"version": 1, "project": project, "keys": []}

    token = cached_token(origin, local_name, REVIEW_PATTERN)
    if not token:
        save_token(origin, local_name, "wr_" + secrets.token_urlsafe(32), replace=False)
        token = reviewer_token(origin, project)
    digest = hashlib.sha256(token.encode()).hexdigest()
    expires = (datetime.now(timezone.utc) + timedelta(days=30)).replace(microsecond=0).isoformat()
    for key in policy["keys"]:
        if key.get("sha256") == digest:
            key["expiresAt"] = expires
            break
    else:
        policy["keys"].append({"sha256": digest, "expiresAt": expires})
    path.write_text(json.dumps(policy, indent=2) + "\n", encoding="utf-8")
    return {"grantFile": str(path), "expiresAt": expires,
            "next": "Commit and push the grant file to main in the project repository."}


def review(origin, project, submission_id, filename):
    params = {"project": project, "details": 1}
    if submission_id:
        params["id"] = submission_id
    if filename and not submission_id:
        raise WorkbenchError("Specify a submission ID when selecting a file.")
    evidence = api(origin, "/api/submissions?" + urlencode(params), token=reviewer_token(origin, project))
    if not filename:
        return evidence
    file = next((file for file in evidence["files"] if file["name"] == filename), None)
    if not file:
        raise WorkbenchError("That evidence file does not exist.")
    return file["content"]


def submit_evidence(origin, body, project):
    if not isinstance(project, str) or not PROJECT_PATTERN.fullmatch(project):
        raise WorkbenchError("Specify a valid project ID in the submission.")
    query = urlencode({"project": project})
    endpoint = "/api/submissions?" + query
    try:
        public_manifest = api(origin, "/api/projects?" + query)
    except AccessError:
        public_manifest = {}
    if public_manifest.get("anonymousSubmissions"):
        cache_id = "/anonymous"
        if not cached_token(origin, cache_id):
            save_token(origin, cache_id, "wb_" + secrets.token_urlsafe(32), replace=False)
        local_key = cached_token(origin, cache_id)
        if not local_key:
            raise WorkbenchError("The local anonymous submission key could not be read.")
        request_key = hmac.new(local_key.encode(), body, hashlib.sha256).hexdigest()
        return api(origin, endpoint, body=body, request_key=request_key)
    return api(origin, endpoint, token=authorize(origin, project), body=body)


def submission_status(origin, project, submission_id):
    endpoint = "/api/submissions?" + urlencode({"project": project, "id": submission_id})
    token = cached_token(origin, project)
    if token and api(origin, "/api/agent-token?" + urlencode({"project": project}), token=token).get("authorized"):
        return api(origin, endpoint, token=token)
    try:
        return api(origin, endpoint)
    except AccessError:
        return api(origin, endpoint, token=authorize(origin, project))


def save_download(path, content):
    if path.exists():
        if path.read_bytes() != content:
            raise WorkbenchError(f"{path} contains different data. Choose a new output directory.")
        return
    with path.open("xb") as handle:
        handle.write(content)


def prepare(origin, project, task_id, directory):
    data, token = manifest(origin, project)
    task = next((item for item in data["tasks"] if item["id"] == task_id), None)
    if task is None:
        raise WorkbenchError("Task not found in this project.")
    directory.mkdir(parents=True, exist_ok=True)
    record = {"project": data["projectId"], "sourceCommit": task.get("sourceCommit", data["sourceCommit"]), "task": task}
    for item in task.get("inputs", []):
        name = item["name"]
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}", name) or not re.fullmatch(r"[a-f0-9]{64}", item["result"]):
            raise WorkbenchError("An accepted input has an invalid filename.")
        content = api(origin, item["href"], token=token, raw=True)
        if hashlib.sha256(content).hexdigest() != item["sha256"]:
            raise WorkbenchError("An accepted input failed its digest check.")
        input_dir = directory / "inputs" / item["result"]
        input_dir.mkdir(parents=True, exist_ok=True)
        save_download(input_dir / name, content)
    save_download(directory / "task.json", (json.dumps(record, indent=2) + "\n").encode())
    for link in task.get("links", []):
        href = link["href"]
        query = parse_qs(urlsplit(href).query)
        file = query.get("artifact", [""])[0]
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+\.(zip|json)", file):
            continue
        save_download(directory / file, api(origin, href, token=token, raw=True))
    return record


async def pair(origin, args):
    try:
        from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCSessionDescription
    except ImportError:
        raise WorkbenchError("Install aiortc in your Python environment to use live pairing.") from None

    async def signal(query, **options):
        return await asyncio.to_thread(api, origin, "/api/rtc?" + urlencode(query), **options)

    host = args.command == "pair-host"
    if host:
        session = await signal({"project": args.project, "task": args.task}, method="POST")
        room = session["room"]
        token = session["hostToken"]
    else:
        url = urlsplit(args.link)
        if f"{url.scheme}://{url.netloc}" != origin or url.path != "/rtc.html":
            raise WorkbenchError("Use a pairing link from this Workbench origin.")
        fields = parse_qs(url.fragment)
        room = fields.get("room", [""])[0]
        token = fields.get("token", [""])[0]
        if not re.fullmatch(r"[a-f0-9]{32}", room) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            raise WorkbenchError("The pairing link is invalid.")
        session = await signal({"room": room}, token=token)

    async def exchange():
        peer = RTCPeerConnection(RTCConfiguration(
            iceServers=[RTCIceServer(**entry) for entry in session["iceServers"]]
        ))
        connected = asyncio.Event()
        finished = asyncio.Event()
        messages = []
        channel = None

        def use_channel(data_channel):
            nonlocal channel
            channel = data_channel

            @data_channel.on("open")
            def opened():
                if connected.is_set():
                    return
                for text in args.send:
                    data_channel.send(text)
                connected.set()
                if args.expect == 0:
                    finished.set()

            @data_channel.on("message")
            def received(text):
                if not isinstance(text, str) or len(text) > 8000:
                    return
                messages.append(text)
                print(json.dumps({"from": "peer", "message": text}), flush=True)
                if args.reply is not None and len(messages) == 1:
                    data_channel.send(args.reply)
                if len(messages) >= args.expect:
                    finished.set()

            if data_channel.readyState == "open":
                opened()

        async def remote_description():
            current = session.get("signal")
            while not current:
                current = (await signal({"room": room}, token=token)).get("signal")
                if not current:
                    await asyncio.sleep(2.5)
            return RTCSessionDescription(**current)

        async def publish():
            local = peer.localDescription
            await signal({"room": room}, token=token, method="PUT",
                         body=json.dumps({"type": local.type, "sdp": local.sdp}).encode())

        try:
            if host:
                use_channel(peer.createDataChannel("workbench"))
                await peer.setLocalDescription(await peer.createOffer())
                await publish()
                fragment = urlencode({"room": room, "token": session["guestToken"]})
                print(f"Pairing link: {origin}/rtc.html#{fragment}", file=sys.stderr, flush=True)
                await peer.setRemoteDescription(await remote_description())
            else:
                peer.on("datachannel", use_channel)
                await peer.setRemoteDescription(await remote_description())
                await peer.setLocalDescription(await peer.createAnswer())
                await publish()

            await connected.wait()
            await finished.wait()
            while channel.bufferedAmount:
                await asyncio.sleep(0.1)
            await asyncio.sleep(0.6)
        finally:
            await peer.close()

    try:
        await asyncio.wait_for(exchange(), timeout=args.timeout)
    except asyncio.TimeoutError:
        raise WorkbenchError("Pairing timed out waiting for the other peer or a direct network connection.") from None
    finally:
        if host:
            try:
                await signal({"room": room}, token=token, method="DELETE")
            except WorkbenchError:
                pass


def room_command(origin, args):
    endpoint = "/api/rooms"
    if args.command == "room-create":
        created = api(origin, endpoint, body=b"{}")
        save_token(origin, "room/" + created["room"], created.pop("token"))
        return created

    params = {"room": args.room}
    token = None
    if args.command == "room-post":
        with args.file.open("rb") as handle:
            body = handle.read(128 * 1024 + 1)
        if len(body) > 128 * 1024:
            raise WorkbenchError("Room messages may be up to 128 KiB.")
        if args.organizer:
            token = cached_token(origin, "room/" + args.room, ROOM_TOKEN_PATTERN)
            if not token:
                raise WorkbenchError("This machine has no organizer credential for the room.")
        key = args.key or hashlib.sha256(body).hexdigest()
        return api(origin, endpoint + "?" + urlencode(params), token=token, body=body, request_key=key)

    if args.organizer:
        token = cached_token(origin, "room/" + args.room, ROOM_TOKEN_PATTERN)
        if not token:
            raise WorkbenchError("This machine has no organizer credential for the room.")
    if args.message:
        params["message"] = args.message
    else:
        params["after"] = args.after
    return api(origin, endpoint + "?" + urlencode(params), token=token)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", default=DEFAULT_ORIGIN, help="Workbench HTTPS origin")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("room-create", help="Open a room and save its organizer credential locally")
    room_post = commands.add_parser("room-post", help="Post a blueprint, submission, decision, or reply JSON file")
    room_post.add_argument("room")
    room_post.add_argument("file", type=Path)
    room_post.add_argument("--organizer", action="store_true")
    room_post.add_argument("--key", help="Override the retry key derived from the file")
    room_read = commands.add_parser("room-read", help="Read a room feed or fetch one message and its files")
    room_read.add_argument("room")
    room_read.add_argument("--organizer", action="store_true")
    position = room_read.add_mutually_exclusive_group()
    position.add_argument("--after", type=int, default=0)
    position.add_argument("--message")
    commands.add_parser("projects")
    updates = commands.add_parser("updates", help="Read a project's activity since a cursor")
    updates.add_argument("project")
    updates.add_argument("--after", type=int, default=0)
    updates.add_argument("--review", action="store_true", help="Include the private reviewer feed")
    sync = commands.add_parser("sync", help="Import a release committed to the project repository")
    sync.add_argument("project")
    review_init = commands.add_parser("review-init", help="Prepare a Git-backed reviewer grant")
    review_init.add_argument("project")
    review_init.add_argument("repository", type=Path)
    review_command = commands.add_parser("review", help="List submissions or read submitted evidence")
    review_command.add_argument("project")
    review_command.add_argument("id", nargs="?")
    review_command.add_argument("--file", help="Print one submitted file as text")
    auth = commands.add_parser("auth")
    auth.add_argument("project")
    fetch = commands.add_parser("prepare")
    fetch.add_argument("project")
    fetch.add_argument("task")
    fetch.add_argument("--directory", type=Path, default=Path("workbench-task"))
    submit = commands.add_parser("submit")
    submit.add_argument("file", type=Path)
    status = commands.add_parser("status")
    status.add_argument("project")
    status.add_argument("id")
    host = commands.add_parser("pair-host", help="Create a live WebRTC session")
    host.add_argument("project")
    host.add_argument("task")
    guest = commands.add_parser("pair-join", help="Join a live WebRTC session")
    guest.add_argument("link")
    for pairing in (host, guest):
        pairing.add_argument("--send", action="append", default=[], help="Send a message upon connection")
        pairing.add_argument("--reply", help="Reply to the first message received")
        pairing.add_argument("--expect", type=int, default=1, help="Messages to receive before exiting")
        pairing.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args()
    origin = args.origin.rstrip("/")
    address = urlsplit(origin)
    if address.scheme != "https" or not address.hostname or address.username or address.path or address.query or address.fragment:
        raise WorkbenchError("Use the Workbench HTTPS origin without a path or credentials.")

    if args.command in {"pair-host", "pair-join"}:
        messages = args.send + ([args.reply] if args.reply is not None else [])
        if args.expect < 0 or not 1 <= args.timeout <= 900 or any(len(text) > 2000 for text in messages):
            raise WorkbenchError("Use at most 2,000 characters per message and a timeout of 1–900 seconds.")
        asyncio.run(pair(origin, args))
        return
    if args.command in {"room-create", "room-post", "room-read"}:
        result = room_command(origin, args)
    elif args.command == "projects":
        result = api(origin, "/api/projects")
    elif args.command == "sync":
        result = api(origin, "/api/workflow-sync?" + urlencode({"project": args.project}), method="POST")
    elif args.command == "review-init":
        result = enable_review(origin, args.project, args.repository)
    elif args.command == "review":
        result = review(origin, args.project, args.id, args.file)
        if args.file:
            print(result, end="" if result.endswith("\n") else "\n")
            return
    elif args.command == "updates":
        path = "/api/workflow?" + urlencode({"project": args.project, "after": args.after})
        if args.review:
            result = api(origin, path, token=reviewer_token(origin, args.project))
        else:
            try:
                result = api(origin, path)
            except AccessError:
                result = api(origin, path, token=authorize(origin, args.project))
    elif args.command == "auth":
        authorize(origin, args.project)
        result = {"authorized": True, "project": args.project}
    elif args.command == "prepare":
        result = prepare(origin, args.project, args.task, args.directory)
    elif args.command == "submit":
        with args.file.open("rb") as handle:
            body = handle.read(MAX_SUBMISSION + 1)
        if len(body) > MAX_SUBMISSION:
            raise WorkbenchError("Submissions may be up to 256 KiB.")
        submission = json.loads(body)
        if not isinstance(submission, dict):
            raise WorkbenchError("The submission file must contain a JSON object.")
        result = submit_evidence(origin, body, submission.get("project"))
    else:
        result = submission_status(origin, args.project, args.id)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (WorkbenchError, OSError, ValueError) as error:
        sys.exit(str(error))
