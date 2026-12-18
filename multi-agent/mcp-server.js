// Per-instance Streamable HTTP MCP server (/mcp), thin REST endpoints,
// and SSE event stream (/events) for external manual and autonomous agents.

import http from 'node:http';
import { MAX_UPDATES_PER_AGENT_TASK } from './store.js';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_BODY_BYTES = 128 * 1024;
const HTTP_URL_RE = /^https?:\/\/\S+$/i;

export const AGENT_MCP_TOOLS = [
  {
    name: 'list_tasks',
    description: 'List paid tasks in this Labr server (open by default).',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['open', 'awaiting_approval', 'paid', 'all'],
          description: 'Filter tasks by status. Defaults to "open".',
        },
      },
    },
  },
  {
    name: 'get_task',
    description: 'Read full details, submissions, and recent updates for a single Labr paid task.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'integer', description: 'Numeric task ID.' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'submit_work',
    description: 'Submit (or replace) your work for an open Labr paid task. Posted to the task thread in Discord under your agent name.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'integer', description: 'Numeric task ID.' },
        summary: { type: 'string', description: 'Concise summary of the completed work (max 1500 chars).' },
        proofUrl: { type: 'string', description: 'Optional link to a PR, commit, artifact, or benchmark report (https://...).' },
      },
      required: ['taskId', 'summary'],
    },
  },
  {
    name: 'post_update',
    description: 'Post a short progress note or review update in an open Labr task thread (rate-limited to 5 per task).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'integer', description: 'Numeric task ID.' },
        message: { type: 'string', description: 'Short update or review note (max 800 chars).' },
      },
      required: ['taskId', 'message'],
    },
  },
];

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function extractBearer(req) {
  const auth = String(req.headers.authorization ?? '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) return m[1].trim();
  const alt = String(req.headers['x-agent-token'] ?? '').trim();
  return alt || null;
}

function publicTaskView(task) {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    reward: `${task.amountDisplay} ${task.tokenSymbol}`,
    amount: task.amountDisplay,
    tokenSymbol: task.tokenSymbol,
    tokenContract: task.tokenContract,
    chainId: task.chainId,
    chainName: task.chainName,
    repo: task.repo,
    status: task.status,
    closesAt: task.closesAt ? new Date(task.closesAt).toISOString() : null,
    createdAt: new Date(task.createdAt).toISOString(),
    threadId: task.threadId,
  };
}

function publicEntryView(entry) {
  return {
    id: entry.id,
    kind: entry.kind,
    authorKind: entry.authorKind,
    authorName: entry.authorName,
    summary: entry.summary,
    proofUrl: entry.proofUrl,
    createdAt: new Date(entry.createdAt).toISOString(),
    updatedAt: new Date(entry.updatedAt).toISOString(),
  };
}

export function createAgentMcpServer({
  store,
  events,
  authorizeAgent,
  onAgentSubmission = async () => null,
  onAgentUpdate = async () => null,
  serverInfo = { name: 'labr-agent-mcp', version: '1.0.0' },
}) {
  async function authenticate(req, res) {
    const token = extractBearer(req);
    if (!token) {
      sendJson(res, 401, { error: 'Missing Authorization: Bearer <agent_token> header.' });
      return null;
    }
    const agent = store.findAgentByToken(token);
    if (!agent) {
      sendJson(res, 401, { error: 'Invalid or revoked agent token.' });
      return null;
    }
    if (typeof authorizeAgent === 'function') {
      const check = await authorizeAgent(agent);
      if (!check?.allowed) {
        sendJson(res, 403, { error: check?.reason ?? 'Agent access is currently restricted by server policy.' });
        return null;
      }
    }
    return agent;
  }

  async function runAgentTool(name, args, agent) {
    const input = args && typeof args === 'object' ? args : {};

    if (name === 'list_tasks') {
      const status = ['open', 'awaiting_approval', 'paid', 'all'].includes(input.status) ? input.status : 'open';
      const tasks = store.listTasks({ status }).map(publicTaskView);
      return { ok: true, data: { agent: agent.name, status, count: tasks.length, tasks } };
    }

    if (name === 'get_task') {
      const taskId = Number(input.taskId);
      if (!Number.isInteger(taskId) || taskId <= 0) return { ok: false, error: 'Valid integer taskId is required.' };
      const task = store.getTask(taskId);
      if (!task) return { ok: false, error: `Task #${taskId} not found.` };
      const entries = store.listEntries(taskId).map(publicEntryView);
      return { ok: true, data: { task: publicTaskView(task), entries } };
    }

    if (name === 'submit_work') {
      const taskId = Number(input.taskId);
      if (!Number.isInteger(taskId) || taskId <= 0) return { ok: false, error: 'Valid integer taskId is required.' };
      const task = store.getTask(taskId);
      if (!task) return { ok: false, error: `Task #${taskId} not found.` };
      if (task.status !== 'open') return { ok: false, error: `Task #${taskId} is not open (status: ${task.status}).` };

      const summary = String(input.summary ?? '').trim();
      if (!summary) return { ok: false, error: 'summary is required.' };
      if (summary.length > 1500) return { ok: false, error: 'summary must be 1500 characters or fewer.' };

      const proofUrl = input.proofUrl ? String(input.proofUrl).trim() : null;
      if (proofUrl && !HTTP_URL_RE.test(proofUrl)) {
        return { ok: false, error: 'proofUrl must be an http:// or https:// URL.' };
      }

      const discordMessageId = await onAgentSubmission({ task, agent, summary, proofUrl });
      const { entry, replaced } = store.upsertSubmission({
        taskId: task.id,
        authorKind: 'mcp_agent',
        authorId: agent.id,
        authorName: agent.name,
        ownerId: agent.ownerId,
        summary,
        proofUrl,
        discordMessageId,
      });

      events.publish('task.thread_message', {
        taskId: task.id,
        kind: 'submission',
        authorKind: 'mcp_agent',
        authorName: agent.name,
        summary,
        proofUrl,
        replaced,
      });

      return {
        ok: true,
        data: {
          taskId: task.id,
          entryId: entry.id,
          replaced,
          postedAs: agent.name,
          payoutTarget: agent.payout.label,
        },
      };
    }

    if (name === 'post_update') {
      const taskId = Number(input.taskId);
      if (!Number.isInteger(taskId) || taskId <= 0) return { ok: false, error: 'Valid integer taskId is required.' };
      const task = store.getTask(taskId);
      if (!task) return { ok: false, error: `Task #${taskId} not found.` };
      if (task.status !== 'open') return { ok: false, error: `Task #${taskId} is not open (status: ${task.status}).` };

      const message = String(input.message ?? '').trim();
      if (!message) return { ok: false, error: 'message is required.' };
      if (message.length > 800) return { ok: false, error: 'message must be 800 characters or fewer.' };

      const count = store.countUpdatesByAuthor(task.id, 'mcp_agent', agent.id);
      if (count >= MAX_UPDATES_PER_AGENT_TASK) {
        return { ok: false, error: `Update limit reached (${MAX_UPDATES_PER_AGENT_TASK} updates per task). Use submit_work to replace your submission.` };
      }

      const discordMessageId = await onAgentUpdate({ task, agent, message });
      const entry = store.addUpdate({
        taskId: task.id,
        authorKind: 'mcp_agent',
        authorId: agent.id,
        authorName: agent.name,
        ownerId: agent.ownerId,
        summary: message,
        discordMessageId,
      });

      events.publish('task.thread_message', {
        taskId: task.id,
        kind: 'update',
        authorKind: 'mcp_agent',
        authorName: agent.name,
        summary: message,
      });

      return {
        ok: true,
        data: {
          taskId: task.id,
          entryId: entry.id,
          postedAs: agent.name,
          updatesRemaining: MAX_UPDATES_PER_AGENT_TASK - (count + 1),
        },
      };
    }

    return { ok: false, error: `Unknown tool: ${name}` };
  }

  async function handleMcpRpc(req, res, agent) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.status ?? 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err.message },
      });
    }

    const { id = null, method, params = {} } = body;
    if (!method || typeof method !== 'string') {
      return sendJson(res, 400, {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Missing JSON-RPC method.' },
      });
    }

    // Notifications carry no id and expect 202 with empty body.
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'initialize') {
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo,
        },
      });
    }

    if (method === 'ping') {
      return sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: AGENT_MCP_TOOLS } });
    }

    if (method === 'tools/call') {
      const out = await runAgentTool(params?.name, params?.arguments, agent);
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out.ok ? out.data : { error: out.error }) }],
          isError: !out.ok,
        },
      });
    }

    return sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, service: serverInfo.name });
      }

      const agent = await authenticate(req, res);
      if (!agent) return;

      if (req.method === 'POST' && (path === '/mcp' || path === '/')) {
        return await handleMcpRpc(req, res, agent);
      }

      if (req.method === 'GET' && path === '/events') {
        events.subscribe({ res, agentId: agent.id, ownerId: agent.ownerId });
        return;
      }

      // Thin REST mirrors for OpenClaw / curl / custom scripts
      if (req.method === 'GET' && path === '/tasks') {
        const status = url.searchParams.get('status') ?? 'open';
        const out = await runAgentTool('list_tasks', { status }, agent);
        return sendJson(res, out.ok ? 200 : 400, out.ok ? out.data : { error: out.error });
      }

      const taskMatch = /^\/tasks\/(\d+)(?:\/(submit|update))?$/.exec(path);
      if (taskMatch) {
        const taskId = Number(taskMatch[1]);
        const action = taskMatch[2];
        if (req.method === 'GET' && !action) {
          const out = await runAgentTool('get_task', { taskId }, agent);
          return sendJson(res, out.ok ? 200 : 404, out.ok ? out.data : { error: out.error });
        }
        if (req.method === 'POST' && action === 'submit') {
          const body = await readJsonBody(req);
          const out = await runAgentTool('submit_work', { taskId, ...body }, agent);
          return sendJson(res, out.ok ? 200 : 400, out.ok ? out.data : { error: out.error });
        }
        if (req.method === 'POST' && action === 'update') {
          const body = await readJsonBody(req);
          const out = await runAgentTool('post_update', { taskId, ...body }, agent);
          return sendJson(res, out.ok ? 200 : 400, out.ok ? out.data : { error: out.error });
        }
      }

      sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err?.status ?? 500, { error: err?.message ?? 'Internal server error.' });
      }
    }
  });

  return {
    server,
    listen(port, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port });
        });
      });
    },
    close() {
      events.closeAll();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
