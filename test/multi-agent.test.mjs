import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { createMultiAgentStore, MAX_UPDATES_PER_AGENT_TASK } from '../multi-agent/store.js';
import {
  resolvePolicy,
  evaluateAgentAccess,
  validatePayoutTarget,
  solanaAddressOfDidKey,
} from '../multi-agent/policy.js';
import { toSmallestUnits, fromSmallestUnits, validateSplitProposal, settleTaskProposal } from '../multi-agent/tasks.js';
import { createEventHub } from '../multi-agent/events.js';
import { createAgentMcpServer } from '../multi-agent/mcp-server.js';
import { createMultiAgentSystem } from '../multi-agent/index.js';

function memDb() {
  return new DatabaseSync(':memory:');
}

// ─── Policy & payout validation ──────────────────────────────────────────────

test('policy: deny rules always beat allow rules; owner is always allowed', async () => {
  const policy = resolvePolicy({
    AGENT_ALLOWED_ROLES: 'Maintainer, Contributor',
    AGENT_ALLOWED_USERS: '100',
    AGENT_BLOCKED_ROLES: 'Muted',
    AGENT_BLOCKED_USERS: '100',
    AGENT_MIN_REPUTATION: '40',
  });

  // Owner bypasses allow/deny/rep checks
  const owner = await evaluateAgentAccess({ userId: '1', roleNames: ['Muted'], ownerId: '1', policy });
  assert.equal(owner.allowed, true);

  // User 100 is on both allow and block lists -> block wins
  const blockedUser = await evaluateAgentAccess({ userId: '100', roleNames: ['Maintainer'], ownerId: '1', policy });
  assert.equal(blockedUser.allowed, false);
  assert.match(blockedUser.reason, /restricted your account/i);

  // Blocked role beats allowed role
  const blockedRole = await evaluateAgentAccess({ userId: '200', roleNames: ['Contributor', 'Muted'], ownerId: '1', policy });
  assert.equal(blockedRole.allowed, false);
  assert.match(blockedRole.reason, /restricted one of your roles/i);

  // Missing allowed role is refused
  const outsider = await evaluateAgentAccess({ userId: '300', roleNames: ['Member'], ownerId: '1', policy });
  assert.equal(outsider.allowed, false);
  assert.match(outsider.reason, /approved roles/i);

  // Allowed role still checked against Connect social reputation
  const lowRep = await evaluateAgentAccess({
    userId: '400',
    roleNames: ['Contributor'],
    ownerId: '1',
    policy,
    getReputation: async () => ({ ok: true, value: 25 }),
  });
  assert.equal(lowRep.allowed, false);
  assert.match(lowRep.reason, /social reputation/i);

  const highRep = await evaluateAgentAccess({
    userId: '400',
    roleNames: ['Contributor'],
    ownerId: '1',
    policy,
    getReputation: async () => ({ ok: true, value: 78 }),
  });
  assert.equal(highRep.allowed, true);
  assert.equal(highRep.reputation, 78);
});

test('payout target validation: accepts wallets, did:key, handles, and rejects Discord bot IDs', async () => {
  // Blank defaults to owner Discord ID
  const self = await validatePayoutTarget('', { ownerId: '555', ownerName: 'kai' });
  assert.equal(self.ok, true);
  assert.deepEqual(self.payout, { type: 'discord', id: '555', label: '@kai' });

  // EVM address
  const evm = await validatePayoutTarget('0x1234567890abcdef1234567890abcdef12345678', { ownerId: '555' });
  assert.equal(evm.ok, true);
  assert.equal(evm.payout.type, 'wallet');
  assert.equal(evm.payout.id, '0x1234567890abcdef1234567890abcdef12345678');

  // GitHub handle
  const gh = await validatePayoutTarget('github:@mira-dev', { ownerId: '555' });
  assert.equal(gh.ok, true);
  assert.deepEqual(gh.payout, { type: 'github', id: 'mira-dev', label: 'github:mira-dev' });

  // ed25519 did:key -> Solana address
  // 32 zero bytes with ed25519 multicodec 0xed01 -> 34 bytes
  const solFromDid = solanaAddressOfDidKey('did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp');
  assert.ok(solFromDid && solFromDid.length >= 32);
  const didRes = await validatePayoutTarget('did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp', { ownerId: '555' });
  assert.equal(didRes.ok, true);
  assert.equal(didRes.payout.type, 'wallet');
  assert.equal(didRes.payout.id, solFromDid);

  // Discord bot ID is explicitly rejected
  const botTarget = await validatePayoutTarget('<@1560411338969325741>', {
    ownerId: '555',
    isBotUserId: async (id) => id === '1560411338969325741',
  });
  assert.equal(botTarget.ok, false);
  assert.match(botTarget.error, /receive-only/i);
});

// ─── Split validation & idempotent settlement ────────────────────────────────

test('mixed human + agent split settlement uses deterministic idempotency keys and recovers cleanly on partial failure', async () => {
  const store = createMultiAgentStore(memDb());
  const task = store.createTask({
    channelId: 'chan-tasks',
    creatorId: '1',
    title: 'Fix indexer memory leak',
    description: 'Patch leak and run 24h soak test',
    amountDisplay: '500',
    amountWei: toSmallestUnits('500', 18).toString(),
    tokenSymbol: 'OSC',
    tokenContract: '0x0000000000000000000000000000000000000001',
    tokenDecimals: 18,
    chainId: 8453,
    chainName: 'Base',
  });

  // Overspending the task reward is refused
  await assert.rejects(
    validateSplitProposal(task, [
      { label: '@mira', amountDisplay: '400', recipient: { type: 'github', id: 'mira' } },
      { label: "kai's bot", amountDisplay: '150', recipient: { type: 'wallet', id: '0x1234567890abcdef1234567890abcdef12345678' } },
    ]),
    /exceeds task reward/i
  );

  // Valid 400 + 100 mixed split
  const proposal = await validateSplitProposal(task, [
    { label: '@mira', amountDisplay: '400', recipient: { type: 'github', id: 'mira' } },
    { label: "kai's bot", amountDisplay: '100', recipient: { type: 'wallet', id: '0x1234567890abcdef1234567890abcdef12345678' }, agentId: 'a1', ownerId: '2' },
  ]);
  assert.equal(proposal.totalDisplay, '500');
  assert.equal(fromSmallestUnits(proposal.items[0].amountWei, 18), '400');
  store.setTaskProposal(task.id, proposal);

  // First attempt: leg 0 succeeds, leg 1 fails transiently
  const calls = [];
  const attempt1 = await settleTaskProposal({
    store,
    taskId: task.id,
    connectDrop: async (args) => {
      calls.push(args);
      if (calls.length === 1) return { transferHash: '0xhash_mira', explorerUrl: 'https://basescan.org/tx/0xhash_mira' };
      throw new Error('temporary RPC timeout');
    },
  });
  assert.equal(attempt1.ok, false);
  assert.equal(attempt1.partial, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].idempotencyKey, `labr-task-${task.id}-split-0`);
  assert.equal(calls[1].idempotencyKey, `labr-task-${task.id}-split-1`);

  // Second attempt: leg 0 is NOT resent; only leg 1 runs with the exact same idempotencyKey
  const retryCalls = [];
  const attempt2 = await settleTaskProposal({
    store,
    taskId: task.id,
    connectDrop: async (args) => {
      retryCalls.push(args);
      return { transferHash: '0xhash_kai_bot', explorerUrl: 'https://basescan.org/tx/0xhash_kai_bot' };
    },
  });
  assert.equal(attempt2.ok, true);
  assert.equal(retryCalls.length, 1);
  assert.equal(retryCalls[0].idempotencyKey, `labr-task-${task.id}-split-1`);
  assert.equal(attempt2.task.status, 'paid');
  assert.equal(attempt2.results.length, 2);
  assert.equal(attempt2.results[0].transferHash, '0xhash_mira');
  assert.equal(attempt2.results[1].transferHash, '0xhash_kai_bot');
});

// ─── MCP + HTTP + SSE server with live policy enforcement ────────────────────

test('MCP + SSE server: auth, tools/call, webhook delivery, rate limits, and immediate admin block', async () => {
  const store = createMultiAgentStore(memDb());
  const events = createEventHub({ heartbeatMs: 0 });
  const webhookPosts = [];
  let blockedOwner = false;

  const { agent, token } = store.createAgent({
    ownerId: '200',
    ownerName: 'kai',
    name: "kai's bot",
    payout: { type: 'wallet', id: '0x1234567890abcdef1234567890abcdef12345678', label: '0x1234...5678' },
  });

  const task = store.createTask({
    channelId: 'chan-tasks',
    threadId: 'thread-1',
    creatorId: '1',
    title: 'Soak test indexer',
    description: 'Run 24h benchmark',
    amountDisplay: '100',
    amountWei: toSmallestUnits('100', 6).toString(),
    tokenSymbol: 'USDC',
    tokenDecimals: 6,
    chainId: 8453,
    chainName: 'Base',
  });

  const srv = createAgentMcpServer({
    store,
    events,
    authorizeAgent: async (a) => (blockedOwner && a.ownerId === '200'
      ? { allowed: false, reason: 'Blocked by admin.' }
      : { allowed: true }),
    onAgentSubmission: async (payload) => {
      webhookPosts.push({ type: 'submission', ...payload });
      return 'discord-msg-1';
    },
    onAgentUpdate: async (payload) => {
      webhookPosts.push({ type: 'update', ...payload });
      return `discord-upd-${webhookPosts.length}`;
    },
  });

  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    // Missing auth -> 401
    const unauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauth.status, 401);

    // MCP initialize + tools/list
    const rpc = async (method, params = {}) => {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return { status: res.status, json: await res.json() };
    };

    const init = await rpc('initialize');
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'labr-agent-mcp');

    const listed = await rpc('tools/list');
    assert.deepEqual(
      listed.json.result.tools.map((t) => t.name),
      ['list_tasks', 'get_task', 'submit_work', 'post_update']
    );

    // Subscribe to SSE /events and verify live event delivery
    const sseAc = new AbortController();
    const sseRes = await fetch(`${base}/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: sseAc.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    const firstChunk = dec.decode((await reader.read()).value);
    assert.match(firstChunk, /event: connected/);

    // Call submit_work over MCP -> posts webhook + emits SSE event
    const sub = await rpc('tools/call', {
      name: 'submit_work',
      arguments: { taskId: task.id, summary: 'Heap flat over 24h', proofUrl: 'https://github.com/acme/indexer/pull/231' },
    });
    assert.equal(sub.json.result.isError, false);
    const subData = JSON.parse(sub.json.result.content[0].text);
    assert.equal(subData.postedAs, "kai's bot");
    assert.equal(subData.replaced, false);
    assert.equal(webhookPosts.length, 1);

    const sseEvent = dec.decode((await reader.read()).value);
    assert.match(sseEvent, /event: task\.thread_message/);
    assert.match(sseEvent, /Heap flat over 24h/);

    // Rate limit on post_update (max 5 per agent per task)
    for (let i = 0; i < MAX_UPDATES_PER_AGENT_TASK; i++) {
      const upd = await rpc('tools/call', {
        name: 'post_update',
        arguments: { taskId: task.id, message: `Progress ${i + 1}` },
      });
      assert.equal(upd.json.result.isError, false);
    }
    const over = await rpc('tools/call', {
      name: 'post_update',
      arguments: { taskId: task.id, message: 'One too many' },
    });
    assert.equal(over.json.result.isError, true);
    assert.match(over.json.result.content[0].text, /limit reached/i);

    // Admin blocks owner -> immediate 403 on active token
    blockedOwner = true;
    const blocked = await rpc('tools/list');
    assert.equal(blocked.status, 403);
    assert.match(blocked.json.error, /blocked/i);

    // Disconnect SSE cleanly
    events.disconnectOwner(agent.ownerId);
    sseAc.abort();
  } finally {
    await srv.close();
  }
});

// ─── End-to-end multi-agent system wiring ────────────────────────────────────

test('multi-agent facade: live admin policy, bound Discord bot thread capture, and Connect payout receipt', async () => {
  const db = memDb();
  const sentMessages = [];
  const receipts = [];
  const drops = [];

  const guild = {
    id: 'g1',
    members: {
      fetch: async (id) => ({
        user: { id, username: id === '1' ? 'justin' : 'kai' },
        roles: { cache: new Map(id === '2' ? [['r1', { name: 'Contributor' }]] : []) },
        permissions: { has: () => id === '1' },
      }),
    },
    channels: {
      cache: new Map(),
      fetch: async () => null,
    },
  };

  const client = {
    user: { id: 'labr-bot-id' },
    users: {
      fetch: async (id) => ({ id, bot: id === '999999999999999999', username: 'justin-bot', displayAvatarURL: () => null }),
    },
    channels: {
      fetch: async (id) => ({
        id,
        send: async (payload) => { sentMessages.push({ channelId: id, payload }); return { id: 'msg-1' }; },
      }),
    },
  };

  const ma = createMultiAgentSystem({
    db,
    client,
    getActiveGuild: () => guild,
    ownerId: '1',
    env: {},
    connectDrop: async (args) => {
      drops.push(args);
      return { transferHash: `0xtx_${drops.length}`, explorerUrl: `https://basescan.org/tx/0xtx_${drops.length}` };
    },
    postPayoutReceipt: async (r) => { receipts.push(r); },
  });

  // Admin restricts agents to Maintainer role, then blocks user 2
  const setRoles = JSON.parse(await ma.handleTool('labr_set_agent_policy', { action: 'set_allowed_roles', values: ['Maintainer'] }, { senderId: '1' }));
  assert.equal(setRoles.ok, true);
  assert.deepEqual(setRoles.policy.allowedRoles, ['maintainer']);

  // Non-admin cannot modify policy
  const denied = JSON.parse(await ma.handleTool('labr_set_agent_policy', { action: 'block_user', values: ['1'] }, { senderId: '2' }));
  assert.match(denied.error, /only an admin/i);

  // Admin binds an invited real Discord bot to an explicit wallet (not its bot ID)
  const bound = JSON.parse(await ma.handleTool('labr_bind_discord_bot', {
    bot_discord_id: '999999999999999999',
    owner_discord_id: '1',
    name: 'justin-bot',
    payout_target: '0x1234567890abcdef1234567890abcdef12345678',
  }, { senderId: '1' }));
  assert.equal(bound.ok, true);
  assert.equal(bound.agent.boundBotId, '999999999999999999');

  // Trying to bind the bot with its OWN Discord ID as payout target is refused
  const badBind = JSON.parse(await ma.handleTool('labr_bind_discord_bot', {
    bot_discord_id: '999999999999999999',
    owner_discord_id: '1',
    name: 'bad-bot',
    payout_target: '999999999999999999',
  }, { senderId: '1' }));
  assert.match(badBind.error, /receive-only/i);

  // Create an open task with a thread
  const task = ma.store.createTask({
    channelId: 'chan-tasks',
    threadId: 'thread-42',
    creatorId: '1',
    title: 'Benchmark PR #10',
    description: 'Run benchmark and report',
    amountDisplay: '0.02',
    amountWei: toSmallestUnits('0.02', 6).toString(),
    tokenSymbol: 'USDC',
    tokenDecimals: 6,
    chainId: 8453,
    chainName: 'Base',
  });

  // Unbound bot message in thread is ignored
  const ignored = await ma.onThreadMessage({
    id: 'm1',
    content: 'random spam',
    author: { id: '888888888888888888', bot: true, username: 'other-bot' },
    channel: { id: 'thread-42', isThread: () => true },
  });
  assert.equal(ignored, false);

  // Bound bot message in open task thread is captured cleanly
  const captured = await ma.onThreadMessage({
    id: 'm2',
    content: 'CI green and benchmark flat.',
    author: { id: '999999999999999999', bot: true, username: 'justin-bot' },
    channel: { id: 'thread-42', isThread: () => true },
  });
  assert.equal(captured, true);
  assert.equal(ma.store.listEntries(task.id).length, 1);

  // Propose mixed human + bound-bot split and click Approve payout button
  const prop = JSON.parse(await ma.handleTool('labr_propose_task_payout', {
    task_id: task.id,
    splits: [
      { label: '@mira', amount: '0.01', recipient_type: 'github', recipient_id: 'mira' },
      { label: 'justin-bot', amount: '0.01', agent_name: 'justin-bot' },
    ],
  }, { senderId: '1', currentChannelId: 'chan-tasks' }));
  assert.equal(prop.ok, true);
  assert.equal(prop.recipients, 2);

  let editedReply = null;
  await ma.onInteraction({
    customId: `ma:approve:${task.id}`,
    user: { id: '1', username: 'justin' },
    isButton: () => true,
    deferUpdate: async () => {},
    editReply: async (p) => { editedReply = p; },
    followUp: async () => {},
  });

  assert.equal(drops.length, 2);
  assert.equal(receipts.length, 1);
  assert.equal(ma.store.getTask(task.id).status, 'paid');
  assert.ok(editedReply?.embeds?.length === 1);
});
