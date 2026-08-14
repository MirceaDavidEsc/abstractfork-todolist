from __future__ import annotations

import copy
import os
import re
import shutil
import tempfile
import uuid
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any


ROOT = "TODOLIST"
TASK = "TASK"
LIST_CHILDREN = {
    "allocated_to": "PERSON",
    "tags": "TAG",
    "dependencies": "DEPENDS",
    "file_links": "FILEREFPATH",
}

FIELD_TO_ATTR = {
    "id": "ID",
    "name": "TITLE",
    "priority": "PRIORITY",
    "project": "PROJECT",
    "allocated_by": "ALLOCATEDBY",
    "creation_date": "CREATIONDATESTRING",
    "start_date": "STARTDATESTRING",
    "completion_date": "DONEDATESTRING",
    "due_date": "DUEDATESTRING",
}
DATE_FIELDS = {
    "creation_date": ("CREATIONDATESTRING", "CREATIONDATE"),
    "start_date": ("STARTDATESTRING", "STARTDATE"),
    "completion_date": ("DONEDATESTRING", "DONEDATE"),
    "due_date": ("DUEDATESTRING", "DUEDATE"),
}

OLE_EPOCH = datetime(1899, 12, 30)
MAX_TDL_BYTES = 25 * 1024 * 1024
DANGEROUS_XML_PATTERNS = (
    re.compile(rb"<!DOCTYPE", re.IGNORECASE),
    re.compile(rb"<!ENTITY", re.IGNORECASE),
    re.compile(rb"<\?(?!xml\b)", re.IGNORECASE),
)
DANGEROUS_TAGS = {"SCRIPT", "IFRAME", "OBJECT", "EMBED", "APPLET", "LINK", "META"}
DANGEROUS_URI_SCHEMES = ("javascript:", "data:", "vbscript:")


@dataclass
class TaskList:
    path: Path | None
    tree: ET.ElementTree
    encoding: str = "utf-16"

    @property
    def root(self) -> ET.Element:
        return self.tree.getroot()


def _detect_encoding(path: Path) -> str:
    with path.open("rb") as handle:
        prefix = handle.read(4)
    if prefix.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    if prefix.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    return "utf-8"


def load_tasklist(path: str | os.PathLike[str]) -> TaskList:
    task_path = Path(path).expanduser().resolve()
    if task_path.suffix.lower() != ".tdl":
        raise ValueError("Only .tdl files can be opened")
    _preflight_xml(task_path)
    encoding = _detect_encoding(task_path)
    tree = ET.parse(task_path)
    if tree.getroot().tag != ROOT:
        raise ValueError("The selected file is not a ToDoList .tdl file")
    validate_tasklist_tree(tree)
    return TaskList(task_path, tree, encoding)


def create_tasklist(project_name: str = "Untitled") -> TaskList:
    root = ET.Element(
        ROOT,
        {
            "PROJECTNAME": project_name,
            "NEXTUNIQUEID": "1",
            "APPVER": "Python rewrite",
            "FILEFORMAT": "12",
        },
    )
    return TaskList(None, ET.ElementTree(root), "utf-16")


def save_tasklist(tasklist: TaskList, path: str | os.PathLike[str] | None = None) -> Path:
    target = Path(path).expanduser().resolve() if path else tasklist.path
    if target is None:
        raise ValueError("No output path supplied")
    if target.suffix.lower() != ".tdl":
        raise ValueError("Only .tdl files can be saved")
    tasklist.root.set("FILENAME", target.name)
    tasklist.root.set("LASTMODSTRING", _display_datetime(datetime.now()))
    tasklist.root.set("LASTMOD", _to_ole_date(datetime.now()))
    _strip_all_derived_tags(tasklist.root)
    _normalize_python_recurrences(tasklist.root)
    _refresh_all_positions(tasklist.root)
    validate_tasklist_tree(tasklist.tree)
    target.parent.mkdir(parents=True, exist_ok=True)

    fd, tmp_name = tempfile.mkstemp(prefix=target.name, suffix=".tmp", dir=target.parent)
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        tasklist.tree.write(tmp_path, encoding=tasklist.encoding, xml_declaration=True)
        shutil.move(str(tmp_path), str(target))
    finally:
        if tmp_path.exists():
            tmp_path.unlink()
    tasklist.path = target
    return target


def default_archive_path(tasklist: TaskList) -> Path:
    if tasklist.path is None:
        return Path("archive.tdl").resolve()
    return tasklist.path.with_name(f"{tasklist.path.stem}_archive{tasklist.path.suffix or '.tdl'}")


def serialize_tasklist(tasklist: TaskList, list_id: str) -> dict[str, Any]:
    tasks = [_serialize_task(child, None, 0) for child in tasklist.root if child.tag == TASK]
    return {
        "id": list_id,
        "path": tasklist.path.name if tasklist.path else None,
        "project_name": tasklist.root.attrib.get("PROJECTNAME", "Untitled"),
        "next_unique_id": int(tasklist.root.attrib.get("NEXTUNIQUEID", "1") or 1),
        "tasks": tasks,
        "stats": _stats(tasks),
    }


def validate_tasklist_tree(tree: ET.ElementTree) -> None:
    root = tree.getroot()
    if root.tag != ROOT:
        raise ValueError("The selected file is not a ToDoList .tdl file")
    _reject_dangerous_xml_nodes(root)
    seen: set[str] = set()
    max_id = 0
    for task in root.iter(TASK):
        task_id = task.attrib.get("ID", "").strip()
        if not task_id or not task_id.isdigit() or int(task_id) <= 0:
            raise ValueError("TDL consistency check failed: every task must have a positive numeric ID")
        if task_id in seen:
            raise ValueError("TDL consistency check failed: duplicate task ID found")
        seen.add(task_id)
        max_id = max(max_id, int(task_id))
        priority = task.attrib.get("PRIORITY")
        if priority not in (None, ""):
            parsed_priority = _maybe_int(priority)
            if parsed_priority is None or parsed_priority < 0 or parsed_priority > 10:
                raise ValueError("TDL consistency check failed: task priority must be between 0 and 10")
        for dependency in _child_values(task, "DEPENDS"):
            dep_id = re.search(r"\d+", dependency)
            if dep_id and dep_id.group(0) == task_id:
                raise ValueError("TDL consistency check failed: a task cannot depend on itself")
    next_id = root.attrib.get("NEXTUNIQUEID", "1")
    if next_id and (not next_id.isdigit() or int(next_id) <= max_id):
        root.set("NEXTUNIQUEID", str(max_id + 1))


def _preflight_xml(path: Path) -> None:
    size = path.stat().st_size
    if size > MAX_TDL_BYTES:
        raise ValueError("TDL file is too large")
    data = path.read_bytes()
    if any(pattern.search(data) for pattern in DANGEROUS_XML_PATTERNS):
        raise ValueError("TDL file contains unsupported XML declarations")
    for encoding in ("utf-8-sig", "utf-16"):
        try:
            text = data.decode(encoding)
        except UnicodeError:
            continue
        if re.search(r"<!DOCTYPE|<!ENTITY", text, re.IGNORECASE) or re.search(r"<\?(?!xml\b)", text, re.IGNORECASE):
            raise ValueError("TDL file contains unsupported XML declarations")
        break
    if b"\x00" in data[:4]:
        return
    if any(byte < 9 or byte in (11, 12) or 13 < byte < 32 for byte in data):
        raise ValueError("TDL file contains invalid control characters")


def _reject_dangerous_xml_nodes(root: ET.Element) -> None:
    for element in root.iter():
        tag = _local_name(element.tag).upper()
        if tag in DANGEROUS_TAGS:
            raise ValueError("TDL file contains unsupported executable XML content")
        for name, value in element.attrib.items():
            attr = _local_name(name).lower()
            text = str(value).strip().lower()
            if attr.startswith("on") or text.startswith(DANGEROUS_URI_SCHEMES):
                raise ValueError("TDL file contains unsupported executable XML content")
        text = (element.text or "").strip().lower()
        if tag in {"FILEREFPATH", "COMMENTS"} and text.startswith(DANGEROUS_URI_SCHEMES):
            raise ValueError("TDL file contains unsupported executable XML content")


def _local_name(name: str) -> str:
    return name.rsplit("}", 1)[-1] if "}" in name else name


def flatten_tasks(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []

    def visit(items: list[dict[str, Any]]) -> None:
        for item in items:
            copy_item = dict(item)
            copy_item.pop("children", None)
            rows.append(copy_item)
            visit(item["children"])

    visit(tasks)
    return rows


def add_task(tasklist: TaskList, payload: dict[str, Any]) -> dict[str, Any]:
    after_id = payload.get("after_id")
    if after_id:
        container = _find_parent(tasklist.root, str(after_id))
        if container is None:
            raise KeyError(after_id)
        parent = container if container.tag == TASK else None
    else:
        parent = _find_task(tasklist.root, payload.get("parent_id"))
        container = parent if parent is not None else tasklist.root
    task_id = str(_next_id(tasklist.root))
    created_at = datetime.now()
    task = ET.Element(TASK, {"ID": task_id, "TITLE": payload.get("name", "New task"), "PRIORITY": "5"})
    task.set("CREATIONDATESTRING", _display_datetime(created_at))
    task.set("CREATIONDATE", _to_ole_date(created_at))
    _set_date(task, "start_date", created_at.date())
    _apply_task_payload(task, payload)
    if after_id:
        children = list(container)
        insert_at = next(index for index, child in enumerate(children) if child.tag == TASK and child.attrib.get("ID") == str(after_id)) + 1
        container.insert(insert_at, task)
    else:
        container.append(task)
    _refresh_positions(container)
    return _serialize_task(task, parent.attrib.get("ID") if parent is not None else None, _depth(tasklist.root, task))


def update_task(tasklist: TaskList, task_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    task = _find_task(tasklist.root, task_id)
    if task is None:
        raise KeyError(task_id)
    _apply_task_payload(task, payload)
    task.set("LASTMODSTRING", _display_datetime(datetime.now()))
    task.set("LASTMOD", _to_ole_date(datetime.now()))
    return _serialize_task(task, _parent_id(tasklist.root, task), _depth(tasklist.root, task))


def complete_task(tasklist: TaskList, task_id: str, completed_on: str | None = None) -> dict[str, Any]:
    task = _find_task(tasklist.root, task_id)
    if task is None:
        raise KeyError(task_id)
    completed_at = _parse_datetime(completed_on) or datetime.now()
    completed = completed_at.date()
    _set_date(task, "completion_date", completed_at)
    task.set("PERCENTDONE", "100")
    task.set("LASTMODSTRING", _display_datetime(datetime.now()))
    task.set("LASTMOD", _to_ole_date(datetime.now()))
    _strip_derived_tags(task)

    next_task = None
    recurrence = _recurrence_data(task)
    if recurrence["enabled"]:
        next_task = _create_next_recurring_task(tasklist, task, recurrence, completed)

    return {
        "completed": _serialize_task(task, _parent_id(tasklist.root, task), _depth(tasklist.root, task)),
        "next": _serialize_task(next_task, _parent_id(tasklist.root, next_task), _depth(tasklist.root, next_task)) if next_task is not None else None,
    }


def archive_completed(tasklist: TaskList, archive_path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
    target = Path(archive_path).expanduser().resolve() if archive_path else default_archive_path(tasklist)
    archive = load_tasklist(target) if target.exists() else create_tasklist(f"{tasklist.root.attrib.get('PROJECTNAME', 'Tasks')} Archive")
    archived = 0

    def visit(parent: ET.Element, ancestor_titles: list[str], parent_id: str | None) -> None:
        nonlocal archived
        for child in list(parent):
            if child.tag != TASK:
                continue
            if _task_is_done(child):
                parent.remove(child)
                archived_task = copy.deepcopy(child)
                _set_archive_hierarchy(archived_task, ancestor_titles, parent_id)
                archive.root.append(archived_task)
                archived += 1
            else:
                visit(
                    child,
                    [*ancestor_titles, child.attrib.get("TITLE", "")],
                    child.attrib.get("ID"),
                )
        _refresh_positions(parent)

    visit(tasklist.root, [], None)
    _refresh_positions(archive.root)
    if archived:
        save_tasklist(archive, target)
    return {"archived": archived, "archive_path": str(target)}


def delete_task(tasklist: TaskList, task_id: str) -> bool:
    parent = _find_parent(tasklist.root, task_id)
    if parent is None:
        return False
    for child in list(parent):
        if child.tag == TASK and child.attrib.get("ID") == str(task_id):
            parent.remove(child)
            _refresh_positions(parent)
            return True
    return False


def move_task(tasklist: TaskList, task_id: str, new_parent_id: str | None) -> dict[str, Any]:
    old_parent = _find_parent(tasklist.root, task_id)
    task = _find_task(tasklist.root, task_id)
    if old_parent is None or task is None:
        raise KeyError(task_id)
    if str(task_id) == str(new_parent_id):
        raise ValueError("Cannot move a task under itself")
    new_parent = _find_task(tasklist.root, new_parent_id) if new_parent_id else tasklist.root
    if new_parent is None or _contains_task(task, new_parent.attrib.get("ID", "")):
        raise ValueError("Invalid target parent")
    old_parent.remove(task)
    new_parent.append(task)
    _refresh_positions(old_parent)
    _refresh_positions(new_parent)
    return _serialize_task(task, _parent_id(tasklist.root, task), _depth(tasklist.root, task))


def clone_tree(tasklist: TaskList) -> ET.Element:
    return copy.deepcopy(tasklist.root)


def _serialize_task(task: ET.Element, parent_id: str | None, depth: int) -> dict[str, Any]:
    _strip_derived_tags(task)
    is_parent = any(child.tag == TASK for child in task)
    data: dict[str, Any] = {
        "id": task.attrib.get("ID", ""),
        "parent_id": parent_id,
        "depth": depth,
        "name": task.attrib.get("TITLE", ""),
        "priority": _maybe_int(task.attrib.get("PRIORITY", "")),
        "project": task.attrib.get("PROJECT", ""),
        "allocated_by": task.attrib.get("ALLOCATEDBY", ""),
        "creation_date": _date_value(task, "CREATIONDATESTRING", "CREATIONDATE"),
        "start_date": _date_value(task, "STARTDATESTRING", "STARTDATE"),
        "completion_date": _date_value(task, "DONEDATESTRING", "DONEDATE"),
        "due_date": _date_value(task, "DUEDATESTRING", "DUEDATE"),
        "allocated_to": _child_values(task, "PERSON"),
        "tags": _child_values(task, "TAG"),
        "dependencies": _child_values(task, "DEPENDS"),
        "file_links": _child_values(task, "FILEREFPATH"),
        "comments": _first_child_text(task, "COMMENTS"),
        "recurring": _recurrence_data(task),
        "is_parent": is_parent,
        "is_leaf": not is_parent,
        "children": [],
    }
    data["is_done"] = _task_is_done(task)
    data["is_overdue"] = _is_overdue(data.get("due_date"), data["is_done"])
    data["children"] = [_serialize_task(child, data["id"], depth + 1) for child in task if child.tag == TASK]
    return data


def _apply_task_payload(task: ET.Element, payload: dict[str, Any]) -> None:
    for field, attr in FIELD_TO_ATTR.items():
        if field in payload and field != "id":
            value = payload[field]
            if field in DATE_FIELDS:
                _set_date(task, field, value)
            elif value is None or value == "":
                task.attrib.pop(attr, None)
            else:
                task.set(attr, str(value))
    if "completion_date" in payload:
        if task.attrib.get("DONEDATESTRING") or task.attrib.get("DONEDATE"):
            task.set("PERCENTDONE", "100")
        else:
            task.attrib.pop("PERCENTDONE", None)
    for field, tag in LIST_CHILDREN.items():
        if field in payload:
            _set_child_values(task, tag, payload[field])
    if "comments" in payload:
        comments = _first_child(task, "COMMENTS")
        if payload["comments"]:
            if comments is None:
                comments = ET.SubElement(task, "COMMENTS")
            comments.text = str(payload["comments"])
        elif comments is not None:
            task.remove(comments)
    if "recurring" in payload:
        _set_recurrence_data(task, payload["recurring"])
    _strip_derived_tags(task)


def _recurrence_data(task: ET.Element) -> dict[str, Any]:
    recurrence = _first_child(task, "RECURRENCE")
    if recurrence is None:
        return {"enabled": False, "interval_days": 7, "base": "due"}
    native_daily_interval = recurrence.attrib.get("RECURSPECIFIC1") if recurrence.attrib.get("RECURFREQ") == "1" else None
    interval = _maybe_int(recurrence.attrib.get("PY_INTERVAL_DAYS") or recurrence.attrib.get("INTERVALDAYS") or native_daily_interval)
    return {
        "enabled": True,
        "interval_days": interval if interval and interval > 0 else 7,
        "base": recurrence.attrib.get("PY_BASE", "completion" if recurrence.attrib.get("RECURFROM") == "0" else "due"),
        "label": recurrence.text or "",
    }


def _set_recurrence_data(task: ET.Element, payload: dict[str, Any] | bool) -> None:
    enabled = bool(payload) if isinstance(payload, bool) else bool(payload.get("enabled"))
    recurrence = _first_child(task, "RECURRENCE")
    if not enabled:
        if recurrence is not None:
            task.remove(recurrence)
        return
    if not isinstance(payload, dict):
        payload = {}
    interval = max(1, int(payload.get("interval_days") or 7))
    base = "completion" if payload.get("base") == "completion" else "due"
    if recurrence is None:
        recurrence = ET.Element("RECURRENCE")
        task.insert(0, recurrence)
    recurrence.attrib.update(
        {
            # ToDoList 9.2: 1 = every N days, 1 = create a new task,
            # and RECURFROM 0/1 = completion/due date respectively.
            "RECURFREQ": "1",
            "RECURSPECIFIC1": str(interval),
            "RECURSPECIFIC2": "0",
            "RECURREUSE": "1",
            "RECURFROM": "0" if base == "completion" else "1",
            "RECURNUM": "-1",
            "RECURREMAINING": "-1",
            "RECURPRESERVECOMMENTS": "1",
            "PY_INTERVAL_DAYS": str(interval),
            "PY_BASE": base,
        }
    )
    recurrence.text = f"Every {interval} day{'s' if interval != 1 else ''} from {base}"


def _create_next_recurring_task(tasklist: TaskList, task: ET.Element, recurrence: dict[str, Any], completed: date) -> ET.Element:
    parent = _find_parent(tasklist.root, task.attrib.get("ID", ""))
    if parent is None:
        parent = tasklist.root
    next_task = copy.deepcopy(task)
    next_task.set("ID", str(_next_id(tasklist.root)))
    next_task.attrib.pop("PERCENTDONE", None)
    for attr in ("DONEDATE", "DONEDATESTRING"):
        next_task.attrib.pop(attr, None)
    interval = int(recurrence["interval_days"])
    current_due = _parse_date(_date_value(task, "DUEDATESTRING", "DUEDATE"))
    base = completed if recurrence["base"] == "completion" else (current_due or completed)
    next_due = base + timedelta(days=interval)
    _set_date(next_task, "due_date", next_due)
    if task.attrib.get("STARTDATESTRING") or task.attrib.get("STARTDATE"):
        _set_date(next_task, "start_date", next_due)
    _strip_derived_tags(next_task)
    parent.append(next_task)
    _refresh_positions(parent)
    return next_task


def _normalize_python_recurrences(root: ET.Element) -> None:
    """Keep Python recurrence extensions aligned with ToDoList's native schema."""
    for task in root.iter(TASK):
        recurrence = _first_child(task, "RECURRENCE")
        if recurrence is None or not ({"PY_INTERVAL_DAYS", "PY_BASE"} & recurrence.attrib.keys()):
            continue
        interval = max(1, _maybe_int(recurrence.attrib.get("PY_INTERVAL_DAYS")) or 7)
        base = "completion" if recurrence.attrib.get("PY_BASE") == "completion" else "due"
        recurrence.attrib.update(
            {
                "RECURFREQ": "1",
                "RECURSPECIFIC1": str(interval),
                "RECURSPECIFIC2": "0",
                "RECURREUSE": "1",
                "RECURFROM": "0" if base == "completion" else "1",
            }
        )


def _child_values(task: ET.Element, tag: str) -> list[str]:
    return [(child.text or "").strip() for child in task if child.tag == tag and (child.text or "").strip()]


def _set_child_values(task: ET.Element, tag: str, values: Any) -> None:
    if isinstance(values, str):
        values = [part.strip() for part in values.split(",")]
    clean_values = [str(value).strip() for value in values or [] if str(value).strip()]
    for child in list(task):
        if child.tag == tag:
            task.remove(child)
    insert_at = len([child for child in task if child.tag == TASK])
    for value in clean_values:
        child = ET.Element(tag)
        child.text = value
        task.insert(insert_at, child)
        insert_at += 1


def _find_task(root: ET.Element, task_id: Any) -> ET.Element | None:
    if not task_id:
        return None
    for task in root.iter(TASK):
        if task.attrib.get("ID") == str(task_id):
            return task
    return None


def _find_parent(root: ET.Element, task_id: str) -> ET.Element | None:
    for parent in root.iter():
        for child in parent:
            if child.tag == TASK and child.attrib.get("ID") == str(task_id):
                return parent
    return None


def _parent_id(root: ET.Element, task: ET.Element) -> str | None:
    parent = _find_parent(root, task.attrib.get("ID", ""))
    if parent is not None and parent.tag == TASK:
        return parent.attrib.get("ID")
    return None


def _depth(root: ET.Element, task: ET.Element) -> int:
    depth = 0
    parent = _find_parent(root, task.attrib.get("ID", ""))
    while parent is not None and parent.tag == TASK:
        depth += 1
        parent = _find_parent(root, parent.attrib.get("ID", ""))
    return depth


def _contains_task(task: ET.Element, task_id: str) -> bool:
    return any(child.attrib.get("ID") == task_id for child in task.iter(TASK))


def _next_id(root: ET.Element) -> int:
    existing = [int(task.attrib.get("ID", "0") or 0) for task in root.iter(TASK) if task.attrib.get("ID", "0").isdigit()]
    next_id = int(root.attrib.get("NEXTUNIQUEID", "1") or 1)
    if existing and next_id <= max(existing):
        next_id = max(existing) + 1
    root.set("NEXTUNIQUEID", str(next_id + 1))
    return next_id


def _task_is_done(task: ET.Element) -> bool:
    percent_done = _maybe_int(task.attrib.get("PERCENTDONE", "0")) or 0
    status = task.attrib.get("STATUS", "").strip().lower()
    return percent_done >= 100 or status == "done" or bool(task.attrib.get("DONEDATESTRING") or task.attrib.get("DONEDATE"))


STATUS_TAGS = {"Done", "Overdue", "Active", "Backlog"}
STRUCTURE_TAGS = {"Parent", "Leaf"}
DERIVED_TAGS = STATUS_TAGS | STRUCTURE_TAGS


def _strip_all_derived_tags(root: ET.Element) -> None:
    for task in root.iter(TASK):
        _strip_derived_tags(task)


def _strip_derived_tags(task: ET.Element) -> None:
    tags = [tag for tag in _child_values(task, "TAG") if tag not in DERIVED_TAGS]
    _set_child_values(task, "TAG", tags)


def _set_archive_hierarchy(
    task: ET.Element,
    ancestor_titles: list[str],
    parent_id: str | None,
) -> None:
    """Store an archived task's original parent ID and title ancestry."""
    if parent_id:
        task.set("PARENTID", parent_id)
    else:
        task.attrib.pop("PARENTID", None)

    existing_tags = [
        tag
        for tag in _child_values(task, "TAG")
        if not tag.startswith(("parent_ultimate:", "parent_path:"))
    ]
    titles = [title for title in ancestor_titles if title]
    if titles:
        existing_tags.extend(
            [
                f"parent_ultimate:{titles[0]}",
                f"parent_path:{'/'.join(titles)}",
            ]
        )
    _set_child_values(task, "TAG", existing_tags)

    child_ancestors = [*ancestor_titles, task.attrib.get("TITLE", "")]
    for child in task:
        if child.tag == TASK:
            _set_archive_hierarchy(child, child_ancestors, task.attrib.get("ID"))


def _refresh_positions(parent: ET.Element) -> None:
    tasks = [child for child in parent if child.tag == TASK]
    for index, task in enumerate(tasks):
        task.set("POS", str(index))
        task.set("POSSTRING", str(index + 1))


def _refresh_all_positions(root: ET.Element) -> None:
    for parent in root.iter():
        _refresh_positions(parent)


def _first_child(task: ET.Element, tag: str) -> ET.Element | None:
    for child in task:
        if child.tag == tag:
            return child
    return None


def _first_child_text(task: ET.Element, tag: str) -> str:
    child = _first_child(task, tag)
    return child.text or "" if child is not None else ""


def _maybe_int(value: str | None) -> int | None:
    try:
        return int(value) if value not in (None, "") else None
    except ValueError:
        return None


def _date_value(task: ET.Element, string_attr: str, ole_attr: str) -> str:
    if task.attrib.get(string_attr):
        return task.attrib[string_attr]
    if task.attrib.get(ole_attr):
        try:
            return _from_ole_date(float(task.attrib[ole_attr])).strftime("%Y-%m-%d")
        except ValueError:
            return task.attrib[ole_attr]
    return ""


def _set_date(task: ET.Element, field: str, value: Any) -> None:
    string_attr, ole_attr = DATE_FIELDS[field]
    parsed = _parse_datetime(value)
    if value is None or value == "":
        task.attrib.pop(string_attr, None)
        task.attrib.pop(ole_attr, None)
        return
    task.set(string_attr, _display_tdl_date(parsed) if parsed else str(value))
    if parsed:
        task.set(ole_attr, _to_ole_date(parsed))


def _parse_date(value: Any) -> date | None:
    parsed = _parse_datetime(value)
    return parsed.date() if parsed else None


def _parse_datetime(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value
    if isinstance(value, date):
        return datetime.combine(value, datetime.min.time())
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%m/%d/%Y %I:%M %p", "%m/%d/%y %I:%M %p"):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue
    try:
        return _from_ole_date(float(text))
    except ValueError:
        return None


def _display_date(value: date) -> str:
    return value.strftime("%m/%d/%Y").lstrip("0").replace("/0", "/")


def _display_tdl_date(value: datetime) -> str:
    if value.time() == datetime.min.time():
        return _display_date(value.date())
    return _display_datetime(value)


def _from_ole_date(value: float) -> datetime:
    return OLE_EPOCH + timedelta(days=value)


def _to_ole_date(value: datetime) -> str:
    delta = value - OLE_EPOCH
    return f"{delta.days + delta.seconds / 86400 + delta.microseconds / 86400000000:.8f}"


def _display_datetime(value: datetime) -> str:
    return value.strftime("%m/%d/%Y %I:%M %p").lstrip("0").replace("/0", "/")


def _is_overdue(value: str | None, is_done: bool) -> bool:
    if not value or is_done:
        return False
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y"):
        try:
            return datetime.strptime(value.split()[0], fmt).date() < datetime.now().date()
        except ValueError:
            continue
    return False


def _stats(tasks: list[dict[str, Any]]) -> dict[str, int]:
    flat = flatten_tasks(tasks)
    return {
        "total": len(flat),
        "done": sum(1 for task in flat if task["is_done"]),
        "overdue": sum(1 for task in flat if task["is_overdue"]),
        "open": sum(1 for task in flat if not task["is_done"]),
    }


def new_list_id() -> str:
    return uuid.uuid4().hex[:12]
