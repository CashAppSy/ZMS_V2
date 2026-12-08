/* ==========================================================================
   Tasks Table view - virtual table, sortable columns, grouping, column
   show/hide, inline quick-edit, filters, saved filters, export.
   Route: /tasks (or /tasks/:mode where mode=table)
   ========================================================================== */
(function (PMS) {
  "use strict";

  var h = PMS.dom.h;
  var t = function (k, v) { return PMS.i18n.t(k, v); };

  // id -> task number, refreshed on every table paint and read by cellNumber.
  var numberMap = {};
  // Whole-program facts (the critical path, blocking predecessors) resolved once
  // per render rather than once per row or cell.
  var netAnalysis = null;
  var dependencyData = null;

  // The task's stable number, so a row can be pointed at out loud ("task 12").
  // The full id sits in the tooltip for anyone who needs to copy it.
  function cellNumber(row) {
    var n = numberMap[row.id];
    return h("span.vt-td-num", {
      text: n ? "#" + n : "",
      attrs: { title: row.id }
    });
  }

  var state = {
    query: {},
    scope: "",
    personal: true,
    account: null,
    mobileTable: false,
    sortKey: "number",
    sortDir: "asc",
    group: "none",
    columns: null,
    // Which tasks have their sub-task block folded away. `collapsed` holds only
    // the tasks the user touched; `defaultCollapsed` decides the rest, so a
    // sub-task list starts folded without having to write an entry per task.
    collapsed: {},
    defaultCollapsed: true
  };

  // A task is folded unless it was explicitly opened. Sub-tasks stay out of the
  // list until their parent is expanded, which is what keeps a long program from
  // arriving as one wall of rows.
  function isCollapsed(id) {
    var own = state.collapsed[id];
    return own === undefined ? state.defaultCollapsed : !!own;
  }

  function setCollapsed(id, collapsed) {
    state.collapsed[id] = collapsed;
  }

  function defaultColumns() {
    return [
      { key: "number", label: t("tasks.number"), width: "68px", render: cellNumber, visible: true, sortable: true },
      { key: "title", label: t("tasks.title"), width: "24%", render: cellTitle, visible: true, sortable: true },
      { key: "project", label: t("tasks.project"), render: cellProject, visible: true, sortable: true },
      { key: "status", label: t("common.status"), render: cellStatus, visible: true, sortable: true },
      { key: "priority", label: t("common.priority"), render: cellPriority, visible: true, sortable: true },
      { key: "assignees", label: t("tasks.assignees"), render: cellAssignees, visible: true },
      { key: "createdBy", label: t("tasks.createdBy"), render: cellCreator, visible: true, sortable: true },
      // After the two "who" columns on purpose: assignee and creator belong
      // together, and the network is a different kind of fact again.
      { key: "dependencies", label: t("deps.title"), width: "210px", render: cellDependencies, visible: true },
      { key: "dueDate", label: t("tasks.dueDate"), render: cellDue, visible: true, sortable: true },
      // hidden for now: the estimate stays in the data and in the export, it is just
  // off the table; flip visible to true to bring the column back
  { key: "estimatedHours", label: t("tasks.estimated"), render: cellEst, visible: false, sortable: true },
      { key: "actualHours", label: t("tasks.actual"), render: cellActual, visible: false, sortable: true },
      { key: "progress", label: t("tasks.progress"), width: "120px", render: cellProgress, visible: true, sortable: true }
    ];
  }

  function personalView() {
    return state.personal && !state.scope && !!PMS.auth.currentUser();
  }

  function personalRank(row, user) {
    var created = row.createdByCloudUid && user.cloudUid
      ? row.createdByCloudUid === user.cloudUid
      : (user.id && row.createdBy === user.id) || (user.personId && row.createdByPersonId === user.personId);
    if (created) return 0;
    return user.personId && (row.assignees || []).includes(user.personId) ? 1 : 2;
  }

  function personalSubtasks(tasks) {
    var parents = new Map(tasks.map(function (task) { return [task.id, task]; }));
    return PMS.repos.subtasks.all().flatMap(function (subtask) {
      var parent = parents.get(subtask.taskId);
      if (!parent) return [];
      return [Object.assign({}, subtask, {
        subtaskParent: parent,
        parentTaskId: parent.id,
        projectId: parent.projectId,
        assignees: Array.isArray(subtask.assignees) ? subtask.assignees : parent.assignees
      })];
    });
  }

  function filteredRows() {
    var all = PMS.repos.tasks.all();
    var q = state.query;
    var eng = PMS.filterEngine;
    // build criteria
    var criteria = {
      search: q.search,
      projectId: q.projectId,
      personId: q.assigneeId,
      status: q.statusKey ? [q.statusKey] : [],
      priority: q.priorityKey ? [q.priorityKey] : [],
      from: q.from,
      to: q.to,
      startFrom: q.startFrom,
      startTo: q.startTo,
      lateOnly: q.lateOnly,
      blockedOnly: q.blockedOnly,
      criticalOnly: q.criticalOnly,
      mainOnly: q.mainOnly
    };
    if (state.scope) all = eng.dashboardTasks(all, state.scope,
      (PMS.auth.currentUser() || {}).personId, PMS.utils.todayISO());
    var user = PMS.auth.currentUser();
    if (personalView()) all = all.concat(personalSubtasks(all)).filter(function (row) { return personalRank(row, user) < 2; });
    var out = eng.filterTasks(all, criteria, PMS.store.data);
    // sort
    var sorted = eng.sortTasks(out, state.sortKey, state.sortDir, PMS.store.data);
    return personalView() ? sorted.sort(function (a, b) { return personalRank(a, user) - personalRank(b, user); }) : sorted;
  }

  function render(container) {
    container.innerHTML = "";
    var header = h("div.page-header");
    header.appendChild(h("h1", { text: t("tasks.title") }));
    var actions = h("div.actions");
    actions.appendChild(viewModeSwitcher("table"));
    if (PMS.auth ? (PMS.auth.can("tasks.write") || PMS.auth.canCreateTask()) : true) {
      actions.appendChild(h("button.btn.btn-primary", { text: "+ " + t("tasks.newTask"), on: { click: function () { PMS.editors.openTaskEditor(null, {}); } } }));
    }
    header.appendChild(actions);
    container.appendChild(header);
    if (!state.scope && PMS.auth.currentUser()) {
      var scopeControl = h("div.task-scope-control");
      var options = h("div.segmented.task-scope-options", {
        attrs: { role: "group", "aria-label": t("tasks.taskScope") }
      });
      [true, false].forEach(function (personal) {
        var selected = state.personal === personal;
        options.appendChild(h("button" + (selected ? ".active" : ""), {
          type: "button", text: t(personal ? "tasks.myTasksFilter" : "tasks.allTasksFilter"),
          attrs: { "aria-pressed": String(selected) },
          on: { click: function () {
            if (selected) return;
            state.personal = personal;
            if (!personal) state.query = {};
            render(container);
            container.querySelector('.task-scope-options [aria-pressed="true"]').focus();
          } }
        }));
      });
      scopeControl.appendChild(options);
      if (state.personal) scopeControl.appendChild(h("span.task-scope-hint", { text: t("tasks.myTasksHint") }));
      container.appendChild(scopeControl);
    }
    if (state.scope) {
      var scopeLabels = { mine: "dashboard.mineToday", overdue: "dashboard.kpiOverdue", week: "dashboard.kpiDueThisWeek" };
      container.appendChild(h("div.toolbar", [
        h("strong", { text: t(scopeLabels[state.scope]) }),
        h("a.btn.btn-sm", { attrs: { href: "#/tasks" }, text: t("tasks.title") })
      ]));
    }

    // collapsible filter bar (hidden by default; auto-expands while filters are active)
    function activeFilterCount(q) {
      var n = 0;
      q = q || {};
      ["search", "projectId", "statusKey", "priorityKey", "assigneeId",
        "from", "to", "startFrom", "startTo"].forEach(function (k) { if (q[k]) n++; });
      ["lateOnly", "blockedOnly", "criticalOnly", "mainOnly"].forEach(function (k) { if (q[k]) n++; });
      return n;
    }
    var actCount = activeFilterCount(state.query);
    var filterArea = h("div.filter-area");
    var filterOpen = actCount > 0; // default: collapsed unless a filter is already applied
    var toggleBtn = h("button.btn.btn-sm.filter-toggle" + (actCount ? ".active" : ""), {
      text: t("tasks.filters") + (actCount ? " (" + actCount + ")" : "") + (filterOpen ? " ▴" : " ▾"),
      on: { click: function () {
        filterOpen = !filterOpen;
        filterBar.classList.toggle("collapsed", !filterOpen);
        toggleBtn.textContent = t("tasks.filters") + (actCount ? " (" + actCount + ")" : "") + (filterOpen ? " ▴" : " ▾");
      } }
    });
    filterArea.appendChild(toggleBtn);
    var filterBar = PMS.taskFilter.build({
      query: state.query,
      onApply: function (f) {
        state.query = f;
        render(container);
      }
    });
    if (!filterOpen) filterBar.classList.add("collapsed");
    filterArea.appendChild(filterBar);
    container.appendChild(filterArea);

    // toolbar: grouping + columns + export
    var toolbar = h("div.toolbar");
    if (!personalView()) {
      toolbar.appendChild(h("span.u-muted", { text: t("tasks.groupBy") }));
      var groupSel = h("select.select", { on: { change: function (e) { state.group = e.target.value; render(container); } } });
      groupSel.appendChild(h("option", { value: "none", text: "—" }));
      groupSel.appendChild(h("option", { value: "project", text: t("tasks.project") }));
      groupSel.appendChild(h("option", { value: "status", text: t("common.status") }));
      groupSel.appendChild(h("option", { value: "priority", text: t("common.priority") }));
      groupSel.value = state.group;
      toolbar.appendChild(groupSel);

      toolbar.appendChild(h("button.btn.btn-sm.btn-ghost", {
        text: t("tasks.collapseAllSubtasks"),
        attrs: { title: t("tasks.collapseAllSubtasks") },
        on: { click: function () { setAllSubtasks(true); } }
      }));
      toolbar.appendChild(h("button.btn.btn-sm.btn-ghost", {
        text: t("tasks.expandAllSubtasks"),
        attrs: { title: t("tasks.expandAllSubtasks") },
        on: { click: function () { setAllSubtasks(false); } }
      }));
    }
    toolbar.appendChild(columnDropdown());
    toolbar.appendChild(h("button.btn.btn-sm.btn-ghost", { text: t("reports.exportCsv"), on: { click: exportCsv } }));
    toolbar.appendChild(h("span.grow"));
    toolbar.appendChild(h("span.u-muted", { text: t("common.savedFilters") + ":" }));
    toolbar.appendChild(savedFilterDropdown());
    toolbar.appendChild(h("button.btn.btn-sm.btn-ghost", { text: t("common.saveFilter"), on: { click: saveFilter } }));
    container.appendChild(toolbar);

    var networkNotice = PMS.vformat.networkNotice(PMS.dependencies.analyzeCached(PMS.store.data));
    if (networkNotice) container.appendChild(networkNotice);

    var rows = filteredRows();
    var compact = window.matchMedia && window.matchMedia("(max-width: 640px)").matches;
    if (compact) {
      container.appendChild(h("button.btn.btn-sm.task-layout-toggle", {
        type: "button",
        text: t(state.mobileTable ? "tasks.cardLayout" : "tasks.viewTable"),
        on: { click: function () { state.mobileTable = !state.mobileTable; render(container); } }
      }));
    }
    if (compact && !state.mobileTable) renderCards(container, rows);
    else container.appendChild(buildTable(rows));
  }

  function renderCards(container, rows) {
    var data = PMS.repos.scopedData();
    var numbers = PMS.utils.taskNumbers(data);
    var analysis = PMS.dependencies.analyzeCached(data);
    var cards = h("div.stack");
    var shown = 0;
    var more = h("button.btn", { type: "button", text: t("tasks.moreCards") });
    function appendPage() {
      rows.slice(shown, shown + 30).forEach(function (row) {
        cards.appendChild(h("article.card.card-body.stack", [
          h("button.btn.btn-ghost.task-card-title", { type: "button", text: row.title, on: {
            click: function () { PMS.taskDetail.open(row.subtaskParent ? row.subtaskParent.id : row.id); }
          } }),
          h("div.u-flex", { style: { gap: "12px", flexWrap: "wrap" } }, [
            PMS.vformat.statusBadge(row.status, "task"),
            h("span", { text: t("tasks.dueDate") + " · " + (PMS.utils.formatDate(row.dueDate, PMS.i18n) || "—") })
          ]),
          row.subtaskParent ? h("span.u-muted", { text: row.subtaskParent.title }) : dependencyCardInfo(row)
        ]));
      });
      shown += 30;
      more.hidden = shown >= rows.length;
    }
    function dependencyCardInfo(row) {
      var links = PMS.vformat.depSummary(data, row, numbers);
      var markers = PMS.vformat.depMarkers(data, row, analysis);
      if (!links.childElementCount && !markers.length) return null;
      return h("div.stack", [links].concat(markers));
    }

    more.addEventListener("click", appendPage);
    container.appendChild(cards);
    container.appendChild(more);
    if (!rows.length) cards.appendChild(h("p.u-muted", { text: t("tasks.noCards") }));
    appendPage();
  }

  function buildTable(rows) {
    var columns = state.columns || defaultColumns();
    var visible = columns.filter(function (c) { return c.visible !== false; });
    var template = visible.map(function (col) { return col.width || "1fr"; }).join(" ");
    var scroll = h("div.vt-scroll", { style: { maxHeight: "calc(100vh - 320px)", minHeight: "300px" } });
    // Ranked once per paint, not once per cell: the list is virtualized and
    // recomputes on every scroll tick.
    numberMap = PMS.utils.taskNumbers(PMS.store.data);
    // Same reasoning for the network: one analysis for the whole render. It is
    // cached on the data version inside the service too, so this is just
    // handing the same answer to the row builders.
    dependencyData = PMS.repos.scopedData();
    netAnalysis = PMS.dependencies.analyzeCached(dependencyData);

    // Header (grid, sticky)
    var head = h("div.vt-head", { style: { gridTemplateColumns: template } });
    visible.forEach(function (col) {
      var th = h("div.vt-th" + (col.sortable ? ".sortable" : "") + (state.sortKey === col.key ? (state.sortDir === "asc" ? ".sort-asc" : ".sort-desc") : ""), {
        on: col.sortable ? { click: function () { sortBy(col.key); } } : null
      });
      th.appendChild(h("span", { text: col.label }));
      if (col.sortable) {
        var arrow = state.sortKey === col.key ? (state.sortDir === "asc" ? " ▴" : " ▾") : " ↕";
        th.appendChild(h("span.sort-arrow", { text: arrow }));
      }
      head.appendChild(th);
    });
    scroll.appendChild(head);

    var body = h("div.vt-body");
    scroll.appendChild(body);

    var ROW_H = 44;      // a main task row
    var SUB_H = 34;      // a nested sub-task row
    var GROUP_H = 34;    // a group header
    var dataRows = rows;

    // Child rows must match the same criteria as their parents are tested against.
    var matchingIds = new Set(dataRows.map(function (row) { return row.id; }));
    function childrenOf(parentId) {
      return PMS.repos.tasks.children(parentId).slice().sort(function (a, b) {
        var byStatus = String(a.status || "").localeCompare(String(b.status || ""));
        if (byStatus) return byStatus;
        return String(a.title || "").localeCompare(String(b.title || ""));
      });
    }

    // Flattens the list into absolutely-positionable items. Sub-tasks are
    // emitted right under their parent so they read as a nested block; every
    // task that has children gets a chevron to collapse/expand that block.
    function buildVisual() {
      var visual = [];
      function push(task, depth) {
        var kids = childrenOf(task.id).filter(function (child) { return matchingIds.has(child.id); });
        var collapsed = isCollapsed(task.id);
        visual.push({
          type: "row", row: task, depth: depth,
          height: depth === 0 ? ROW_H : SUB_H,
          hasKids: kids.length > 0, isCollapsed: collapsed, kidCount: kids.length
        });
        // Folded: the sub-task block is not in the list at all, not just hidden
        // behind a toggle that has to be found.
        if (collapsed) return;
        kids.forEach(function (k) { push(k, depth + 1); });
      }
      // A sub-task with no parent here (filtered out, or in another view's data)
      // still needs to be visible, so it is promoted to a row of its own. The test
      // is whether the parent exists at all, NOT whether the parent emitted it: a
      // collapsed parent deliberately emits nothing, and promoting its kids would
      // defeat the fold and re-list them as top-level tasks.
      var present = {};
      dataRows.forEach(function (r) { present[r.id] = true; });
      if (personalView()) {
        dataRows.forEach(function (row) {
          visual.push({ type: "row", row: row, depth: row.parentTaskId ? 1 : 0,
            height: row.parentTaskId ? SUB_H : ROW_H });
        });
      } else if (!state.group || state.group === "none") {
        dataRows.filter(function (r) { return !r.parentTaskId; }).forEach(function (r) { push(r, 0); });
        dataRows.filter(function (r) { return !!r.parentTaskId; }).forEach(function (r) {
          if (!present[r.parentTaskId]) push(r, 0);
        });
      } else {
        var groups = {};
        dataRows.forEach(function (r) {
          var g = groupKey(r);
          (groups[g] = groups[g] || []).push(r);
        });
        Object.keys(groups).forEach(function (g) {
          visual.push({ type: "group", label: g, height: GROUP_H });
          groups[g].filter(function (r) { return !r.parentTaskId; }).forEach(function (r) { push(r, 0); });
          groups[g].filter(function (r) { return !!r.parentTaskId; }).forEach(function (r) {
            if (!present[r.parentTaskId]) push(r, 0);
          });
        });
      }
      // cumulative offsets (rows have different heights)
      var top = 0;
      visual.forEach(function (item) { item.top = top; top += item.height; });
      return visual;
    }

    function paint() {
      var visual = buildVisual();
      body.innerHTML = "";
      var total = visual.length ? visual[visual.length - 1].top + visual[visual.length - 1].height : 0;
      body.style.height = total + "px";

      var scrollTop = scroll.scrollTop || 0;
      var viewH = scroll.clientHeight || 500;
      // rows are 34-44px tall, so average to pick a safe window, then overscan
      // by 8 items so scrolling never shows a gap
      var avg = visual.length ? total / visual.length : ROW_H;
      var start = 0, end = visual.length;
      if (avg > 0) {
        start = Math.max(0, Math.floor(scrollTop / avg) - 8);
        end = Math.min(visual.length, Math.ceil((scrollTop + viewH) / avg) + 8);
      }

      for (var i = start; i < end; i++) {
        var item = visual[i];
        var el;
        if (item.type === "group") {
          el = h("div.vt-group", { text: item.label });
        } else {
          el = renderRow(item.row, visible, item);
          el.style.gridTemplateColumns = template;
        }
        el.style.top = item.top + "px";
        el.style.height = item.height + "px";
        body.appendChild(el);
      }
    }

    paint();
    scroll.addEventListener("scroll", function () { paint(); });
    return scroll;
  }

  function renderRow(row, visible, item) {
    var depth = item ? item.depth : 0;
    // The critical path is marked on the row as well as in its own cell: the
    // cell says which task it is, the row says how far down the list to look.
    var rowEl = h("div.vt-row" + (depth ? ".vt-row-sub" : "") + (item && item.isCollapsed ? ".vt-row-collapsed" : "")
      + (PMS.dependencies.isCritical(netAnalysis, row.id) ? ".is-critical" : ""), {
      dataset: { id: row.id, depth: depth },
      attrs: { title: t("tasks.doubleClickForDetails") }
    });
    if (depth) {
      // guide rail that makes the nesting obvious at a glance
      rowEl.style.paddingInlineStart = (8 + (depth - 1) * 18) + "px";
    }
    visible.forEach(function (col) {
      var cell = h("div.vt-td" + (col.key === "status" || col.key === "dependencies" ? ".vt-td-compact" : ""));
      if (col.render) cell.appendChild(col.render(row, rowEl, item));
      else cell.textContent = "";
      rowEl.appendChild(cell);
    });
    // Double click reads the task, it does not edit it. Opening straight into the
    // editor meant a stray double click on a row you only meant to look at could
    // start rewriting it; the detail view carries an explicit Edit button, and the
    // row's own pencil still goes straight to the editor.
    rowEl.addEventListener("dblclick", function () {
      PMS.taskDetail.open(row.subtaskParent ? row.subtaskParent.id : row.id);
    });
    return rowEl;
  }

  // collapse/expand chevron for a task that owns sub-tasks
  function subtaskToggle(row, item) {
    var btn = h("button.vt-twisty" + (item.isCollapsed ? ".collapsed" : ""), {
      text: "▾",
      attrs: { title: item.isCollapsed ? t("tasks.expandSubtasks") : t("tasks.collapseSubtasks"), "aria-label": t("tasks.subtasks") },
      on: {
        click: function (e) {
          e.stopPropagation();
          setCollapsed(row.id, !isCollapsed(row.id));
          PMS.router.handle();
        }
      }
    });
    return btn;
  }

  function cellTitle(row, tr, item) {
    var cell = h("span.u-flex", { style: { gap: "8px" } });
    var titleWrap = h("span.u-flex", { style: { gap: "6px", minWidth: "0" } });
    // collapse/expand control for the sub-task block of this task
    if (item && item.hasKids) titleWrap.appendChild(subtaskToggle(row, item));
    else if (item && item.depth) titleWrap.appendChild(h("span.vt-twisty.vt-twisty-leaf", { text: "•" }));
    titleWrap.appendChild(h("span.u-ellipsis", { text: row.title }));
    if (row.subtaskParent) {
      titleWrap.appendChild(h("span.chip.u-ellipsis", { text: row.subtaskParent.title }));
      cell.appendChild(titleWrap);
      return cell;
    }
    if (item && item.hasKids) {
      titleWrap.appendChild(h("span.badge", {
        text: (item.isCollapsed ? "▸ " : "▾ ") + item.kidCount
      }));
    }
    var linkCount = (row.linkedTaskIds || []).length;
    if (linkCount) {
      titleWrap.appendChild(h("span.chip", {
        text: "🔗" + linkCount,
        attrs: { title: t("tasks.linkedTasks") },
        on: { click: function (e) { e.stopPropagation(); } }
      }));
    }
    if (row.meetingId) {
      var mtg = PMS.repos.meetings.get(row.meetingId);
      titleWrap.appendChild(h("span.chip.chip-meeting", {
        text: "🗓" + (mtg ? " " + (mtg.title || "") : ""),
        attrs: { title: t("tasks.fromMeeting") },
        on: { click: function (e) { e.stopPropagation(); if (PMS.meetings) PMS.meetings.openDetail(row.meetingId); } }
      }));
    }
    if (row.tags && row.tags.length) titleWrap.appendChild(h("span.chip", { text: row.tags[0] }));
    cell.appendChild(titleWrap);
    if (PMS.auth ? PMS.auth.canEditTask(row) : true) {
      var editBtn = h("button.btn.btn-sm.btn-icon.btn-ghost", {
        text: "✎",
        attrs: { title: t("tasks.editTask") },
        on: { click: function (e) { e.stopPropagation(); PMS.editors.openTaskEditor(row, {}); } }
      });
      cell.appendChild(editBtn);
    }
    return cell;
  }

  function setAllSubtasks(collapsed) {
    // Set the default rather than writing an entry per task: the list is long and
    // the per-task map is only for the ones the user then touches.
    state.defaultCollapsed = !!collapsed;
    state.collapsed = {};
    render(currentContainer());
  }

  function cellProject(row) {
    var p = PMS.repos.projects.get(row.projectId);
    return h("span", { text: p ? p.name : "—" });
  }

  function cellStatus(row) {
    if (row.subtaskParent) return PMS.vformat.statusBadge(row.status, "task");
    var statuses = PMS.store.data.taskStatuses || [];
    var sel = h("select.select.vt-status", { value: row.status });
    sel.style.width = "100%";
    sel.style.fontSize = "12px";
    sel.style.padding = "1px 6px";
    if (!statuses.some(function (s) { return s.key === row.status; })) {
      sel.appendChild(h("option", { value: row.status, text: row.status }));
    }
    statuses.forEach(function (s) {
      sel.appendChild(h("option", { value: s.key, text: PMS.i18n.trilingual(s.name)(s.name) }));
    });
    sel.value = row.status;
    var cur = statuses.find(function (s) { return s.key === row.status; });
    if (cur) { sel.style.color = cur.color; sel.style.background = PMS.vformat.hexToSoft(cur.color); }
    // admins: any task; managers additionally re-status tasks inside the
    // projects they manage; members only their own assigned tasks
    var mayStatus = PMS.auth ? PMS.auth.canChangeStatus(row) : true;
    if (!mayStatus) sel.disabled = true;
    sel.addEventListener("change", function () {
      if (sel.value === row.status) return;
      if (PMS.auth && !PMS.auth.canChangeStatus(row)) { PMS.toast.show(PMS.i18n.t("auth.forbidden"), "error"); sel.value = row.status; return; }
      // refuses "done" while sub-tasks are open, and refuses any forward move
      // while a dependency still holds the task, so snap the control back
      var changed = PMS.repos.tasks.setStatus(row.id, sel.value);
      if (changed && typeof changed.then === "function") {
        sel.value = row.status;
        sel.disabled = true;
        changed.then(function () { sel.disabled = false; });
      } else if (changed && changed.error) sel.value = row.status;
    });
    return sel;
  }

  function statusName(key) {
    var s = (PMS.store.data.taskStatuses || []).find(function (x) { return x.key === key; });
    return s ? PMS.i18n.trilingual(s.name)(s.name) : key;
  }

  function cellPriority(row) { return PMS.vformat.priorityBadge(row.priority); }

  // Assignees are READ-ONLY here: assignment is edited in the task editor
  // (double click the row), never inline in the table.
  function cellAssignees(row) {
    var wrap = h("span.u-flex.vt-assignees", { style: { gap: "4px" }, attrs: { title: t("tasks.assigneesReadOnly") } });
    (row.assignees || []).forEach(function (pid) {
      var p = PMS.repos.people.get(pid);
      if (p) wrap.appendChild(PMS.vformat.avatar(p));
    });
    if (!wrap.childNodes.length) wrap.appendChild(h("span.u-muted", { text: "—" }));
    return wrap;
  }

  function cellCreator(row) {
    var chip = PMS.vformat.creatorChip(row);
    if (chip) return chip;
    return h("span.u-muted", { text: "-" });
  }

  function cellDependencies(row) {
    var data = dependencyData;
    var deps = PMS.dependencies;
    var predecessors = deps.predecessors(row);
    var successors = deps.successors(data, row.id);
    var critical = deps.isCritical(netAnalysis, row.id);
    if (!predecessors.length && !successors.length && !critical) return h("span.u-muted", { text: "—" });

    var blockers = deps.blocking(data, row, "done");
    var holdsStart = blockers.some(function (link) { return link.dep.type === "FS" || link.dep.type === "SS"; });
    var hold = holdsStart ? "deps.startHeld" : blockers.length ? "deps.finishHeld" : "";
    var summary = hold ? t(hold) : t("deps.linkCount", { n: predecessors.length + successors.length });
    if (critical && !predecessors.length && !successors.length) summary = t("deps.critical");
    return h("button.btn.btn-sm.task-deps-button" + (hold ? ".task-deps-held" : ""), {
      type: "button", text: summary,
      attrs: { "aria-label": t("deps.detailsFor", { task: row.title }) + " · " + summary, "aria-haspopup": "dialog" },
      on: { click: function () { openDependencies(row, data, predecessors, successors, hold, critical); } }
    });
  }

  function openDependencies(row, data, predecessors, successors, hold, critical) {
    var deps = PMS.dependencies;
    var tasksById = new Map((data.tasks || []).map(function (task) { return [task.id, task]; }));
    var body = h("div.stack");
    if (hold) body.appendChild(h("p.u-bold", { text: t(hold) }));
    if (critical) body.appendChild(h("p.u-muted", { text: t(netAnalysis.estimated ? "deps.criticalEstimate" : "deps.critical") }));
    function section(key, links, incoming) {
      if (!links.length) return;
      var list = h("ul.task-deps-list");
      links.forEach(function (link) {
        var task = link.task;
        var dep = link.dep;
        var pred = incoming ? task : row;
        var succ = incoming ? row : task;
        var schedule = task ? deps.isSatisfied(dep, pred, succ) : null;
        var number = task && numberMap[task.id];
        var item = h("li.task-deps-item");
        item.appendChild(PMS.vformat.depChip(dep, number, {
          taskName: task ? task.title : t("deps.missingTask"),
          broken: schedule === false,
          done: !!task && deps.gateOpen(data, dep, pred),
          onClick: task ? function () { PMS.modal.close(); PMS.taskDetail.open(task.id); } : null
        }));
        if (task) item.appendChild(h("span.u-muted", {
          text: t(deps.gateOpen(data, dep, pred) ? "deps.gateMet" : "deps.gatePending")
        }));
        list.appendChild(item);
      });
      body.appendChild(h("section.stack", [h("h3", { text: t(key) }), list]));
    }
    section("deps.predecessor", predecessors.map(function (dep) { return { dep: dep, task: tasksById.get(dep.id) }; }), true);
    section("deps.successor", successors, false);
    PMS.modal.open({
      title: t("deps.detailsFor", { task: row.title }),
      content: body,
      footer: [{ label: t("common.close"), onClick: PMS.modal.close }]
    });
  }

  function cellDue(row) {
    var late = row.dueDate && row.dueDate < PMS.utils.todayISO() && row.status !== "done";
    var el = h("span", { text: PMS.utils.formatDate(row.dueDate, PMS.i18n) });
    if (late) { el.style.color = "var(--danger)"; el.classList.add("u-bold"); }
    return el;
  }

  function cellEst(row) { return h("span", { text: PMS.utils.hours(row.estimatedHours, PMS.i18n) }); }

  function cellActual(row) { return h("span", { text: PMS.utils.hours(row.actualHours, PMS.i18n) }); }

  function cellProgress(row) {
    var d = PMS.store.data;
    var p = row.subtaskParent ? Number(row.progress) || 0 : PMS.programProgress.taskProgress(d, row);
    var st = (d.taskStatuses || []).find(function (s) { return s.key === row.status; });
    var color = st && st.color ? st.color : "var(--primary)";
    var wrap = h("span.u-flex", { style: { gap: "6px" } });
    var track = h("div.progress-track", { style: { width: "64px", height: "6px" } });
    track.appendChild(h("div.progress-fill", { style: { width: Math.floor(p) + "%", background: color } }));
    wrap.appendChild(track);
    wrap.appendChild(h("span.progress-label", { text: PMS.utils.pctBand(p) }));
    return wrap;
  }

  function groupKey(row) {
    if (state.group === "project") { var p = PMS.repos.projects.get(row.projectId); return p ? p.name : "—"; }
    if (state.group === "status") { var s = (PMS.store.data.taskStatuses || []).find(function (x) { return x.key === row.status; }); return s ? PMS.i18n.trilingual(s.name)(s.name) : row.status; }
    if (state.group === "priority") { var pr = (PMS.store.data.priorities || []).find(function (x) { return x.key === row.priority; }); return pr ? PMS.i18n.trilingual(pr.name)(pr.name) : row.priority; }
    return "—";
  }

  function sortBy(key) {
    if (state.sortKey === key) state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
    else { state.sortKey = key; state.sortDir = "asc"; }
    PMS.router.handle();
  }

  function columnDropdown() {
    var btn = h("button.btn.btn-sm.btn-ghost", { text: t("tasks.columns") + " ▾" });
    btn.addEventListener("click", function () {
      var columns = state.columns || (state.columns = defaultColumns());
      var items = columns.map(function (col) {
        return {
          label: (col.visible !== false ? "✓ " : "   ") + col.label,
          onClick: function () { col.visible = col.visible === false ? true : false; render(currentContainer()); }
        };
      });
      PMS.dropdown.attach(btn, items);
    });
    return btn;
  }

  function savedFilterDropdown() {
    var btn = h("button.btn.btn-sm.btn-ghost", { text: t("common.savedFilters") + " ▾" });
    btn.addEventListener("click", function () {
      var saved = PMS.repos.savedFilters.all();
      var items = saved.map(function (f) {
        return {
          label: f.name,
          onClick: function () { state.query = f.query; render(currentContainer()); }
        };
      });
      if (!items.length) items.push({ header: t("common.noResults") });
      PMS.dropdown.attach(btn, items);
    });
    return btn;
  }

  function saveFilter() {
    var name = prompt(t("common.saveFilter") + ":");
    if (!name) return;
    PMS.repos.savedFilters.add({ name: name, query: state.query, type: "task" });
    PMS.toast.show(t("common.saveFilter") + " ✓", "success");
  }

  function exportCsv() {
    var rows = filteredRows();
    var cols = ["title", "status", "priority", "dueDate", "estimatedHours", "actualHours", "progress"];
    var data = rows.map(function (r) {
      var p = PMS.repos.projects.get(r.projectId);
      return {
        title: r.title, project: p ? p.name : "", status: r.status, priority: r.priority,
        dueDate: r.dueDate, estimatedHours: r.estimatedHours, actualHours: r.actualHours,
        progress: r.subtaskParent ? r.progress : PMS.programProgress.taskProgress(PMS.store.data, r)
      };
    });
    PMS.exportService.downloadCSV("tasks.csv", data, ["title", "project", "status", "priority", "dueDate", "estimatedHours", "actualHours", "progress"]);
  }

  function currentContainer() { return document.getElementById("view-root"); }

  // Shared view-mode switcher across task views
  function viewModeSwitcher(active) {
    var wrap = h("div.segmented");
    [["table", t("tasks.viewTable"), "/tasks"], ["kanban", t("tasks.viewKanban"), "/tasks/kanban"], ["gantt", t("tasks.viewGantt"), "/tasks/gantt"], ["calendar", t("tasks.viewCalendar"), "/tasks/calendar"]].forEach(function (m) {
      var b = h("button" + (active === m[0] ? ".active" : ""), { text: m[1], on: { click: function () { PMS.router.navigate(m[2]); } } });
      wrap.appendChild(b);
    });
    return wrap;
  }

  PMS.taskModeSwitcher = viewModeSwitcher;

  var view = {
    id: "tasks",
    path: "/tasks",
    titleKey: "nav.tasks",
    icon: "☑",
    nav: true,
    render: function (container, params) {
      var user = PMS.auth.currentUser();
      var account = user && (user.cloudUid || user.id);
      if (state.account !== account) {
        state.account = account;
        state.personal = true;
        state.query = {};
      }
      var scope = params && params.scope;
      scope = ["mine", "overdue", "week"].includes(scope) ? scope : "";
      if (scope !== state.scope) state.query = {};
      state.scope = scope;
      if (params && params.q !== undefined) {
        state.query.search = params.q || "";
      }
      render(container);
      var off = PMS.bus.on("store:changed", function (event) {
        if (PMS.router.current.indexOf("/tasks") !== 0 || !PMS.dom.affects(event,
          ["tasks", "subtasks", "projects", "meetings", "people", "departments", "users", "settings", "taskStatuses", "priorities", "customFieldDefs", "savedFilters"])) return;
        PMS.dom.refresh(container, function () { render(container); });
      });
      return function () {
        off();
        if (PMS.router.current !== "/tasks") state.personal = true;
      };
    }
  };

  PMS.registry.registerView(view);
  PMS.router.register("/tasks", "tasks");
})(window.PMS);
