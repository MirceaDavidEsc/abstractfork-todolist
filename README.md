# AbstractFork ToDoList (TDL)

AbstractFork ToDoList (TDL) is a self-hosted, cross-platform web application for reading, editing, and saving AbstractSpoon ToDoList `.tdl` task-list files.

It is inspired by and forked from the excellent [AbstractSpoon ToDoList](https://github.com/abstractspoon/ToDoList_9.2) project. AbstractSpoon authored the original [Windows application](https://abstractspoon.com/) and the `.tdl` XML file structure that this project aims to preserve. This project exists to make the same kind of hierarchical task-list workflow usable from Linux, macOS, home servers, and browsers while keeping compatibility with existing `.tdl` files where practical.

## Why This Exists

AbstractSpoon ToDoList is a mature Windows desktop application with a rich XML-backed task model. AbstractFork ToDoList (TDL) keeps the file-based `.tdl` approach but reworks the runtime as:

- a Python backend using only the standard library,
- a static HTML, CSS, and JavaScript frontend,
- a browser-based interface that works across platforms,
- a Docker-friendly app that can run on a local machine or private server,
- a local/self-hosted workflow that does not require a cloud service.

The goal is compatibility and portability, not exact feature parity with the original Windows application or its plugin ecosystem.

## Features

- Open, edit, and save `.tdl` XML files.
- Preserve unknown XML attributes and child elements where practical.
- Hierarchical tasks with arbitrary nesting.
- Multiple open task lists in one browser session.
- Hierarchy, list, Kanban, burndown, and dependency graph views.
- Filters for text, priority, people, tags, dependencies, dates, status, task type, and completion date ranges.
- Priority column coloring from blue for low priority to red for high priority.
- Recurring task support using original-style recurrence metadata plus rewrite-specific fields.
- Completed-task archiving into a sibling archive `.tdl` file.
- Browser-safe configurable keyboard shortcuts.
- Website, custom-protocol, and arbitrary data-folder file links.
- Cookie-based sign-in and signed-in password changes.
- Data-folder confinement so the app can only browse/read/write `.tdl` files under the configured data directory.
- TDL XML preflight checks for unsupported XML declarations, executable-content patterns, duplicate task IDs, invalid priorities, and self-dependencies.
- Docker Compose deployment support.

## Security Model

This app is designed for local or trusted self-hosted use.

- Initial sign-in is `admin` / `admin`.
- Change the password immediately from the Password button after first sign-in.
- Passwords are stored in the settings INI as salted PBKDF2 hashes.
- The browser only sees data-root-relative paths, not absolute host paths.
- Browser-submitted paths must be relative paths inside `TODOLIST_DATA_DIR`.
- Only `.tdl` files can be opened, saved, or archived.
- Website and registered custom-protocol task links open in the browser. Arbitrary linked files under the configured data folder can be viewed or downloaded without launching commands on the server.
- API routes require an authenticated session except `/api/session` and `/api/login`.
- Mutating API requests are checked for same-origin access.

Do not expose this app directly to the public internet. Use HTTPS and a trusted reverse proxy if you need remote access.

## Run Locally

Requirements:

- Python 3.11 or newer.
- No Python package installation is required for normal use.

Create a local data folder, put your `.tdl` files there, and start the app:

```bash
mkdir -p data
TODOLIST_DATA_DIR="$PWD/data" TODOLIST_SETTINGS="$PWD/data/todo_py.ini" python3 run.py
```

Open:

```text
http://127.0.0.1:8765
```

Sign in with `admin` / `admin`, then change the password from the Password button.

By default, the app reopens the last remembered `.tdl` file. If there is no remembered file, it tries to open `Projects.tdl` inside `TODOLIST_DATA_DIR` when present.

Useful environment variables:

- `TODOLIST_HOST`: bind address, default `127.0.0.1`.
- `TODOLIST_PORT`: HTTP port, default `8765`.
- `TODOLIST_DATA_DIR`: mounted data folder the app is allowed to browse/read/write, default `/data`.
- `TODOLIST_SETTINGS`: settings INI path, default `todo_py.ini`.
- `TODOLIST_DEFAULT_FILE`: optional `.tdl` file inside `TODOLIST_DATA_DIR` to open on startup.
- `TODOLIST_NO_SAMPLE`: set to `1` to skip automatic default-file loading.

## Run With Docker

Build and run:

```bash
docker build -t abstractfork-tdl .
docker run -d \
  --name abstractfork-tdl \
  --restart unless-stopped \
  -p 127.0.0.1:8765:8765 \
  -e TODOLIST_HOST=0.0.0.0 \
  -e TODOLIST_DATA_DIR=/data \
  -e TODOLIST_SETTINGS=/data/todo_py.ini \
  -e TODOLIST_DEFAULT_FILE=Projects.tdl \
  -v "$PWD/data:/data" \
  abstractfork-tdl
```

Put your `.tdl` files in the mounted `data` folder, then open:

```text
http://127.0.0.1:8765
```

The Docker example publishes only on localhost. To make the app reachable from another machine, put it behind a trusted reverse proxy with HTTPS and authentication-aware routing.

## Compatibility Notes

AbstractFork ToDoList (TDL) reads and writes the original `TODOLIST` / `TASK` XML structure and uses ToDoList-compatible field names such as `TITLE`, `PRIORITY`, `PERSON`, `TAG`, `DEPENDS`, `FILEREFPATH`, `COMMENTS`, and the original date attributes.

Some advanced Windows-specific features are intentionally not ported:

- Windows DLL plugins.
- Rich-text comments editing.
- Lock enforcement.
- FTP/MySQL storage bridges.
- Word cloud, mind map, Gantt, calendar, and other original plugin views.
- Real-time multi-user collaborative editing.

Unknown XML is generally preserved so files can continue to interoperate with the original application as much as possible.

## Acknowledgments

AbstractSpoon ToDoList is the original work that made this project possible. AbstractFork ToDoList (TDL) is a separate cross-platform/self-hosted rewrite that uses the `.tdl` file structure for compatibility and continuity.
