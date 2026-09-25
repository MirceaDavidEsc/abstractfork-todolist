from __future__ import annotations

import argparse
import hmac
import json
import mimetypes
import os
import secrets
import shutil
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

try:
    from .settings import SettingsStore
    from .tdl_xml import (
        TaskList,
        add_task,
        archive_completed,
        complete_task,
        create_tasklist,
        delete_task,
        load_tasklist,
        move_task,
        new_list_id,
        save_tasklist,
        serialize_tasklist,
        update_task,
    )
except ImportError:
    from settings import SettingsStore
    from tdl_xml import (
        TaskList,
        add_task,
        archive_completed,
        complete_task,
        create_tasklist,
        delete_task,
        load_tasklist,
        move_task,
        new_list_id,
        save_tasklist,
        serialize_tasklist,
        update_task,
    )


ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
PROJECT_ROOT = ROOT.parent
SESSION_COOKIE = "tdl_session"
SESSION_BYTES = 32


class PathPolicy:
    def __init__(self, data_root: Path) -> None:
        self.data_root = data_root.expanduser().resolve()
        self.data_root.mkdir(parents=True, exist_ok=True)

    def resolve_file(self, path: str | os.PathLike[str]) -> Path:
        target = self.resolve_path(path)
        if target.suffix.lower() != ".tdl":
            raise ValueError("Only .tdl files are allowed")
        return target

    def resolve_directory(self, path: str | os.PathLike[str] | None = None) -> Path:
        target = self.resolve_path(path or "")
        if target.is_file():
            target = target.parent
        if not target.exists():
            raise ValueError("Folder does not exist")
        if not target.is_dir():
            raise ValueError("Path is not a folder")
        return target

    def resolve_resource(self, path: str | os.PathLike[str]) -> Path:
        raw = str(path or "").strip()
        parsed = urlparse(raw)
        if parsed.scheme.lower() == "file":
            raw = unquote(parsed.path)
        candidate = Path(raw).expanduser()
        target = candidate.resolve() if candidate.is_absolute() else (self.data_root / candidate).resolve()
        if not self.is_allowed(target):
            raise ValueError("File link is outside the configured data folder")
        if not target.exists() or not target.is_file():
            raise ValueError("Linked file does not exist")
        return target

    def resolve_path(self, path: str | os.PathLike[str]) -> Path:
        raw = str(path or "").strip()
        if not raw or raw == ".":
            target = self.data_root
        else:
            candidate = Path(raw)
            if candidate.is_absolute():
                raise ValueError("Absolute paths are not allowed")
            target = (self.data_root / candidate).resolve()
        if not self.is_allowed(target):
            raise ValueError("Path is outside the configured data folder")
        return target

    def relative(self, path: Path | None) -> str | None:
        if path is None:
            return None
        target = path.resolve()
        if not self.is_allowed(target):
            return None
        rel = target.relative_to(self.data_root)
        return rel.as_posix() if rel.parts else ""

    def display(self, path: Path | None) -> str | None:
        rel = self.relative(path)
        return "." if rel == "" else rel

    def is_allowed(self, path: Path) -> bool:
        try:
            path.resolve().relative_to(self.data_root)
            return True
        except ValueError:
            return False


class SessionStore:
    def __init__(self) -> None:
        self.sessions: dict[str, str] = {}

    def create(self, username: str) -> str:
        token = secrets.token_urlsafe(SESSION_BYTES)
        self.sessions[token] = username
        return token

    def username(self, token: str | None) -> str | None:
        if not token:
            return None
        return self.sessions.get(token)

    def delete(self, token: str | None) -> None:
        if token:
            self.sessions.pop(token, None)


class AppState:
    def __init__(self, settings_path: Path, paths: PathPolicy, default_file: str | None = None) -> None:
        self.settings = SettingsStore(settings_path)
        self.paths = paths
        self.lists: dict[str, TaskList] = {}
        self.file_versions: dict[str, int | None] = {}
        self.default_file = default_file
        self.sessions = SessionStore()

    def open_default(self) -> None:
        candidates = []
        if self.default_file is not None:
            candidates.append(self.default_file)
        else:
            last_opened = self.settings.data().get("last_opened", "")
            if last_opened:
                candidates.append(last_opened)
            candidates.append("Projects.tdl")
        for sample in candidates:
            try:
                path = self.resolve_config_file(sample)
            except ValueError:
                continue
            if path.exists():
                self._open_resolved_file(path)
                return

    def resolve_config_file(self, path: str | os.PathLike[str]) -> Path:
        if Path(str(path)).is_absolute():
            candidate = Path(path).expanduser().resolve()
            if not self.paths.is_allowed(candidate):
                raise ValueError("Path is outside the configured data folder")
            if candidate.suffix.lower() != ".tdl":
                raise ValueError("Only .tdl files are allowed")
            return candidate
        return self.paths.resolve_file(path)

    def open_file(self, path: str | os.PathLike[str]) -> dict:
        task_path = self.paths.resolve_file(path)
        return self._open_resolved_file(task_path)

    def _open_resolved_file(self, task_path: Path) -> dict:
        if not task_path.exists():
            raise ValueError("File does not exist")
        tasklist = load_tasklist(task_path)
        list_id = new_list_id()
        self.lists[list_id] = tasklist
        self.file_versions[list_id] = self._file_version(tasklist.path)
        self.settings.remember_file(self.paths.relative(tasklist.path) or "")
        return self.serialize(tasklist, list_id)

    def new_file(self, project_name: str) -> dict:
        list_id = new_list_id()
        self.lists[list_id] = create_tasklist(project_name)
        self.file_versions[list_id] = None
        return self.serialize(self.lists[list_id], list_id)

    def get(self, list_id: str) -> TaskList:
        if list_id not in self.lists:
            raise KeyError(list_id)
        return self.lists[list_id]

    def close_file(self, list_id: str) -> bool:
        if list_id not in self.lists:
            raise KeyError(list_id)
        del self.lists[list_id]
        self.file_versions.pop(list_id, None)
        return True

    def mark_saved(self, list_id: str) -> None:
        self.file_versions[list_id] = self._file_version(self.get(list_id).path)

    def file_status(self, list_id: str) -> dict:
        tasklist = self.get(list_id)
        current = self._file_version(tasklist.path)
        known = self.file_versions.get(list_id)
        changed = current is not None and known is not None and current > known
        return {
            "id": list_id,
            "path": self.paths.display(tasklist.path),
            "known_version": known,
            "current_version": current,
            "changed": changed,
        }

    def all_file_status(self) -> dict:
        statuses = [self.file_status(list_id) for list_id in self.lists]
        return {"lists": statuses, "changed": [item for item in statuses if item["changed"]]}

    def reload_file(self, list_id: str) -> dict:
        current = self.get(list_id)
        if current.path is None:
            raise ValueError("Unsaved task lists cannot be reloaded from disk")
        self.lists[list_id] = load_tasklist(current.path)
        self.file_versions[list_id] = self._file_version(current.path)
        return self.serialize(self.lists[list_id], list_id)

    def browse_files(self, path: str | None = None) -> dict:
        current = self.paths.resolve_directory(path)
        entries = []
        try:
            if current != self.paths.data_root:
                entries.append({"name": "..", "path": self.paths.relative(current.parent), "type": "directory"})
            for item in sorted(current.iterdir(), key=lambda candidate: (not candidate.is_dir(), candidate.name.lower())):
                if item.name.startswith("."):
                    continue
                if item.is_dir():
                    if self.paths.is_allowed(item):
                        entries.append({"name": item.name, "path": self.paths.relative(item), "type": "directory"})
                elif item.suffix.lower() == ".tdl":
                    entries.append({"name": item.name, "path": self.paths.relative(item), "type": "file"})
        except OSError as exc:
            raise ValueError("Cannot browse this folder") from exc
        return {"path": self.paths.display(current), "entries": entries}

    def save_file(self, list_id: str, path: str | None = None) -> dict:
        tasklist = self.get(list_id)
        target = self.paths.resolve_file(path) if path else tasklist.path
        if target is None:
            raise ValueError("No output path supplied")
        saved_path = save_tasklist(tasklist, target)
        self.mark_saved(list_id)
        self.settings.remember_file(self.paths.relative(saved_path) or "")
        return self.serialize(tasklist, list_id)

    def archive_file(self, list_id: str, path: str | None = None) -> dict:
        tasklist = self.get(list_id)
        target = self.paths.resolve_file(path) if path else None
        result = archive_completed(tasklist, target)
        if tasklist.path:
            save_tasklist(tasklist)
            self.mark_saved(list_id)
        result["archive_path"] = self.paths.display(Path(result["archive_path"]))
        result["list"] = self.serialize(tasklist, list_id)
        return result

    def serialize(self, tasklist: TaskList, list_id: str) -> dict:
        payload = serialize_tasklist(tasklist, list_id)
        payload["path"] = self.paths.display(tasklist.path)
        return payload

    def _file_version(self, path: Path | None) -> int | None:
        if path is None:
            return None
        try:
            return path.stat().st_mtime_ns
        except OSError:
            return None


def make_handler(state: AppState):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/api/session":
                self._json({"authenticated": self._username() is not None, "username": self._username()})
                return
            if parsed.path.startswith("/api/") and not self._require_auth():
                return
            if parsed.path == "/api/lists":
                self._json({"lists": [state.serialize(tl, lid) for lid, tl in state.lists.items()]})
                return
            if parsed.path == "/api/file-status":
                self._json(state.all_file_status())
                return
            if parsed.path == "/api/settings":
                self._json(state.settings.data())
                return
            if parsed.path == "/api/browse":
                query = parse_qs(parsed.query)
                self._json(state.browse_files(query.get("path", [""])[0] or None))
                return
            if parsed.path == "/api/file-link":
                query = parse_qs(parsed.query)
                try:
                    self._linked_file(query.get("path", [""])[0])
                except Exception as exc:
                    self._json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return
            self._static(parsed.path)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            try:
                if parsed.path == "/api/login":
                    data = self._body()
                    if not state.settings.verify_password(data.get("username", ""), data.get("password", "")):
                        self._json({"error": "Invalid username or password"}, HTTPStatus.UNAUTHORIZED)
                        return
                    token = state.sessions.create(state.settings.auth_username())
                    self._json({"authenticated": True, "username": state.settings.auth_username()}, cookies=[self._session_cookie(token)])
                    return
                if parsed.path.startswith("/api/") and not self._require_auth():
                    return
                if not self._same_origin_for_mutation():
                    return
                if parsed.path == "/api/logout":
                    state.sessions.delete(self._session_token())
                    self._json({"authenticated": False}, cookies=[self._expired_session_cookie()])
                elif parsed.path == "/api/change-password":
                    data = self._body()
                    state.settings.change_password(data.get("current_password", ""), data.get("new_password", ""))
                    state.sessions.delete(self._session_token())
                    token = state.sessions.create(state.settings.auth_username())
                    self._json({"changed": True}, cookies=[self._session_cookie(token)])
                elif parsed.path == "/api/open":
                    data = self._body()
                    self._json(state.open_file(data["path"]))
                elif parsed.path == "/api/new":
                    data = self._body()
                    self._json(state.new_file(data.get("project_name", "Untitled")))
                elif parsed.path == "/api/settings":
                    self._json(state.settings.update(self._body()))
                elif parsed.path == "/api/open-link":
                    self._json({"error": "Opening local file links is disabled"}, HTTPStatus.BAD_REQUEST)
                elif parsed.path.endswith("/save"):
                    list_id = parsed.path.split("/")[3]
                    data = self._body(default={})
                    self._json(state.save_file(list_id, data.get("path")))
                elif parsed.path.endswith("/reload"):
                    list_id = parsed.path.split("/")[3]
                    self._json(state.reload_file(list_id))
                elif parsed.path.endswith("/archive"):
                    list_id = parsed.path.split("/")[3]
                    data = self._body(default={})
                    self._json(state.archive_file(list_id, data.get("path")))
                elif parsed.path.endswith("/tasks"):
                    list_id = parsed.path.split("/")[3]
                    task = add_task(state.get(list_id), self._body())
                    self._json(task, HTTPStatus.CREATED)
                elif parsed.path.endswith("/move"):
                    parts = parsed.path.split("/")
                    task = move_task(state.get(parts[3]), parts[5], self._body().get("parent_id"))
                    self._json(task)
                elif parsed.path.endswith("/complete"):
                    parts = parsed.path.split("/")
                    data = self._body(default={})
                    result = complete_task(state.get(parts[3]), parts[5], data.get("completed_on"))
                    self._json(result)
                else:
                    self._json({"error": "Not found"}, HTTPStatus.NOT_FOUND)
            except Exception as exc:
                self._json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)

        def do_PUT(self) -> None:
            parsed = urlparse(self.path)
            if not self._require_auth() or not self._same_origin_for_mutation():
                return
            try:
                parts = parsed.path.split("/")
                task = update_task(state.get(parts[3]), parts[5], self._body())
                self._json(task)
            except Exception as exc:
                self._json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)

        def do_DELETE(self) -> None:
            parsed = urlparse(self.path)
            if not self._require_auth() or not self._same_origin_for_mutation():
                return
            try:
                parts = parsed.path.split("/")
                if len(parts) == 4 and parts[1:3] == ["api", "lists"]:
                    self._json({"closed": state.close_file(parts[3])})
                else:
                    ok = delete_task(state.get(parts[3]), parts[5])
                    self._json({"deleted": ok})
            except Exception as exc:
                self._json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)

        def log_message(self, fmt: str, *args) -> None:
            return

        def _body(self, default=None):
            length = int(self.headers.get("Content-Length", "0"))
            if not length:
                return {} if default is None else default
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def _json(self, payload, status=HTTPStatus.OK, cookies=None) -> None:
            data = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self._security_headers()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for cookie in cookies or []:
                self.send_header("Set-Cookie", cookie)
            self.end_headers()
            self.wfile.write(data)

        def _static(self, request_path: str) -> None:
            rel = "index.html" if request_path in ("", "/") else unquote(request_path).lstrip("/")
            target = (STATIC / rel).resolve()
            if not str(target).startswith(str(STATIC.resolve())) or not target.exists():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            data = target.read_bytes()
            self.send_response(HTTPStatus.OK)
            self._security_headers()
            self.send_header("Content-Type", mimetypes.guess_type(target)[0] or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _linked_file(self, request_path: str) -> None:
            target = state.paths.resolve_resource(request_path)
            filename = target.name.replace('"', "")
            self.send_response(HTTPStatus.OK)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Security-Policy", "sandbox; default-src 'none'")
            self.send_header("Content-Type", mimetypes.guess_type(target)[0] or "application/octet-stream")
            self.send_header("Content-Disposition", f'inline; filename="{filename}"')
            self.send_header("Content-Length", str(target.stat().st_size))
            self.end_headers()
            with target.open("rb") as linked_file:
                shutil.copyfileobj(linked_file, self.wfile)

        def _security_headers(self) -> None:
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")

        def _require_auth(self) -> bool:
            if self._username() is not None:
                return True
            self._json({"error": "Authentication required"}, HTTPStatus.UNAUTHORIZED)
            return False

        def _username(self) -> str | None:
            return state.sessions.username(self._session_token())

        def _session_token(self) -> str | None:
            cookie = self.headers.get("Cookie", "")
            for part in cookie.split(";"):
                name, _, value = part.strip().partition("=")
                if name == SESSION_COOKIE:
                    return value
            return None

        def _session_cookie(self, token: str) -> str:
            return f"{SESSION_COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/"

        def _expired_session_cookie(self) -> str:
            return f"{SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"

        def _same_origin_for_mutation(self) -> bool:
            origin = self.headers.get("Origin")
            if not origin:
                return True
            expected = f"http://{self.headers.get('Host', '')}"
            forwarded_proto = self.headers.get("X-Forwarded-Proto")
            if forwarded_proto:
                expected = f"{forwarded_proto}://{self.headers.get('Host', '')}"
            if hmac.compare_digest(origin, expected):
                return True
            self._json({"error": "Cross-origin request rejected"}, HTTPStatus.FORBIDDEN)
            return False

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="AbstractFork ToDoList (TDL), a portable web rewrite of AbstractSpoon ToDoList")
    parser.add_argument("--host", default=os.environ.get("TODOLIST_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("TODOLIST_PORT", "8765")))
    parser.add_argument("--settings", default=os.environ.get("TODOLIST_SETTINGS", str(PROJECT_ROOT / "todo_py.ini")))
    parser.add_argument("--data-dir", default=os.environ.get("TODOLIST_DATA_DIR", "/data"))
    parser.add_argument("--default-file", default=os.environ.get("TODOLIST_DEFAULT_FILE"))
    parser.add_argument("--no-sample", action="store_true", default=os.environ.get("TODOLIST_NO_SAMPLE", "").lower() in {"1", "true", "yes"})
    args = parser.parse_args()

    paths = PathPolicy(Path(args.data_dir))
    state = AppState(Path(args.settings), paths, args.default_file)
    if not args.no_sample:
        state.open_default()
    server = ThreadingHTTPServer((args.host, args.port), make_handler(state))
    print(f"AbstractFork ToDoList (TDL) web app running at http://{args.host}:{args.port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
