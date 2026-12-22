import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const TASK_PRIORITIES = new Set(['high', 'med', 'low']);
const TASK_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TASK_NULLABLE_FIELDS = ['priority', 'due', 'est', 'note', 'assignee_node', 'doneAt'];

export function normalizeTask(task) {
  const normalized = {
    ...task,
    project: task?.project || null,
  };
  for (const field of TASK_NULLABLE_FIELDS) {
    if (normalized[field] === undefined) normalized[field] = null;
  }
  return normalized;
}

export function validateTaskMetadata(input = {}, { partial = false } = {}) {
  const errors = [];
  const out = {};
  const has = (field) => Object.prototype.hasOwnProperty.call(input, field);

  if (!partial || has('priority')) {
    const value = input.priority;
    if (value === undefined || value === null || value === '') {
      out.priority = null;
    } else if (TASK_PRIORITIES.has(value)) {
      out.priority = value;
    } else {
      errors.push('priority must be high, med, low, or null');
    }
  }

  if (!partial || has('due')) {
    const value = input.due;
    if (value === undefined || value === null || value === '') {
      out.due = null;
    } else if (value === 'today' || value === 'tomorrow' || (typeof value === 'string' && TASK_ISO_DATE_RE.test(value))) {
      out.due = value;
    } else {
      errors.push('due must be today, tomorrow, an ISO date, or null');
    }
  }

  if (!partial || has('est')) {
    const value = input.est;
    if (value === undefined || value === null) {
      out.est = null;
    } else if (typeof value === 'string' && value.length <= 20) {
      out.est = value;
    } else {
      errors.push('est must be a string up to 20 characters, or null');
    }
  }

  if (!partial || has('note')) {
    const value = input.note;
    if (value === undefined || value === null) {
      out.note = null;
    } else if (typeof value === 'string' && value.length <= 2000) {
      out.note = value;
    } else {
      errors.push('note must be a string up to 2000 characters, or null');
    }
  }

  if (!partial || has('assignee_node')) {
    const value = input.assignee_node;
    if (value === undefined || value === null || value === '') {
      out.assignee_node = null;
    } else if (typeof value === 'string' && value.length <= 200) {
      out.assignee_node = value;
    } else {
      errors.push('assignee_node must be a string up to 200 characters, or null');
    }
  }

  if (has('doneAt')) {
    const value = input.doneAt;
    if (value === null) {
      out.doneAt = null;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out.doneAt = value;
    } else {
      errors.push('doneAt must be a finite number or null');
    }
  } else if (!partial) {
    out.doneAt = null;
  }

  return { ok: errors.length === 0, value: out, errors };
}

export function loadTasks(tasksPath) {
  try {
    if (existsSync(tasksPath)) {
      const data = JSON.parse(readFileSync(tasksPath, 'utf8'));
      return Array.isArray(data.tasks) ? data.tasks.map(normalizeTask) : [];
    }
  } catch {}
  return [];
}

export function saveTasks(tasksPath, tasks) {
  writeFileSync(tasksPath, JSON.stringify({ tasks }, null, 2), 'utf8');
}

export function registerTasksRoutes(app, requireLocalhost, tasksPath, broadcastEvent) {
  app.get('/tasks', requireLocalhost, (_req, res) => {
    res.json(loadTasks(tasksPath));
  });

  app.post('/tasks', requireLocalhost, (req, res) => {
    const { text, project } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'text is required' });
    if (project !== undefined && project !== null && typeof project !== 'string') return res.status(400).json({ error: 'project must be a string or null' });
    const metadata = validateTaskMetadata(req.body || {});
    if (!metadata.ok) return res.status(400).json({ error: metadata.errors.join('; ') });
    // #3438 — source attribution. MCP (chat/assistant) callers stamp source:'mcp';
    // every dashboard POST omits it and defaults to 'ui'. The dashboard uses this to
    // flash the tasks toggle only for assistant-created tasks.
    const rawSource = (req.body || {}).source;
    const source = rawSource === 'mcp' ? 'mcp' : 'ui';
    const tasks = loadTasks(tasksPath);
    const task = {
      id: `task_${Date.now()}_${Math.random().toString(36).slice(2,6)}`,
      text: text.trim(),
      done: false,
      project: project || null,
      createdAt: Date.now(),
      source,
      ...metadata.value,
      doneAt: null,
    };
    tasks.unshift(task);
    saveTasks(tasksPath, tasks);
    // #3438 — push a task-created event on the always-on SSE feed so the dashboard
    // can flash the tasks toggle even while the panel is closed. Best-effort: a
    // broadcast failure must never break task creation.
    if (typeof broadcastEvent === 'function') {
      try {
        broadcastEvent({ type: 'task-created', id: task.id, project: task.project, source: task.source, createdAt: task.createdAt });
      } catch { /* ignore broadcast failure */ }
    }
    res.json(task);
  });

  app.put('/tasks/:id', requireLocalhost, (req, res) => {
    const tasks = loadTasks(tasksPath);
    const idx = tasks.findIndex(t => t.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: 'Task not found' });
    const updates = req.body || {};
    const metadata = validateTaskMetadata(updates, { partial: true });
    if (!metadata.ok) return res.status(400).json({ error: metadata.errors.join('; ') });

    const updatedTask = { ...tasks[idx], ...metadata.value };
    if (updates.text !== undefined) {
      if (typeof updates.text !== 'string' || !updates.text.trim()) return res.status(400).json({ error: 'text must be a non-empty string' });
      updatedTask.text = updates.text.trim();
    }
    if (updates.project !== undefined) {
      if (updates.project !== null && typeof updates.project !== 'string') return res.status(400).json({ error: 'project must be a string or null' });
      updatedTask.project = updates.project || null;
    }
    if (updates.assignee_node !== undefined) {
      if (updates.assignee_node !== null && typeof updates.assignee_node !== 'string') return res.status(400).json({ error: 'assignee_node must be a string or null' });
      updatedTask.assignee_node = updates.assignee_node || null;
    }
    if (updates.done !== undefined) {
      if (typeof updates.done !== 'boolean') return res.status(400).json({ error: 'done must be a boolean' });
      const wasDone = tasks[idx].done === true;
      updatedTask.done = updates.done;
      if (!wasDone && updates.done === true && updatedTask.doneAt === null) updatedTask.doneAt = Date.now();
    }

    const nextTasks = tasks.map((task, taskIdx) => taskIdx === idx ? updatedTask : task);
    saveTasks(tasksPath, nextTasks);
    res.json(updatedTask);
  });

  app.delete('/tasks/:id', requireLocalhost, (_req, res) => {
    const tasks = loadTasks(tasksPath);
    const filtered = tasks.filter(t => t.id !== _req.params.id);
    saveTasks(tasksPath, filtered);
    res.json({ ok: true });
  });
}
