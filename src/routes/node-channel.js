import express from 'express';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

export const HANDOFF_MAX_FILES_PER_NODE = 100;
export const HANDOFF_MAX_FILE_BYTES = 256 * 1024;
export const HANDOFF_PAGE_SIZE = 20;
export const HANDOFF_PREVIEW_CHARS = 2_000;

function parseToolResult(result) {
  if (!result || typeof result !== 'object') throw Object.assign(new Error('Node tool returned no result'), { code: 'NODE_TOOL_EMPTY' });
  const text = Array.isArray(result.content)
    ? result.content.find((item) => item?.type === 'text')?.text
    : null;
  if (result.isError) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    throw Object.assign(new Error(parsed?.message || parsed?.error || text || 'Node tool failed'), { code: parsed?.error || 'NODE_TOOL_ERROR' });
  }
  if (typeof text !== 'string') return result;
  try { return JSON.parse(text); }
  catch { return text; }
}

function handoffName(value) {
  const name = String(value || '').trim().replace(/\\/g, '/').replace(/\.md$/i, '');
  return /^handoffs\/[^/]+$/i.test(name) && !name.includes('..') && !name.includes('\0') ? name : null;
}

function publicError(error) {
  return { error: error?.code || 'NODE_CHANNEL_ERROR', message: error?.message || String(error) };
}

function handoffError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function createLocalHandoffReader(contextDirectory) {
  const handoffDirectory = contextDirectory ? join(contextDirectory, 'handoffs') : null;

  const confinedFilePath = async (name) => {
    const safeName = handoffName(name);
    if (!safeName || !handoffDirectory) {
      throw handoffError('INVALID_HANDOFF_PATH', 'Handoff path is unavailable or invalid');
    }
    const root = await realpath(handoffDirectory);
    const target = await realpath(join(handoffDirectory, `${safeName.slice('handoffs/'.length)}.md`));
    if (dirname(target) !== root || !target.startsWith(`${root}${sep}`)) {
      throw handoffError('INVALID_HANDOFF_PATH', 'Handoff path escaped its allowed directory');
    }
    return target;
  };

  return {
    async list() {
      if (!handoffDirectory) throw handoffError('HANDOFF_PROJECT_UNAVAILABLE', 'Orbit project context is unavailable');
      let entries;
      try { entries = await readdir(handoffDirectory, { withFileTypes: true }); }
      catch (error) {
        if (error?.code === 'ENOENT') return { files: [] };
        throw error;
      }
      const names = entries
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
        .map((entry) => entry.name);
      if (names.length > HANDOFF_MAX_FILES_PER_NODE) {
        throw handoffError('HANDOFF_FILE_LIMIT_EXCEEDED', `Handoff directory exceeds ${HANDOFF_MAX_FILES_PER_NODE} files`);
      }
      const files = await Promise.all(names.map(async (filename) => {
        const fullPath = await confinedFilePath(`handoffs/${filename}`);
        const metadata = await stat(fullPath);
        return {
          source: 'project',
          name: `handoffs/${filename.replace(/\.md$/i, '')}`,
          title: filename.replace(/\.md$/i, ''),
          sizeBytes: metadata.size,
          lastModified: metadata.mtime.toISOString(),
        };
      }));
      return { files };
    },

    async read(name) {
      const fullPath = await confinedFilePath(name);
      const handle = await open(fullPath, 'r');
      try {
        const metadata = await handle.stat();
        if (metadata.size > HANDOFF_MAX_FILE_BYTES) {
          throw handoffError('HANDOFF_TOO_LARGE', `Handoff exceeds ${HANDOFF_MAX_FILE_BYTES} bytes`);
        }
        const buffer = Buffer.alloc(metadata.size);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    },
  };
}

export function mountNodeChannelRoutes(app, {
  requireLocalhost,
  listNodes,
  localHandoffReader,
  requestRemoteMcpTool,
  sendNodeNote,
  listNodeNotes,
  acknowledgeNodeNote,
  engageNodeNoteThread,
  getNodeNoteUnreadSummary,
  listPausedNodeThreads = () => [],
  log = () => {},
} = {}) {
  const handoffCache = new Map();

  const callNodeTool = async (node, tool, params) => {
    if (node.isLocal) {
      if (tool === 'orbit_list_context') return localHandoffReader.list();
      if (tool === 'orbit_get_context_file') return localHandoffReader.read(params.name);
      throw handoffError('NODE_TOOL_NOT_ALLOWED', `Local handoff reader does not support ${tool}`);
    }
    return parseToolResult(await requestRemoteMcpTool(node.nodeId, tool, params));
  };

  const normalizedNodes = () => (listNodes() || []).map((node) => ({
    ...node,
    nodeId: String(node.nodeId || node.node_id || node.id || '').trim().toLowerCase(),
    nodeLabel: String(node.nodeLabel || node.node_label || node.name || node.nodeName || node.nodeId || 'Node').trim(),
    isLocal: node.isLocal === true,
  })).filter((node) => node.nodeId);

  const loadManifest = async (node, refresh) => {
    const key = node.nodeId;
    if (!refresh && handoffCache.has(key)) return handoffCache.get(key);
    const listed = await callNodeTool(node, 'orbit_list_context', {
      project: 'orbit', subdirectory: 'handoffs', recursive: false,
    });
    const files = (Array.isArray(listed?.files) ? listed.files : [])
      .filter((file) => file?.source === 'project' && handoffName(file.name || file.filename))
      .map((file) => ({
        nodeId: node.nodeId,
        nodeLabel: node.nodeLabel,
        name: handoffName(file.name || file.filename),
        filename: `${handoffName(file.name || file.filename)}.md`,
        title: String(file.title || file.name || 'Handoff'),
        sizeBytes: Number(file.sizeBytes) || 0,
        lastModified: file.lastModified || null,
        tooLarge: Number(file.sizeBytes) > HANDOFF_MAX_FILE_BYTES,
        preview: null,
      }))
      .sort((left, right) => String(right.lastModified || '').localeCompare(String(left.lastModified || '')))
      .slice(0, HANDOFF_MAX_FILES_PER_NODE);
    const entry = { files, loadedAt: new Date().toISOString() };
    handoffCache.set(key, entry);
    return entry;
  };

  const loadPreview = async (node, file) => {
    if (file.preview !== null || file.tooLarge) return file;
    try {
      const content = await callNodeTool(node, 'orbit_get_context_file', { project: 'orbit', name: file.name });
      file.preview = String(content || '').slice(0, HANDOFF_PREVIEW_CHARS);
    } catch (error) {
      file.preview = '';
      file.previewError = error?.message || 'Preview unavailable';
    }
    return file;
  };

  app.get('/api/node-channel/summary', requireLocalhost, (_req, res) => {
    try { res.json({ ok: true, ...getNodeNoteUnreadSummary() }); }
    catch (error) { res.status(500).json({ ok: false, ...publicError(error), unreadNotes: 0 }); }
  });

  app.get('/api/node-channel/notes', requireLocalhost, (req, res) => {
    try {
      const result = listNodeNotes({
        unread: String(req.query.unread || '') === 'true',
        thread_id: req.query.thread_id || null,
        node: req.query.node || null,
        limit: req.query.limit,
        offset: req.query.offset,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({ ok: false, ...publicError(error), notes: [] });
    }
  });

  app.post('/api/node-channel/notes', requireLocalhost, express.json({ limit: '256kb' }), (req, res) => {
    try {
      const body = req.body || {};
      if (body.thread_id || body.threadId) engageNodeNoteThread(body.thread_id || body.threadId, { reason: 'reply' });
      res.status(201).json({ ok: true, ...sendNodeNote(body) });
    }
    catch (error) { res.status(400).json({ ok: false, ...publicError(error) }); }
  });

  app.post('/api/node-channel/notes/:noteId/ack', requireLocalhost, (req, res) => {
    try {
      const acknowledgement = acknowledgeNodeNote(req.params.noteId);
      const engagement = engageNodeNoteThread(acknowledgement.threadId, { reason: 'open' });
      res.json({ ok: true, acknowledgement, engagement });
    }
    catch (error) {
      res.status(error?.code === 'NOTE_NOT_FOUND' ? 404 : 400).json({ ok: false, ...publicError(error) });
    }
  });

  app.get('/api/node-channel/threads/paused', requireLocalhost, (_req, res) => {
    try { res.json({ ok: true, threads: listPausedNodeThreads() }); }
    catch (error) { res.status(500).json({ ok: false, ...publicError(error), threads: [] }); }
  });

  app.post('/api/node-channel/threads/:threadId/engage', requireLocalhost, express.json({ limit: '8kb' }), (req, res) => {
    try {
      res.json({ ok: true, ...engageNodeNoteThread(req.params.threadId, { reason: req.body?.reason || 'open' }) });
    } catch (error) {
      res.status(error?.code === 'THREAD_NOT_FOUND' ? 404 : 400).json({ ok: false, ...publicError(error) });
    }
  });

  app.get('/api/node-channel/handoffs', requireLocalhost, async (req, res) => {
    const refresh = String(req.query.refresh || '') === 'true';
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const requestedNode = String(req.query.node || '').trim().toLowerCase();
    try {
      const nodes = normalizedNodes().filter((node) => !requestedNode || node.nodeId === requestedNode);
      if (requestedNode && nodes.length === 0) return res.status(404).json({ ok: false, error: 'NODE_NOT_FOUND' });
      const manifests = await Promise.all(nodes.map(async (node) => {
        try { return { node, entry: await loadManifest(node, refresh) }; }
        catch (error) {
          log(`[node-channel] handoff manifest failed node=${node.nodeId} code=${error?.code || 'ERROR'}`);
          return { node, entry: { files: [], loadedAt: null }, error: publicError(error) };
        }
      }));
      const files = manifests.flatMap(({ entry }) => entry.files)
        .sort((left, right) => String(right.lastModified || '').localeCompare(String(left.lastModified || '')));
      const offset = (page - 1) * HANDOFF_PAGE_SIZE;
      const pageFiles = files.slice(offset, offset + HANDOFF_PAGE_SIZE);
      const byId = new Map(manifests.map(({ node }) => [node.nodeId, node]));
      await Promise.all(pageFiles.map((file) => loadPreview(byId.get(file.nodeId), file)));
      res.json({
        ok: true,
        files: pageFiles,
        page,
        pageSize: HANDOFF_PAGE_SIZE,
        total: files.length,
        totalPages: Math.max(1, Math.ceil(files.length / HANDOFF_PAGE_SIZE)),
        limits: {
          maxFilesPerNode: HANDOFF_MAX_FILES_PER_NODE,
          maxFileBytes: HANDOFF_MAX_FILE_BYTES,
          previewChars: HANDOFF_PREVIEW_CHARS,
        },
        nodeErrors: manifests.filter((item) => item.error).map((item) => ({ nodeId: item.node.nodeId, ...item.error })),
      });
    } catch (error) {
      res.status(500).json({ ok: false, ...publicError(error), files: [] });
    }
  });

  app.get('/api/node-channel/handoffs/open', requireLocalhost, async (req, res) => {
    const nodeId = String(req.query.node || '').trim().toLowerCase();
    const name = handoffName(req.query.name);
    if (!nodeId || !name) return res.status(400).json({ ok: false, error: 'INVALID_HANDOFF_PATH' });
    const node = normalizedNodes().find((entry) => entry.nodeId === nodeId);
    if (!node) return res.status(404).json({ ok: false, error: 'NODE_NOT_FOUND' });
    try {
      const manifest = await loadManifest(node, false);
      const file = manifest.files.find((entry) => entry.name === name);
      if (!file) return res.status(404).json({ ok: false, error: 'HANDOFF_NOT_FOUND' });
      if (file.sizeBytes > HANDOFF_MAX_FILE_BYTES) {
        return res.status(413).json({ ok: false, error: 'HANDOFF_TOO_LARGE', maxFileBytes: HANDOFF_MAX_FILE_BYTES });
      }
      const content = await callNodeTool(node, 'orbit_get_context_file', { project: 'orbit', name });
      res.json({ ok: true, file: { ...file, content: String(content || '') } });
    } catch (error) {
      res.status(502).json({ ok: false, ...publicError(error) });
    }
  });
}
