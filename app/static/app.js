const state = {
  lists: [],
  activeId: null,
  selectedId: null,
  selectedIds: new Set(),
  selectionAnchorId: null,
  formSnapshot: null,
  view: "tree",
  collapsed: new Set(),
  sort: { key: "pos", direction: "asc" },
  shortcuts: {},
  dirty: new Set(),
  ignoredExternalVersions: new Map(),
  checkingFiles: false,
  filterSelections: {
    person: new Set(),
    tag: new Set(),
  },
  filterDraft: null,
  movingTaskId: null,
  suppressTaskClick: false,
  authenticated: false,
};

const $ = (id) => document.getElementById(id);
const filters = ["filterText", "filterPriorityMode", "filterPriorityValue", "filterDependencyState", "filterStartDate", "filterDueDate", "filterCompletionFrom", "filterCompletionTo", "filterStatus", "filterTaskType"];
const views = ["tree", "list", "kanban", "burndown", "graph"];
const shortcutStorageKey = "todo.shortcuts.v4";
const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform || navigator.platform || "");
const defaultShortcuts = {
  newList: { label: "New task list", keys: "Alt+Shift+L" },
  open: { label: "Open task list", keys: "Alt+Shift+O" },
  save: { label: "Save task list", keys: "Alt+Shift+S" },
  addTask: { label: "Add task", keys: "Alt+Shift+N" },
  addSubtask: { label: "Add subtask", keys: "Alt+Shift+B" },
  archive: { label: "Archive completed tasks", keys: "Alt+Shift+R" },
  complete: { label: "Complete selected task", keys: "Alt+Shift+C" },
  deleteTask: { label: "Delete selected task", keys: "Alt+Shift+D" },
  selectPrevious: { label: "Select task above", keys: "Alt+Shift+ArrowUp" },
  selectNext: { label: "Select task below", keys: "Alt+Shift+ArrowDown" },
  collapseAll: { label: "Collapse all parent tasks", keys: "Alt+Shift+[" },
  expandAll: { label: "Expand all parent tasks", keys: "Alt+Shift+]" },
  outdentTask: { label: "Unnest selected task", keys: "Alt+Shift+ArrowLeft" },
  indentTask: { label: "Nest selected task under task above", keys: "Alt+Shift+ArrowRight" },
  increasePriority: { label: "Increase selected task priority", keys: "Alt+Shift+=" },
  decreasePriority: { label: "Decrease selected task priority", keys: "Alt+Shift+-" },
};
const columns = [
  { key: "id", label: "ID", type: "number" },
  { key: "name", label: "Name", type: "text" },
  { key: "priority", label: "Priority", type: "number" },
  { key: "allocated_to", label: "Allocated", type: "list" },
  { key: "tags", label: "Tags", type: "list" },
  { key: "start_date", label: "Start", type: "date" },
  { key: "due_date", label: "Due", type: "date" },
  { key: "completion_date", label: "Done", type: "date" },
  { key: "file_links", label: "File Links", type: "list" },
];
const detailDateFields = new Set(["due_date", "start_date", "completion_date", "creation_date"]);
const compactLayout = window.matchMedia("(max-width: 980px)");
const coarsePointer = window.matchMedia("(pointer: coarse)");

function isCompactLayout() {
  return compactLayout.matches;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== "/api/session" && path !== "/api/login") {
    state.authenticated = false;
    showLogin();
  }
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

async function checkSession() {
  const session = await api("/api/session");
  state.authenticated = Boolean(session.authenticated);
  return state.authenticated;
}

function showLogin(message = "") {
  $("loginError").textContent = message;
  $("loginPassword").value = "";
  if (!$("loginDialog").open) $("loginDialog").showModal();
  requestAnimationFrame(() => $("loginPassword").focus());
}

function hideLogin() {
  if ($("loginDialog").open) $("loginDialog").close();
}

async function signIn(username, password) {
  const session = await api("/api/login", { method: "POST", body: { username, password } });
  state.authenticated = Boolean(session.authenticated);
  hideLogin();
  await loadApp();
}

async function signOut() {
  await api("/api/logout", { method: "POST", body: {} });
  state.authenticated = false;
  state.lists = [];
  state.activeId = null;
  clearSelection();
  fillForm(null);
  render();
  showLogin();
}

async function loadApp() {
  await loadSettings();
  await refresh();
  await checkExternalFiles();
}

function activeList() {
  return state.lists.find((list) => list.id === state.activeId);
}

function isValidView(view) {
  return views.includes(view);
}

async function persistSettings(values) {
  try {
    await api("/api/settings", { method: "POST", body: values });
  } catch (error) {
    console.warn("Settings update failed", error);
  }
}

function rememberActiveFile() {
  return;
}

async function loadSettings() {
  const settings = await api("/api/settings");
  if (isValidView(settings.view)) state.view = settings.view;
  updateViewTabs();
}

function setView(view, options = {}) {
  if (!isValidView(view)) return;
  state.view = view;
  updateViewTabs();
  render();
  if (options.persist !== false) persistSettings({ view });
}

function updateViewTabs() {
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.view);
  });
}

function flatTasks(tasks = activeList()?.tasks || []) {
  const rows = [];
  const visit = (items) => {
    for (const item of items) {
      rows.push(item);
      visit(item.children || []);
    }
  };
  visit(tasks);
  return rows;
}

function filterTask(task) {
  const text = $("filterText").value.toLowerCase();
  const priorityMode = $("filterPriorityMode").value;
  const priorityValue = Number($("filterPriorityValue").value);
  const dependencyState = $("filterDependencyState").value;
  const startDate = $("filterStartDate").value;
  const dueDate = $("filterDueDate").value;
  const completionFrom = $("filterCompletionFrom").value;
  const completionTo = $("filterCompletionTo").value;
  const status = $("filterStatus").value;
  const taskType = $("filterTaskType").value;
  if (text && ![task.name, task.comments].some((v) => (v || "").toLowerCase().includes(text))) return false;
  if (!priorityMatches(task.priority, priorityMode, priorityValue)) return false;
  if (state.filterSelections.person.size && !hasAnySelected(task.allocated_to || [], state.filterSelections.person)) return false;
  if (state.filterSelections.tag.size && !hasAnySelected(task.tags || [], state.filterSelections.tag)) return false;
  if (!dependencyStateMatches(task, dependencyState)) return false;
  if (!dateMatches(task.start_date, startDate)) return false;
  if (!dateMatches(task.due_date, dueDate)) return false;
  if (!dateRangeMatches(task.completion_date, completionFrom, completionTo)) return false;
  if (status && taskBucket(task).toLowerCase() !== status.toLowerCase()) return false;
  if (taskType === "parent" && !task.is_parent) return false;
  if (taskType === "leaf" && !task.is_leaf) return false;
  return true;
}

function priorityMatches(priority, mode, target) {
  if (!mode) return true;
  const value = Number(priority);
  if (!Number.isFinite(value)) return false;
  if (mode === "at_least") return value >= target;
  if (mode === "exactly") return value === target;
  if (mode === "at_most") return value <= target;
  return true;
}

function hasAnySelected(values, selected) {
  const normalized = new Set(values.map((value) => String(value).toLowerCase()));
  return [...selected].some((value) => normalized.has(String(value).toLowerCase()));
}

function dependencyStateMatches(task, mode) {
  if (!mode) return true;
  const hasOpen = hasOpenDependency(task);
  if (mode === "has_open") return hasOpen;
  if (mode === "none_open") return !hasOpen;
  return true;
}

function hasOpenDependency(task) {
  const tasksById = new Map(flatTasks().map((item) => [String(item.id), item]));
  return (task.dependencies || []).some((dependency) => {
    const id = String(dependency).match(/\d+/)?.[0];
    const referenced = id ? tasksById.get(id) : null;
    return referenced ? !referenced.is_done : false;
  });
}

function dateMatches(value, mode) {
  if (!mode) return true;
  const parsed = taskDate(value);
  if (mode === "none") return !parsed;
  if (!parsed) return false;
  const today = startOfToday();
  const time = parsed.getTime();
  if (mode === "now") return time <= today.getTime();
  const horizon = new Date(today);
  horizon.setDate(horizon.getDate() + Number(mode));
  return time >= today.getTime() && time <= horizon.getTime();
}

function dateRangeMatches(value, fromValue, toValue) {
  if (!fromValue && !toValue) return true;
  const parsed = taskDate(value);
  if (!parsed) return false;
  const time = parsed.getTime();
  const from = fromValue ? taskDate(fromValue) : null;
  const to = toValue ? taskDate(toValue) : null;
  if (from && time < from.getTime()) return false;
  if (to && time > to.getTime()) return false;
  return true;
}

function taskDate(value) {
  if (!value) return null;
  const isoDate = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoDate) return startOfDay(new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3])));
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) return startOfDay(new Date(parsed));
  const display = parseDisplayDate(value);
  return display ? startOfDay(new Date(display)) : null;
}

function startOfToday() {
  return startOfDay(new Date());
}

function startOfDay(value) {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate());
}

function visibleTree(tasks) {
  return tasks
    .map((task) => ({ ...task, children: visibleTree(task.children || []) }))
    .filter((task) => filterTask(task) || task.children.length);
}

function sortedTree(tasks) {
  return sortTasks(tasks).map((task) => ({ ...task, children: sortedTree(task.children || []) }));
}

function sortTasks(tasks) {
  const column = columns.find((item) => item.key === state.sort.key);
  if (!column) return [...tasks];
  const direction = state.sort.direction === "asc" ? 1 : -1;
  return [...tasks].sort((left, right) => compareTasks(left, right, column) * direction);
}

function compareTasks(left, right, column) {
  const leftValue = sortValue(left, column);
  const rightValue = sortValue(right, column);
  if (leftValue === rightValue) return (Number(left.id) || 0) - (Number(right.id) || 0);
  if (leftValue === "" || leftValue === null || Number.isNaN(leftValue)) return 1;
  if (rightValue === "" || rightValue === null || Number.isNaN(rightValue)) return -1;
  return leftValue > rightValue ? 1 : -1;
}

function sortValue(task, column) {
  const value = task[column.key];
  if (column.type === "number") return value === null || value === undefined || value === "" ? null : Number(value);
  if (column.type === "list") return (value || []).join(", ").toLowerCase();
  if (column.type === "date") return Date.parse(value) || parseDisplayDate(value) || null;
  return String(value || "").toLowerCase();
}

function parseDisplayDate(value) {
  if (!value) return null;
  const match = String(value).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!match) return null;
  const year = Number(match[3].length === 2 ? `20${match[3]}` : match[3]);
  return new Date(year, Number(match[1]) - 1, Number(match[2])).getTime();
}

function toDateInputValue(value) {
  if (!value) return "";
  const text = String(value).trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const display = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!display) return "";
  const year = Number(display[3].length === 2 ? `20${display[3]}` : display[3]);
  const month = String(Number(display[1])).padStart(2, "0");
  const day = String(Number(display[2])).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function render() {
  renderTabs();
  renderFilterOptions();
  renderStats();
  updateFilterBadge();
  updateMoveBar();
  const list = activeList();
  const pathLabel = $("activePath");
  const isDirty = Boolean(list && state.dirty.has(list.id));
  pathLabel.textContent = list ? `${list.path || list.project_name || "Unsaved task list"}${isDirty ? " *" : ""}` : "";
  pathLabel.classList.toggle("dirty-path", isDirty);
  $("saveBtn").textContent = isDirty ? "Save *" : "Save";
  if (!list) {
    $("view").innerHTML = "";
    return;
  }
  if (state.view === "tree") renderTable(sortedTree(visibleTree(list.tasks)), true);
  if (state.view === "list") renderTable(sortTasks(flatTasks().filter(filterTask)), false);
  if (state.view === "kanban") renderKanban();
  if (state.view === "burndown") renderBurndown();
  if (state.view === "graph") renderGraph();
}

function renderFilterOptions() {
  const rows = flatTasks();
  const people = uniqueValues(rows.flatMap((task) => task.allocated_to || []));
  const tags = uniqueValues(rows.flatMap((task) => task.tags || []));
  pruneFilterSelection("person", people);
  pruneFilterSelection("tag", tags);
  renderFilterButtonGroup("filterPersonOptions", "person", people);
  renderFilterButtonGroup("filterTagOptions", "tag", tags);
}

function uniqueValues(values) {
  const byLower = new Map();
  for (const value of values) {
    const text = String(value || "").trim();
    if (text && !byLower.has(text.toLowerCase())) byLower.set(text.toLowerCase(), text);
  }
  return [...byLower.values()].sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" }));
}

function pruneFilterSelection(kind, availableValues) {
  const available = new Set(availableValues.map((value) => String(value).toLowerCase()));
  state.filterSelections[kind] = new Set([...state.filterSelections[kind]].filter((value) => available.has(String(value).toLowerCase())));
}

function renderFilterButtonGroup(containerId, kind, values) {
  const selected = state.filterSelections[kind];
  $(containerId).innerHTML = values.length ? values.map((value) => `
    <button type="button" class="filter-chip ${selected.has(String(value)) ? "active" : ""}" data-filter-kind="${kind}" data-filter-value="${escapeHtml(value)}">
      ${escapeHtml(value)}
    </button>`).join("") : `<span class="filter-empty">None</span>`;
  document.querySelectorAll(`#${containerId} [data-filter-kind]`).forEach((button) => {
    button.addEventListener("click", () => {
      const target = state.filterSelections[button.dataset.filterKind];
      const value = button.dataset.filterValue;
      target.has(value) ? target.delete(value) : target.add(value);
      if (state.filterDraft) {
        button.classList.toggle("active", target.has(value));
      } else {
        render();
      }
    });
  });
}

function filterSnapshot() {
  return {
    values: Object.fromEntries(filters.map((id) => [id, $(id).value])),
    person: new Set(state.filterSelections.person),
    tag: new Set(state.filterSelections.tag),
  };
}

function restoreFilterSnapshot(snapshot) {
  if (!snapshot) return;
  for (const [id, value] of Object.entries(snapshot.values)) $(id).value = value;
  state.filterSelections.person = new Set(snapshot.person);
  state.filterSelections.tag = new Set(snapshot.tag);
  syncPriorityFilterControl();
}

function clearFilterControls() {
  for (const id of filters) $(id).value = "";
  state.filterSelections.person.clear();
  state.filterSelections.tag.clear();
  syncPriorityFilterControl();
  renderFilterOptions();
}

function activeFilterCount() {
  const groupedFilters = ["filterText", "filterPriorityMode", "filterDependencyState", "filterStartDate", "filterDueDate", "filterStatus", "filterTaskType"];
  let count = groupedFilters.filter((id) => $(id).value !== "").length;
  if ($("filterCompletionFrom").value || $("filterCompletionTo").value) count += 1;
  if (state.filterSelections.person.size) count += 1;
  if (state.filterSelections.tag.size) count += 1;
  return count;
}

function updateFilterBadge() {
  const count = activeFilterCount();
  $("activeFilterCount").textContent = count;
  $("activeFilterCount").hidden = count === 0;
}

function syncPriorityFilterControl() {
  const active = Boolean($("filterPriorityMode").value);
  $("filterPriorityValue").hidden = !active;
  $("filterPriorityValue").disabled = !active;
}

function displayedTasks() {
  const list = activeList();
  if (!list) return [];
  if (state.view === "list") return sortTasks(flatTasks().filter(filterTask));
  if (state.view !== "tree") return flatTasks().filter(filterTask);

  const rows = [];
  const visit = (items) => {
    for (const task of items) {
      if (!isHiddenByCollapse(task)) rows.push(task);
      if (!state.collapsed.has(task.id)) visit(task.children || []);
    }
  };
  visit(sortedTree(visibleTree(list.tasks)));
  return rows;
}

function renderTabs() {
  $("taskLists").innerHTML = state.lists.map((list) => `
    <div class="list-tab ${list.id === state.activeId ? "active" : ""}">
      <button class="list-tab-main ${list.id === state.activeId ? "active" : ""}" data-list="${list.id}">
        ${escapeHtml(list.project_name || list.path || "Untitled")}
      </button>
      <button class="list-tab-close" data-close-list="${list.id}" title="Close task list" aria-label="Close ${escapeHtml(list.project_name || list.path || "Untitled")}">x</button>
    </div>`).join("");
  document.querySelectorAll("[data-list]").forEach((button) => {
    button.addEventListener("click", () => {
      state.activeId = button.dataset.list;
      clearSelection();
      fillForm(null);
      rememberActiveFile();
      render();
      closeUtilityPanel();
    });
  });
  document.querySelectorAll("[data-close-list]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      closeList(button.dataset.closeList);
    });
  });
}

function renderStats() {
  const stats = activeList()?.stats || { total: 0, open: 0, done: 0, overdue: 0 };
  $("stats").innerHTML = Object.entries(stats).map(([key, value]) => `
    <div class="stat"><strong>${value}</strong>${key}</div>`).join("");
}

function renderTable(tasks, hierarchical) {
  const rows = hierarchical ? visibleHierarchyRows(tasks) : tasks;
  $("view").innerHTML = `
    <div class="top-drop-zone" data-drop-root="true">Drop here to move selected task to top level</div>
    <table class="task-table">
      <thead><tr>
        <th class="check-column" data-column="check"></th>
        ${columns.map((column) => headerHtml(column)).join("")}
      </tr></thead>
      <tbody>${rows.map((task) => rowHtml(task, hierarchical)).join("")}</tbody>
    </table>`;
  bindTaskRows();
  bindSortHeaders();
  bindDropTargets();
}

function visibleHierarchyRows(tasks) {
  const rows = [];
  const visit = (items) => {
    for (const task of items) {
      if (!isHiddenByCollapse(task)) rows.push(task);
      if (!state.collapsed.has(task.id)) visit(task.children || []);
    }
  };
  visit(tasks);
  return rows;
}

function headerHtml(column) {
  const active = state.sort.key === column.key;
  const indicator = active ? (state.sort.direction === "asc" ? "▲" : "▼") : "";
  return `<th data-column="${column.key}"><button class="sort-header ${active ? "active" : ""}" data-sort="${column.key}" title="Sort by ${column.label}">
    <span>${column.label}</span><span aria-hidden="true">${indicator}</span>
  </button></th>`;
}

function rowHtml(task, hierarchical) {
  const indent = hierarchical ? `style="--task-indent:${8 + task.depth * 22}px; padding-left:var(--task-indent)"` : "";
  const hasChildren = (task.children || []).length > 0;
  const moveSource = state.movingTaskId === task.id;
  const moveInvalid = state.movingTaskId && (moveSource || isDescendant(task.id, state.movingTaskId));
  const priority = normalizedPriority(task.priority);
  const priorityClass = priority === null ? "" : `priority-p${priority}`;
  return `<tr class="task-row ${state.selectedIds.has(task.id) ? "selected" : ""} ${task.is_done ? "done" : ""} ${task.is_overdue ? "overdue" : ""} ${moveSource ? "move-source" : ""} ${moveInvalid ? "move-invalid" : ""}" data-task="${task.id}" tabindex="0" draggable="${!isCompactLayout()}">
    <td class="check-cell" data-column="check"><input class="task-check" data-task-check="${task.id}" type="checkbox" title="${task.is_done ? "Reopen task" : "Complete task"}" ${task.is_done ? "checked" : ""}></td>
    <td class="id-cell" data-column="id">${escapeHtml(task.id)}</td>
    <td class="task-name-cell" data-column="name" ${indent}><div class="task-title">
      ${hierarchical && hasChildren ? `<button class="expander" data-toggle="${task.id}">${state.collapsed.has(task.id) ? "+" : "-"}</button>` : `<span class="expander"></span>`}
      ${hierarchical && task.depth > 0 ? `<span class="task-depth-marker" aria-label="Nested level ${task.depth}">${"&gt;".repeat(task.depth)}</span>` : ""}
      <span class="task-name-text">${escapeHtml(task.name)}</span>
    </div></td>
    <td class="priority-cell ${priorityClass}" data-column="priority" data-priority="${priority ?? ""}">${task.priority ?? ""}</td>
    <td data-column="allocated_to">${escapeHtml((task.allocated_to || []).join(", "))}</td>
    <td data-column="tags"><div class="tag-list">${(task.tags || []).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("")}</div></td>
    <td class="date" data-column="start_date">${escapeHtml(task.start_date || "")}</td>
    <td class="date" data-column="due_date">${escapeHtml(task.due_date || "")}</td>
    <td data-column="completion_date">${escapeHtml(task.completion_date || "")}</td>
    <td data-column="file_links"><div class="file-link-list">${fileLinksHtml(task.file_links || [])}</div></td>
  </tr>`;
}

function fileLinksHtml(links) {
  return links.map((link, index) => `
    <button class="file-link-button" data-file-link="${escapeHtml(link)}" title="${escapeHtml(link)}" aria-label="Open file link ${index + 1}">📄</button>
  `).join("");
}

function normalizedPriority(priority) {
  if (priority === null || priority === undefined || priority === "") return null;
  const value = Number(priority);
  return Number.isFinite(value) ? Math.round(Math.max(0, Math.min(10, value))) : null;
}

function isHiddenByCollapse(task) {
  let current = task.parent_id;
  while (current) {
    if (state.collapsed.has(current)) return true;
    current = flatTasks().find((candidate) => candidate.id === current)?.parent_id;
  }
  return false;
}

function bindTaskRows() {
  document.querySelectorAll("[data-toggle]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const id = button.dataset.toggle;
      state.collapsed.has(id) ? state.collapsed.delete(id) : state.collapsed.add(id);
      render();
    });
  });
  document.querySelectorAll("[data-task-check]").forEach((checkbox) => {
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", (event) => {
      event.stopPropagation();
      toggleTaskDone(checkbox.dataset.taskCheck, checkbox.checked);
    });
  });
  document.querySelectorAll("[data-file-link]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      openFileLink(button.dataset.fileLink);
    });
  });
  document.querySelectorAll("[data-task]").forEach((row) => {
    row.addEventListener("click", async (event) => {
      if (state.suppressTaskClick) {
        state.suppressTaskClick = false;
        return;
      }
      if (state.movingTaskId) {
        await moveTaskToParent(row.dataset.task);
        return;
      }
      selectTask(row.dataset.task, event);
    });
    row.addEventListener("keydown", async (event) => {
      if (!["Enter", " "].includes(event.key) || event.target !== row) return;
      event.preventDefault();
      if (state.movingTaskId) await moveTaskToParent(row.dataset.task);
      else selectTask(row.dataset.task, event);
    });
    if ((coarsePointer.matches || isCompactLayout()) && ["tree", "list"].includes(state.view)) bindLongPress(row);
    row.addEventListener("dragstart", (event) => {
      if (isCompactLayout()) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.setData("text/plain", row.dataset.task);
      event.dataTransfer.effectAllowed = "move";
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => row.classList.remove("dragging"));
  });
}

function bindLongPress(row) {
  let timer = null;
  let startX = 0;
  let startY = 0;
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  row.addEventListener("pointerdown", (event) => {
    if (event.target.closest("button, input, a") || state.movingTaskId) return;
    startX = event.clientX;
    startY = event.clientY;
    timer = setTimeout(() => {
      state.suppressTaskClick = true;
      enterMoveMode(row.dataset.task);
      navigator.vibrate?.(30);
    }, 500);
  });
  row.addEventListener("pointermove", (event) => {
    if (Math.hypot(event.clientX - startX, event.clientY - startY) > 10) cancel();
  });
  row.addEventListener("pointerup", cancel);
  row.addEventListener("pointercancel", cancel);
  row.addEventListener("contextmenu", (event) => {
    if (state.movingTaskId === row.dataset.task) event.preventDefault();
  });
}

function bindDropTargets() {
  const list = activeList();
  if (!list) return;
  if (state.view === "kanban") return;
  document.querySelectorAll("[data-task], [data-drop-root]").forEach((target) => {
    target.addEventListener("dragover", (event) => {
      event.preventDefault();
      target.classList.add("drop-target");
    });
    target.addEventListener("dragleave", () => target.classList.remove("drop-target"));
    target.addEventListener("drop", async (event) => {
      event.preventDefault();
      target.classList.remove("drop-target");
      const taskId = event.dataTransfer.getData("text/plain");
      const parentId = target.dataset.dropRoot ? null : target.dataset.task;
      if (!taskId || taskId === parentId) return;
      await mutate("POST", `/api/lists/${list.id}/tasks/${taskId}/move`, { parent_id: parentId });
    });
  });
}

function bindKanbanDrops() {
  const list = activeList();
  if (!list) return;
  document.querySelectorAll("[data-kanban-bucket]").forEach((column) => {
    column.addEventListener("dragover", (event) => {
      event.preventDefault();
      column.classList.add("drop-target");
    });
    column.addEventListener("dragleave", () => column.classList.remove("drop-target"));
    column.addEventListener("drop", async (event) => {
      event.preventDefault();
      column.classList.remove("drop-target");
      const taskId = event.dataTransfer.getData("text/plain");
      if (!taskId) return;
      await mutate("PUT", `/api/lists/${list.id}/tasks/${taskId}`, kanbanBucketPayload(column.dataset.kanbanBucket));
    });
  });
}

function kanbanBucketPayload(bucket) {
  const today = localDateIso(new Date());
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (bucket === "Done") return { completion_date: today };
  if (bucket === "Overdue") return { completion_date: "", due_date: localDateIso(yesterday), start_date: "" };
  if (bucket === "Active") return { completion_date: "", due_date: "", start_date: today };
  return { completion_date: "", due_date: "", start_date: "" };
}

function localDateIso(value) {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function bindSortHeaders() {
  document.querySelectorAll("[data-sort]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.dataset.sort;
      if (state.sort.key === key) {
        state.sort.direction = state.sort.direction === "asc" ? "desc" : "asc";
      } else {
        state.sort = { key, direction: key === "priority" ? "desc" : "asc" };
      }
      render();
    });
  });
}

function renderKanban() {
  const groups = {
    "Backlog": [],
    "Active": [],
    "Overdue": [],
    "Done": [],
  };
  for (const task of flatTasks().filter(filterTask)) {
    groups[taskBucket(task)].push(task);
  }
  $("view").innerHTML = `<div class="kanban">${Object.entries(groups).map(([name, tasks]) => `
    <section class="column" data-kanban-bucket="${name}"><h3>${name} (${tasks.length})</h3>
      ${tasks.map((task) => `<article class="task-card ${state.selectedIds.has(task.id) ? "selected" : ""}" data-task="${task.id}" tabindex="0" draggable="${!isCompactLayout()}"><strong>${escapeHtml(task.name)}</strong><br>Priority ${task.priority ?? ""}</article>`).join("")}
    </section>`).join("")}</div>`;
  bindTaskRows();
  bindKanbanDrops();
}

function taskBucket(task) {
  if (task.is_done) return "Done";
  if (task.is_overdue) return "Overdue";
  const start = taskDate(task.start_date);
  if (start && start.getTime() <= startOfToday().getTime()) return "Active";
  return "Backlog";
}

function renderBurndown() {
  const rows = flatTasks().filter(filterTask);
  const total = Math.max(rows.length, 1);
  const done = rows.filter((task) => task.is_done).length;
  const overdue = rows.filter((task) => task.is_overdue).length;
  $("view").innerHTML = `<div class="bars">
    ${bar("Completed", done, total)}
    ${bar("Open", total - done, total)}
    ${bar("Overdue", overdue, total)}
  </div>`;
}

function bar(label, value, total) {
  return `<div class="bar"><span style="width:${Math.max(8, (value / total) * 100)}%">${label}: ${value}</span></div>`;
}

function renderGraph() {
  const dependencies = flatTasks().filter((task) => (task.dependencies || []).length);
  $("view").innerHTML = `<div class="graph-list">
    ${dependencies.length ? dependencies.map((task) => `<p><strong>${escapeHtml(task.name)}</strong> depends on ${escapeHtml(task.dependencies.join(", "))}</p>`).join("") : "<p>No dependencies in the current filter.</p>"}
  </div>`;
}

function selectTask(id, event = {}) {
  const isRange = Boolean(event.shiftKey && state.selectionAnchorId);
  const isToggle = Boolean(event.ctrlKey || event.metaKey);
  if (isRange) {
    selectRange(state.selectionAnchorId, id);
  } else if (isToggle) {
    state.selectedIds.has(id) ? state.selectedIds.delete(id) : state.selectedIds.add(id);
    state.selectedId = id;
    state.selectionAnchorId = id;
  } else if (state.selectedIds.size === 1 && state.selectedIds.has(id)) {
    clearSelection();
  } else {
    state.selectedIds = new Set([id]);
    state.selectedId = id;
    state.selectionAnchorId = id;
  }
  if (!state.selectedIds.size) state.selectedId = null;
  fillForm(primarySelectedTask());
  render();
  if (state.selectedId && isCompactLayout()) openDetailsPanel();
  if (!state.selectedId) closeDetailsPanel();
}

function selectRange(fromId, toId) {
  const rows = displayedTasks();
  const start = rows.findIndex((task) => task.id === fromId);
  const end = rows.findIndex((task) => task.id === toId);
  if (start < 0 || end < 0) {
    state.selectedIds = new Set([toId]);
    state.selectedId = toId;
    state.selectionAnchorId = toId;
    return;
  }
  const [first, last] = start <= end ? [start, end] : [end, start];
  state.selectedIds = new Set(rows.slice(first, last + 1).map((task) => task.id));
  state.selectedId = toId;
}

function clearSelection() {
  state.selectedId = null;
  state.selectedIds.clear();
  state.selectionAnchorId = null;
}

function fillForm(task) {
  const fields = ["taskId", "name", "priority", "due_date", "start_date", "completion_date", "creation_date", "allocated_to", "file_links", "tags", "dependencies", "comments"];
  for (const id of fields) $(id).value = "";
  $("recurring_enabled").checked = false;
  $("recurring_interval_days").value = 7;
  $("recurring_from_completion").checked = false;
  state.formSnapshot = null;
  if (!task) return;
  $("taskId").value = task.id;
  for (const key of fields.filter((field) => field !== "taskId")) {
    const value = task[key];
    $(key).value = detailDateFields.has(key)
      ? toDateInputValue(value)
      : (Array.isArray(value) ? value.join(key === "file_links" ? "; " : ", ") : (value ?? ""));
  }
  $("recurring_enabled").checked = Boolean(task.recurring?.enabled);
  $("recurring_interval_days").value = task.recurring?.interval_days || 7;
  $("recurring_from_completion").checked = task.recurring?.base === "completion";
  state.formSnapshot = formPayload();
}

function formPayload() {
  const listFields = ["allocated_to", "tags", "dependencies", "file_links"];
  const payload = {};
  for (const element of new FormData($("taskForm")).entries()) {
    const [key, value] = element;
    payload[key] = listFields.includes(key) ? parseListField(key, value) : value;
  }
  payload.recurring = {
    enabled: $("recurring_enabled").checked,
    interval_days: Number($("recurring_interval_days").value || 7),
    base: $("recurring_from_completion").checked ? "completion" : "due",
  };
  return payload;
}

function parseListField(key, value) {
  const separator = key === "file_links" ? ";" : ",";
  return value.split(separator).map((item) => item.trim()).filter(Boolean);
}

async function refresh() {
  const data = await api("/api/lists");
  state.lists = data.lists;
  if (!state.activeId && state.lists.length) state.activeId = state.lists[0].id;
  if (state.activeId && !state.lists.some((list) => list.id === state.activeId)) {
    state.activeId = state.lists[0]?.id || null;
  }
  pruneSelection();
  render();
}

async function mutate(method, path, body, options = {}) {
  if (options.dirty !== false && state.activeId) state.dirty.add(state.activeId);
  await api(path, { method, body });
  await refresh();
}

async function bulkMutate(requests, options = {}) {
  if (!requests.length) return;
  if (options.dirty !== false && state.activeId) state.dirty.add(state.activeId);
  for (const request of requests) {
    await api(request.path, { method: request.method, body: request.body });
  }
  await refresh();
  fillForm(primarySelectedTask());
}

async function checkExternalFiles() {
  if (!state.authenticated) return;
  if (state.checkingFiles) return;
  state.checkingFiles = true;
  try {
    const status = await api("/api/file-status");
    const changed = status.changed.filter((item) => state.ignoredExternalVersions.get(item.id) !== item.current_version);
    if (!changed.length) return;
    const names = changed.map((item) => item.path || item.id).join("\n");
    const hasDirty = changed.some((item) => state.dirty.has(item.id));
    const warning = hasDirty ? "\n\nYou have unsaved in-memory edits for at least one changed list. Reloading will discard those unsaved edits." : "";
    if (confirm(`A newer version is available on disk:\n\n${names}${warning}\n\nReload now?`)) {
      for (const item of changed) await reloadList(item.id);
    } else {
      changed.forEach((item) => state.ignoredExternalVersions.set(item.id, item.current_version));
    }
  } catch (error) {
    console.warn("File status check failed", error);
  } finally {
    state.checkingFiles = false;
  }
}

async function reloadList(listId) {
  const list = await api(`/api/lists/${listId}/reload`, { method: "POST", body: {} });
  const index = state.lists.findIndex((item) => item.id === listId);
  if (index >= 0) state.lists[index] = list;
  state.dirty.delete(listId);
  state.ignoredExternalVersions.delete(listId);
  if (state.selectedId && !flatTasks(list.tasks).some((task) => task.id === state.selectedId)) {
    clearSelection();
    fillForm(null);
  }
  render();
}

async function closeList(listId) {
  const list = state.lists.find((item) => item.id === listId);
  if (!list) return;
  if (state.dirty.has(listId) && !confirm("Close this task list and discard unsaved in-memory edits?")) return;
  await api(`/api/lists/${listId}`, { method: "DELETE" });
  state.dirty.delete(listId);
  state.ignoredExternalVersions.delete(listId);
  state.lists = state.lists.filter((item) => item.id !== listId);
  if (state.activeId === listId) {
    state.activeId = state.lists[0]?.id || null;
    clearSelection();
    fillForm(null);
  }
  rememberActiveFile();
  render();
}

async function toggleTaskDone(taskId, done) {
  const list = activeList();
  if (!list || !taskId) return;
  if (done) {
    await mutate("POST", `/api/lists/${list.id}/tasks/${taskId}/complete`, { completed_on: localDateTimeValue() });
  } else {
    await mutate("PUT", `/api/lists/${list.id}/tasks/${taskId}`, { completion_date: "" });
  }
  if (state.selectedIds.has(taskId)) fillForm(primarySelectedTask());
}

function localDateTimeValue(now = new Date()) {
  const part = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${part(now.getMonth() + 1)}-${part(now.getDate())}T${part(now.getHours())}:${part(now.getMinutes())}:${part(now.getSeconds())}`;
}

async function openFileLink(link) {
  const target = String(link || "").trim();
  if (!target) return;
  if (!hasUriScheme(target) && /\.tdl$/i.test(target)) {
    await openTaskList(target);
    return;
  }
  const href = externalLinkHref(target);
  if (!href) {
    alert("This file link uses an unsafe URI scheme and cannot be opened.");
    return;
  }
  const opener = document.createElement("a");
  opener.href = href;
  opener.target = "_blank";
  opener.rel = "noopener noreferrer";
  opener.hidden = true;
  document.body.appendChild(opener);
  opener.click();
  opener.remove();
}

function hasUriScheme(value) {
  return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

function externalLinkHref(value) {
  if (/^(?:javascript|data|vbscript):/i.test(value)) return "";
  if (/^https?:/i.test(value) || (hasUriScheme(value) && !/^file:/i.test(value))) return value;
  if (/^www\./i.test(value)) return `https://${value}`;
  return `/api/file-link?path=${encodeURIComponent(value)}`;
}

function selectedTasks() {
  const selected = new Set(state.selectedIds);
  return flatTasks().filter((task) => selected.has(task.id));
}

function primarySelectedTask() {
  if (!state.selectedId) return null;
  return flatTasks().find((task) => task.id === state.selectedId) || null;
}

function selectedTask() {
  return primarySelectedTask();
}

function selectedTaskIds() {
  const ids = selectedTasks().map((task) => task.id);
  return ids.length ? ids : (state.selectedId ? [state.selectedId] : []);
}

async function outdentSelectedTask() {
  const list = activeList();
  const task = selectedTask();
  if (!list || !task || !task.parent_id) return;
  const parent = flatTasks().find((candidate) => candidate.id === task.parent_id);
  await mutate("POST", `/api/lists/${list.id}/tasks/${task.id}/move`, { parent_id: parent?.parent_id || null });
}

async function indentSelectedTask() {
  const list = activeList();
  const task = selectedTask();
  if (!list || !task) return;
  const rows = displayedTasks();
  const index = rows.findIndex((candidate) => candidate.id === task.id);
  const previous = index > 0 ? rows[index - 1] : null;
  if (!previous || previous.id === task.id || isDescendant(previous.id, task.id)) return;
  state.collapsed.delete(previous.id);
  await mutate("POST", `/api/lists/${list.id}/tasks/${task.id}/move`, { parent_id: previous.id });
}

async function adjustSelectedPriority(delta) {
  const list = activeList();
  const tasks = selectedTasks();
  if (!list || !tasks.length) return;
  const requests = tasks.flatMap((task) => {
    const current = Number.isFinite(Number(task.priority)) ? Number(task.priority) : 0;
    const priority = Math.max(0, Math.min(10, current + delta));
    return priority === current ? [] : [{ method: "PUT", path: `/api/lists/${list.id}/tasks/${task.id}`, body: { priority } }];
  });
  await bulkMutate(requests);
}

function parentTaskIds() {
  return flatTasks().filter((task) => (task.children || []).length).map((task) => task.id);
}

function collapseAllParentTasks() {
  state.collapsed = new Set(parentTaskIds());
  render();
}

function expandAllParentTasks() {
  for (const id of parentTaskIds()) state.collapsed.delete(id);
  render();
}

function selectRelativeTask(delta) {
  const rows = displayedTasks();
  if (!rows.length) return;
  const currentIndex = state.selectedId ? rows.findIndex((task) => task.id === state.selectedId) : -1;
  let nextIndex;
  if (currentIndex < 0) {
    nextIndex = delta < 0 ? 0 : rows.length - 1;
  } else {
    nextIndex = Math.max(0, Math.min(rows.length - 1, currentIndex + delta));
  }
  const next = rows[nextIndex];
  state.selectedId = next.id;
  state.selectedIds = new Set([next.id]);
  state.selectionAnchorId = next.id;
  fillForm(next);
  render();
}

function focusNameField() {
  requestAnimationFrame(() => {
    $("name").focus();
    $("name").select();
  });
}

function changedPayload(before, after) {
  if (!before) return after;
  const changed = {};
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(value) !== JSON.stringify(before[key])) changed[key] = value;
  }
  return changed;
}

function pruneSelection() {
  const valid = new Set(flatTasks().map((task) => task.id));
  state.selectedIds = new Set([...state.selectedIds].filter((id) => valid.has(id)));
  if (state.selectedId && !valid.has(state.selectedId)) state.selectedId = state.selectedIds.values().next().value || null;
  if (state.selectionAnchorId && !valid.has(state.selectionAnchorId)) state.selectionAnchorId = state.selectedId;
  if (state.movingTaskId && !valid.has(state.movingTaskId)) state.movingTaskId = null;
}

function isDescendant(taskId, possibleAncestorId) {
  let current = flatTasks().find((task) => task.id === taskId);
  while (current?.parent_id) {
    if (current.parent_id === possibleAncestorId) return true;
    current = flatTasks().find((task) => task.id === current.parent_id);
  }
  return false;
}

function enterMoveMode(taskId = state.selectedId) {
  const task = flatTasks().find((item) => item.id === taskId);
  if (!task) return;
  closeMobilePanels();
  if (!["tree", "list"].includes(state.view)) {
    state.view = "tree";
    updateViewTabs();
  }
  state.movingTaskId = task.id;
  state.selectedId = task.id;
  state.selectedIds = new Set([task.id]);
  state.selectionAnchorId = task.id;
  render();
}

function cancelMoveMode() {
  state.movingTaskId = null;
  updateMoveBar();
  render();
}

function updateMoveBar() {
  const task = flatTasks().find((item) => item.id === state.movingTaskId);
  $("moveBar").hidden = !task;
  if (!task) return;
  $("moveBarLabel").textContent = `Moving: ${task.name}`;
  $("moveRootBtn").disabled = !task.parent_id;
  $("moveOutdentBtn").disabled = !task.parent_id;
}

async function moveTaskToParent(parentId) {
  const list = activeList();
  const taskId = state.movingTaskId;
  if (!list || !taskId || parentId === taskId || isDescendant(parentId, taskId)) return;
  try {
    await mutate("POST", `/api/lists/${list.id}/tasks/${taskId}/move`, { parent_id: parentId });
    state.collapsed.delete(parentId);
    state.movingTaskId = null;
    render();
  } catch (error) {
    alert(`Could not move task: ${error.message}`);
  }
}

async function moveTaskToRoot() {
  const list = activeList();
  if (!list || !state.movingTaskId) return;
  try {
    await mutate("POST", `/api/lists/${list.id}/tasks/${state.movingTaskId}/move`, { parent_id: null });
    state.movingTaskId = null;
    render();
  } catch (error) {
    alert(`Could not move task: ${error.message}`);
  }
}

async function outdentMovingTask() {
  const task = flatTasks().find((item) => item.id === state.movingTaskId);
  if (!task?.parent_id) return;
  const parent = flatTasks().find((item) => item.id === task.parent_id);
  const list = activeList();
  try {
    await mutate("POST", `/api/lists/${list.id}/tasks/${task.id}/move`, { parent_id: parent?.parent_id || null });
    state.movingTaskId = null;
    render();
  } catch (error) {
    alert(`Could not move task: ${error.message}`);
  }
}

function openUtilityPanel(section) {
  if (!isCompactLayout()) return;
  closeMoreMenu();
  closeDetailsPanel();
  $("utilityPanel").dataset.mobileSection = section;
  $("utilityTitle").textContent = section === "lists" ? "Task Lists" : section[0].toUpperCase() + section.slice(1);
  if (section === "filters") state.filterDraft = filterSnapshot();
  $("utilityPanel").classList.add("mobile-open");
  $("utilityPanel").setAttribute("role", "dialog");
  $("utilityPanel").setAttribute("aria-modal", "true");
  openSheetBackdrop();
  requestAnimationFrame(() => $("closeUtilityBtn").focus());
}

function closeUtilityPanel({ restoreFilters = false } = {}) {
  const wasOpen = $("utilityPanel").classList.contains("mobile-open");
  if (restoreFilters && state.filterDraft) restoreFilterSnapshot(state.filterDraft);
  state.filterDraft = null;
  $("utilityPanel").classList.remove("mobile-open");
  $("utilityPanel").removeAttribute("role");
  $("utilityPanel").removeAttribute("aria-modal");
  closeSheetBackdropIfIdle();
  if (wasOpen) requestAnimationFrame(() => $("mobileFiltersBtn").focus());
}

function openDetailsPanel() {
  if (!isCompactLayout() || !state.selectedId) return;
  closeUtilityPanel({ restoreFilters: true });
  closeMoreMenu();
  $("detailsPanel").classList.add("mobile-open");
  $("detailsPanel").setAttribute("role", "dialog");
  $("detailsPanel").setAttribute("aria-modal", "true");
  openSheetBackdrop();
  requestAnimationFrame(() => $("closeDetailsBtn").focus());
}

function closeDetailsPanel() {
  const wasOpen = $("detailsPanel").classList.contains("mobile-open");
  $("detailsPanel").classList.remove("mobile-open");
  $("detailsPanel").removeAttribute("role");
  $("detailsPanel").removeAttribute("aria-modal");
  closeSheetBackdropIfIdle();
  if (wasOpen) requestAnimationFrame(() => document.querySelector(`[data-task="${CSS.escape(state.selectedId || "")}"]`)?.focus?.());
}

function closeMobilePanels() {
  closeUtilityPanel({ restoreFilters: true });
  closeDetailsPanel();
  closeMoreMenu();
}

function openSheetBackdrop() {
  $("sheetBackdrop").hidden = false;
  document.body.classList.add("sheet-open");
}

function closeSheetBackdropIfIdle() {
  const open = $("utilityPanel").classList.contains("mobile-open") || $("detailsPanel").classList.contains("mobile-open");
  $("sheetBackdrop").hidden = !open;
  document.body.classList.toggle("sheet-open", open);
}

function closeMoreMenu() {
  const menu = $("mobileMoreMenu");
  const button = $("mobileMoreBtn");
  if (menu) menu.hidden = true;
  if (button) button.setAttribute("aria-expanded", "false");
}

function trapSheetFocus(event) {
  if (event.key !== "Tab") return false;
  const panel = $("detailsPanel").classList.contains("mobile-open") ? $("detailsPanel") :
    ($("utilityPanel").classList.contains("mobile-open") ? $("utilityPanel") : null);
  if (!panel) return false;
  const focusable = [...panel.querySelectorAll("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")]
    .filter((element) => !element.hidden && element.offsetParent !== null);
  if (!focusable.length) return false;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
  return true;
}

function pathPrompt(title, defaultValue = "") {
  $("dialogTitle").textContent = title;
  $("pathInput").value = defaultValue;
  $("pathDialog").showModal();
  return new Promise((resolve) => {
    $("pathDialog").addEventListener("close", () => resolve($("pathDialog").returnValue === "default" ? $("pathInput").value : ""), { once: true });
  });
}

async function browseForTaskList(startPath = "") {
  let selected = "";
  const dialog = $("browseDialog");
  const renderDirectory = async (path) => {
    const data = await api(`/api/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`);
    $("browsePath").textContent = data.path;
    $("browseEntries").innerHTML = data.entries.length ? data.entries.map((entry) => `
      <button type="button" class="browse-entry ${entry.type}" data-browse-path="${escapeHtml(entry.path)}" data-browse-type="${entry.type}">
        <span>${entry.type === "directory" ? "Folder" : "TDL"}</span>
        <strong>${escapeHtml(entry.name)}</strong>
      </button>`).join("") : "<p>No .tdl files in this folder.</p>";
    document.querySelectorAll("[data-browse-path]").forEach((button) => {
      button.addEventListener("click", async () => {
        if (button.dataset.browseType === "directory") {
          await renderDirectory(button.dataset.browsePath);
        } else {
          selected = button.dataset.browsePath;
          dialog.close("default");
        }
      });
    });
  };
  await renderDirectory(startPath);
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "default" ? selected : ""), { once: true });
  });
}

async function openTaskList(path) {
  if (!path) return;
  const list = await api("/api/open", { method: "POST", body: { path } });
  state.lists.push(list);
  state.activeId = list.id;
  state.dirty.delete(list.id);
  rememberActiveFile();
  render();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function loadShortcuts() {
  try {
    const stored = JSON.parse(localStorage.getItem(shortcutStorageKey) || "{}");
    state.shortcuts = Object.fromEntries(Object.entries(defaultShortcuts).map(([command, spec]) => [
      command,
      { ...spec, keys: stored[command] || spec.keys },
    ]));
  } catch {
    state.shortcuts = structuredClone(defaultShortcuts);
  }
}

function saveShortcuts() {
  localStorage.setItem(shortcutStorageKey, JSON.stringify(Object.fromEntries(
    Object.entries(state.shortcuts).map(([command, spec]) => [command, spec.keys])
  )));
}

function shortcutFromEvent(event) {
  const parts = [];
  if ((isMac && event.metaKey) || (!isMac && event.ctrlKey)) parts.push("Primary");
  if (isMac && event.ctrlKey) parts.push("Ctrl");
  if (!isMac && event.metaKey) parts.push("Meta");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  const physicalKeys = {
    BracketLeft: "[",
    BracketRight: "]",
    Minus: "-",
    Equal: "=",
    Semicolon: ";",
    Quote: "'",
    Comma: ",",
    Period: ".",
    Slash: "/",
    Backslash: "\\",
    Backquote: "`",
  };
  const key = physicalKeys[event.code] || (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  if (!["Control", "Meta", "Alt", "Shift"].includes(key)) parts.push(key);
  return parts.join("+");
}

function shortcutIsValid(shortcut) {
  if (!shortcut) return true;
  const parts = shortcut.split("+");
  const modifiers = new Set(["Primary", "Ctrl", "Meta", "Alt", "Shift"]);
  const hasKey = parts.some((part) => !modifiers.has(part));
  const hasStrongModifier = parts.some((part) => ["Primary", "Ctrl", "Meta", "Alt"].includes(part));
  return hasKey && hasStrongModifier && !browserReservedShortcuts().has(shortcut);
}

function browserReservedShortcuts() {
  return new Set([
    "Primary+L", "Primary+T", "Primary+N", "Primary+W", "Primary+R", "Primary+F",
    "Primary+P", "Primary+S", "Primary+O", "Primary+H", "Primary+J", "Primary+U",
    "Primary+Shift+N", "Primary+Shift+T", "Primary+Shift+W", "Primary+Shift+Delete",
    "Primary+Tab", "Primary+Shift+Tab", "Alt+ArrowLeft", "Alt+ArrowRight", "F5", "F11", "F12",
  ]);
}

function renderShortcutRows() {
  $("shortcutRows").innerHTML = Object.entries(state.shortcuts).map(([command, spec]) => `
    <label class="shortcut-row">
      <span>${escapeHtml(spec.label)}</span>
      <input data-shortcut="${command}" value="${escapeHtml(spec.keys)}" readonly>
    </label>`).join("");
  document.querySelectorAll("[data-shortcut]").forEach((input) => {
    input.addEventListener("keydown", (event) => {
      event.preventDefault();
      if (event.key === "Backspace" || event.key === "Delete") {
        input.value = "";
        return;
      }
      const shortcut = shortcutFromEvent(event);
      if (shortcutIsValid(shortcut)) {
        input.value = shortcut;
        input.setCustomValidity("");
      } else {
        input.setCustomValidity("Use a non-reserved combination containing Ctrl, Command, or Alt.");
        input.reportValidity();
      }
    });
  });
}

function commandForShortcut(shortcut) {
  return Object.entries(state.shortcuts).find(([, spec]) => spec.keys === shortcut)?.[0] || "";
}

function runCommand(command) {
  const actions = {
    newList: () => $("newListBtn").click(),
    open: () => $("openBtn").click(),
    save: () => $("saveBtn").click(),
    addTask: () => $("addTaskBtn").click(),
    addSubtask: () => $("addSubtaskBtn").click(),
    archive: () => $("archiveBtn").click(),
    complete: () => $("completeBtn").click(),
    deleteTask: () => $("deleteBtn").click(),
    selectPrevious: () => selectRelativeTask(-1),
    selectNext: () => selectRelativeTask(1),
    collapseAll: () => collapseAllParentTasks(),
    expandAll: () => expandAllParentTasks(),
    outdentTask: () => outdentSelectedTask(),
    indentTask: () => indentSelectedTask(),
    increasePriority: () => adjustSelectedPriority(1),
    decreasePriority: () => adjustSelectedPriority(-1),
  };
  actions[command]?.();
}

document.querySelectorAll("[data-view]").forEach((button) => {
  button.addEventListener("click", () => {
    setView(button.dataset.view);
  });
});

$("collapseAllBtn").addEventListener("click", collapseAllParentTasks);
$("expandAllBtn").addEventListener("click", expandAllParentTasks);

filters.forEach((id) => $(id).addEventListener("input", () => {
  if (!state.filterDraft) render();
}));

$("filterPriorityMode").addEventListener("change", () => {
  syncPriorityFilterControl();
  if (!state.filterDraft) render();
});

$("mobileFiltersBtn").addEventListener("click", () => openUtilityPanel("filters"));
$("closeUtilityBtn").addEventListener("click", () => closeUtilityPanel({ restoreFilters: true }));
$("cancelFiltersBtn").addEventListener("click", () => {
  closeUtilityPanel({ restoreFilters: true });
  render();
});
$("applyFiltersBtn").addEventListener("click", () => {
  state.filterDraft = null;
  closeUtilityPanel();
  render();
});
$("clearFiltersBtn").addEventListener("click", clearFilterControls);
$("closeDetailsBtn").addEventListener("click", closeDetailsPanel);
$("sheetBackdrop").addEventListener("click", () => {
  if ($("utilityPanel").classList.contains("mobile-open")) closeUtilityPanel({ restoreFilters: true });
  closeDetailsPanel();
  render();
});

document.querySelectorAll("[data-mobile-action]").forEach((button) => {
  button.addEventListener("click", () => {
    const action = button.dataset.mobileAction;
    closeMoreMenu();
    if (action === "lists" || action === "summary") return openUtilityPanel(action);
    if (action === "close") {
      if (state.activeId) closeList(state.activeId);
      return;
    }
    const targets = {
      new: "newListBtn",
      open: "openBtn",
      save: "saveBtn",
      add: "addTaskBtn",
      subtask: "addSubtaskBtn",
      archive: "archiveBtn",
      shortcuts: "shortcutsBtn",
      password: "passwordBtn",
    };
    if (action === "logout") return signOut();
    $(targets[action])?.click();
  });
});

document.addEventListener("click", (event) => {
  if (!event.target.closest("#mobileMoreBtn, #mobileMoreMenu")) closeMoreMenu();
});

$("detailsAddSubtaskBtn").addEventListener("click", () => $("addSubtaskBtn").click());
$("moveTaskBtn").addEventListener("click", () => enterMoveMode());
$("moveRootBtn").addEventListener("click", moveTaskToRoot);
$("moveOutdentBtn").addEventListener("click", outdentMovingTask);
$("cancelMoveBtn").addEventListener("click", cancelMoveMode);

compactLayout.addEventListener("change", () => {
  if (!isCompactLayout()) closeMobilePanels();
  render();
});

$("openBtn").addEventListener("click", async () => {
  const currentPath = activeList()?.path || "";
  await openTaskList(await browseForTaskList(currentPath));
});

$("newListBtn").addEventListener("click", async () => {
  const name = prompt("Project name", "Untitled") || "Untitled";
  const list = await api("/api/new", { method: "POST", body: { project_name: name } });
  state.lists.push(list);
  state.activeId = list.id;
  state.dirty.add(list.id);
  render();
});

$("saveBtn").addEventListener("click", async () => {
  const list = activeList();
  if (!list) return;
  let path = list.path;
  if (!path) path = await pathPrompt("Save task list", `${list.project_name || "Untitled"}.tdl`);
  if (path !== "") {
    try {
      await mutate("POST", `/api/lists/${list.id}/save`, path ? { path } : {}, { dirty: false });
      state.dirty.delete(list.id);
      render();
    } catch (error) {
      alert(`Could not save task list: ${error.message}`);
    }
  }
});

$("addTaskBtn").addEventListener("click", async () => {
  const list = activeList();
  if (!list) return;
  if (state.activeId) state.dirty.add(state.activeId);
  const created = await api(`/api/lists/${list.id}/tasks`, { method: "POST", body: { name: "New task", after_id: state.selectedId } });
  await refresh();
  state.selectedId = created.id;
  state.selectedIds = new Set([created.id]);
  state.selectionAnchorId = created.id;
  fillForm(primarySelectedTask());
  render();
  openDetailsPanel();
  focusNameField();
});

$("addSubtaskBtn").addEventListener("click", async () => {
  const list = activeList();
  const parent = selectedTask();
  if (!list || !parent) return;
  if (state.activeId) state.dirty.add(state.activeId);
  state.collapsed.delete(parent.id);
  const created = await api(`/api/lists/${list.id}/tasks`, { method: "POST", body: { name: "New task", parent_id: parent.id } });
  await refresh();
  state.selectedId = created.id;
  state.selectedIds = new Set([created.id]);
  state.selectionAnchorId = created.id;
  fillForm(primarySelectedTask());
  render();
  openDetailsPanel();
  focusNameField();
});

$("taskForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const list = activeList();
  const ids = selectedTaskIds();
  if (!list || !ids.length) return;
  const payload = ids.length > 1 ? changedPayload(state.formSnapshot, formPayload()) : formPayload();
  if (!Object.keys(payload).length) return;
  await bulkMutate(ids.map((id) => ({ method: "PUT", path: `/api/lists/${list.id}/tasks/${id}`, body: payload })));
});

$("completeBtn").addEventListener("click", async () => {
  const list = activeList();
  const ids = selectedTaskIds();
  if (!list || !ids.length) return;
  await bulkMutate(ids.map((id) => ({
    method: "POST",
    path: `/api/lists/${list.id}/tasks/${id}/complete`,
    body: { completed_on: localDateTimeValue() },
  })));
});

$("archiveBtn").addEventListener("click", async () => {
  const list = activeList();
  if (!list) return;
  const result = await api(`/api/lists/${list.id}/archive`, { method: "POST", body: {} });
  const index = state.lists.findIndex((item) => item.id === list.id);
  if (index >= 0) state.lists[index] = result.list;
  state.dirty.delete(list.id);
  clearSelection();
  fillForm(null);
  render();
  alert(`Archived ${result.archived} completed task${result.archived === 1 ? "" : "s"} to ${result.archive_path}`);
});

$("deleteBtn").addEventListener("click", async () => {
  const list = activeList();
  const tasks = selectedTasks().sort((left, right) => right.depth - left.depth);
  if (list && tasks.length && confirm(`Delete ${tasks.length} selected task${tasks.length === 1 ? "" : "s"} and their subtasks?`)) {
    await bulkMutate(tasks.map((task) => ({ method: "DELETE", path: `/api/lists/${list.id}/tasks/${task.id}` })));
    clearSelection();
    fillForm(null);
  }
});

$("shortcutsBtn").addEventListener("click", () => {
  renderShortcutRows();
  $("shortcutsDialog").showModal();
});

$("passwordBtn").addEventListener("click", () => {
  $("passwordForm").reset();
  $("passwordError").textContent = "";
  $("passwordDialog").showModal();
});

$("logoutBtn").addEventListener("click", signOut);

$("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await signIn($("loginUsername").value.trim(), $("loginPassword").value);
  } catch (error) {
    showLogin(error.message);
  }
});

$("passwordForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("passwordError").textContent = "";
  if ($("newPassword").value !== $("confirmPassword").value) {
    $("passwordError").textContent = "New passwords do not match.";
    return;
  }
  try {
    await api("/api/change-password", {
      method: "POST",
      body: {
        current_password: $("currentPassword").value,
        new_password: $("newPassword").value,
      },
    });
    $("passwordDialog").close();
    $("passwordForm").reset();
    alert("Password changed.");
  } catch (error) {
    $("passwordError").textContent = error.message;
  }
});

$("resetShortcutsBtn").addEventListener("click", () => {
  state.shortcuts = structuredClone(defaultShortcuts);
  saveShortcuts();
  renderShortcutRows();
});

$("shortcutsDialog").addEventListener("close", () => {
  if ($("shortcutsDialog").returnValue !== "default") return;
  const next = structuredClone(state.shortcuts);
  const used = new Map();
  for (const input of document.querySelectorAll("[data-shortcut]")) {
    const keys = input.value.trim();
    if (keys && !shortcutIsValid(keys)) {
      alert(`${keys} is not safe to assign. Use a non-reserved combination containing Ctrl, Command, or Alt.`);
      return;
    }
    if (keys && used.has(keys)) {
      alert(`${keys} is already assigned to ${used.get(keys)}.`);
      return;
    }
    if (keys) used.set(keys, next[input.dataset.shortcut].label);
    next[input.dataset.shortcut].keys = keys;
  }
  state.shortcuts = next;
  saveShortcuts();
});

document.addEventListener("keydown", (event) => {
  if (trapSheetFocus(event)) return;
  if (event.key === "Escape") {
    if (state.movingTaskId) return cancelMoveMode();
    if ($("utilityPanel").classList.contains("mobile-open")) {
      closeUtilityPanel({ restoreFilters: true });
      render();
      return;
    }
    if ($("detailsPanel").classList.contains("mobile-open")) return closeDetailsPanel();
    closeMoreMenu();
  }
  if (event.target.matches("input, textarea, select") && !event.target.dataset.shortcut) return;
  const command = commandForShortcut(shortcutFromEvent(event));
  if (command) {
    event.preventDefault();
    runCommand(command);
  }
});

async function boot() {
  loadShortcuts();
  try {
    if (await checkSession()) {
      await loadApp();
    } else {
      showLogin();
    }
  } catch (error) {
    $("view").innerHTML = `<p>${escapeHtml(error.message)}</p>`;
  }
}

boot();

setInterval(checkExternalFiles, 30000);
window.addEventListener("focus", checkExternalFiles);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.authenticated) checkExternalFiles();
});
