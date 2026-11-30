import { googleAccessToken, googleClients } from "./google.mjs";
import engine from "../../functions/dependency-engine.js";

const checkpointPath = "zms_notification_worker/checkpoint";

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}

async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(stable(value)));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function taskSummary(task) {
  const { title, status, dueDate, projectId, assignees, createdByCloudUid, createdByPersonId } = task;
  return { title: title || "", status: status || "todo", dueDate: dueDate || "", projectId: projectId || "",
    assignees: Array.isArray(assignees) ? assignees : [], createdByCloudUid: createdByCloudUid || "", createdByPersonId: createdByPersonId || "" };
}

export async function cycle(db, now) {
  const [prior, tasks, subtasks, statuses] = await Promise.all([
    db.get(checkpointPath), db.list("zms_tasks"), db.list("zms_subtasks"), db.get("zms_taskStatuses/data")
  ]);
  const data = { tasks, subtasks, taskStatuses: statuses?.items || [] };
  const previous = new Map(prior ? JSON.parse(prior.state) : []);
  const current = new Map();
  const events = [];
  const today = now.toISOString().slice(0, 10);
  for (const task of tasks) {
    const old = previous.get(task.id);
    const summary = { ...taskSummary(task),
      blocked: !!task.dependencies?.length && engine.dependencies.isBlocked(data, task) };
    current.set(task.id, summary);
    if (old?.blocked && !summary.blocked && !engine.dependencies.isTaskDone(data, task)) {
      events.push([task.id, summary, "unblocked", prior.updateTime]);
    }
    if (summary.dueDate && summary.dueDate < today && !engine.dependencies.isTaskDone(data, task)) {
      // Once per deadline. Revisit when the due date changes, or a completed task reopens.
      if (!old || old.dueDate !== summary.dueDate || old.status === "done" || !old.overdue) {
        events.push([task.id, summary, "overdue", summary.dueDate]);
      }
      summary.overdue = true;
    }
  }
  const state = JSON.stringify([...current]);
  if (new TextEncoder().encode(state).byteLength > 900000) throw new Error("Notification checkpoint exceeds supported size");

  await deliver(db, now, events);

  if (prior?.state !== state) await db.checkpoint(checkpointPath, prior, state);
}

async function deliver(db, now, events) {
  if (!events.length) return;
  const [users, projects, devices] = await Promise.all([
    db.list("zms_auth_users"), db.list("zms_projects"), db.list("zms_notification_devices")
  ]);
  const managers = new Map(projects.map(project => [project.id, project.managerId]));
  const items = [];
  for (const [taskId, task, kind, revision, occurredAt] of events) {
    const manager = managers.get(task.projectId);
    const key = await digest([taskId, kind, revision]);
    for (const user of users) {
      if (user.active === false) continue;
      const person = user.personId;
      const author = task.createdByCloudUid === user.id || (person && task.createdByPersonId === person);
      const assignee = person && task.assignees.includes(person);
      const owner = person && person === manager && ["admin", "manager"].includes(user.role);
      if (!author && !assignee && !owner) continue;
      items.push({
        uid: user.id, key,
        path: "zms_notification_inboxes/" + user.id + "/items/" + key,
        value: { kind, taskId, title: task.title, read: false, createdAt: occurredAt || now.toISOString(),
          ...(kind === "statusChanged" ? { status: task.status } : {}) }
      });
    }
  }
  const created = await db.createInboxItems(items);
  const newestByUser = new Map(created.map(item => [item.uid, item.key]));
  const targets = devices.filter(device => newestByUser.has(device.uid));
  // One device signal covers all inbox items for that user in a scan.
  // The small cap leaves room under the free per-invocation subrequest limit.
  for (const device of targets.slice(0, 12)) {
    try {
      if (await db.push(device.id, newestByUser.get(device.uid)) === false) await db.removeDevice(device);
    } catch (error) {
      console.warn("Optional device delivery failed:", error.message);
    }
  }
  if (targets.length > 12) console.warn("Device delivery limit reached; all inbox items were kept.");
}

export async function processEvents(db, now) {
  const rows = await db.pendingEvents();
  const seen = new Set();
  const events = [];
  for (const event of rows) {
    const identity = JSON.stringify([event.taskId, event.kind, event.createdAt]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    events.push([event.taskId, taskSummary(event.task), event.kind, event.createdAt, event.createdAt]);
  }
  await deliver(db, now, events);
  await db.acknowledgeEvents(rows);
}

export default {
  async scheduled(controller, env) {
    const token = await googleAccessToken(env);
    const db = googleClients(env.FIREBASE_PROJECT_ID, token);
    const now = new Date(controller.scheduledTime);
    await processEvents(db, now);
    if (now.getUTCMinutes() === 0) await cycle(db, now);
  }
};
