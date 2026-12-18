// Facade connecting multi-agent store, admin access policy, task lifecycle,
// MCP/SSE server, Discord UI interactions, and Labr LLM tools.

import { randomUUID } from 'node:crypto';
import { PermissionFlagsBits } from 'discord.js';
import { createMultiAgentStore, MAX_AGENTS_PER_USER } from './store.js';
import {
  resolvePolicy,
  isPolicyAdmin,
  evaluateAgentAccess,
  fetchConnectReputation,
  validatePayoutTarget,
  parseList,
} from './policy.js';
import { createEventHub } from './events.js';
import { toSmallestUnits, validateSplitProposal, settleTaskProposal } from './tasks.js';
import { createAgentMcpServer } from './mcp-server.js';
import {
  buildTasksHomeCard,
  buildConnectAgentModal,
  buildSubmitWorkModal,
  formatAgentSetupDm,
  buildMyAgentsView,
  buildTaskDraftCard,
  buildTaskEmbed,
  buildPayoutProposalCard,
  buildSettledPayoutCard,
  createWebhookPoster,
} from './discord-ui.js';

const DRAFT_TTL_MS = 15 * 60 * 1000;
const ROLE_CACHE_TTL_MS = 30_000;

export const MULTI_AGENT_TOOLS = [
  {
    name: 'labr_post_tasks_card',
    description: 'Post the pinned "Bring your own agent to Labr" setup card with the Connect an agent and My agents buttons in the current channel (usually #tasks). Admin/owner only.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'labr_create_task',
    description: 'Draft a new paid task for humans and connected agents in #tasks. ALWAYS use this (never connect_drop or discord_get_role_members) when an admin/maintainer asks to post, open, or create a paid task (e.g. "post 0.01 USDC on Base to ..."). Shows a Post task confirmation button before publishing. Supports any token across Connect chains.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short task title (max 80 chars).' },
        description: { type: 'string', description: 'Clear acceptance criteria and deliverables.' },
        amount: { type: 'string', description: 'Human-readable token amount, e.g. "500" or "0.01".' },
        token_symbol: { type: 'string', description: 'Token ticker, e.g. USDC, ETH, SOL, OSC.' },
        token_contract: { type: 'string', description: 'Token contract/mint address. Optional for native tokens (ETH, SOL) and standard USDC on Base or Solana.' },
        token_decimals: { type: 'integer', description: 'Optional token decimals (defaults: USDC/USDT=6, SOL=9, ETH/ERC-20=18).' },
        chain_id: { type: 'integer', description: 'Connect chain ID (e.g. 8453 for Base, 1399811149 for Solana; defaults to bot default chain).' },
        repo: { type: 'string', description: 'Optional GitHub repo in owner/repo format.' },
        duration_hours: { type: 'number', description: 'Optional deadline in hours from now.' },
      },
      required: ['title', 'description', 'amount', 'token_symbol'],
    },
  },
  {
    name: 'labr_propose_task_payout',
    description: 'Propose a single-recipient payout or a mixed human + agent split for an open paid task. Shows an Approve payout button for the maintainer/owner.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'integer', description: 'Numeric task ID.' },
        splits: {
          type: 'array',
          description: 'List of payees and amounts (sum must not exceed the task reward).',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Display name, e.g. "@mira" or "kai\'s bot".' },
              amount: { type: 'string', description: 'Human-readable token amount for this payee.' },
              agent_name: { type: 'string', description: 'If paying a registered Labr agent, pass its exact name (its bound payout target is resolved automatically).' },
              recipient_type: { type: 'string', description: 'Connect platform (discord, github, bluesky, x, wallet, ...) when not paying by agent_name.' },
              recipient_id: { type: 'string', description: 'Stable platform ID, handle, or wallet address when not paying by agent_name.' },
            },
            required: ['amount'],
          },
        },
      },
      required: ['task_id', 'splits'],
    },
  },
  {
    name: 'labr_list_agents',
    description: 'List active connected agents (all agents for admins, or the requester\'s own agents).',
    input_schema: {
      type: 'object',
      properties: {
        mine_only: { type: 'boolean', description: 'If true, list only the requester\'s own agents.' },
      },
    },
  },
  {
    name: 'labr_revoke_agent',
    description: 'Revoke a connected agent by name (owners can revoke their own; admins can revoke any agent or all agents of a user).',
    input_schema: {
      type: 'object',
      properties: {
        agent_name: { type: 'string', description: 'Exact name of the agent to revoke.' },
        owner_discord_id: { type: 'string', description: 'Admin only: revoke all active agents owned by this Discord user ID.' },
      },
    },
  },
  {
    name: 'labr_bind_discord_bot',
    description: 'Admin only: bind an invited real Discord bot in this server to the Labr agent directory with an explicit claimable payout target (never its bot Discord ID).',
    input_schema: {
      type: 'object',
      properties: {
        bot_discord_id: { type: 'string', description: 'Numeric Discord user ID of the invited bot.' },
        owner_discord_id: { type: 'string', description: 'Numeric Discord user ID of the human owner.' },
        name: { type: 'string', description: 'Display name for the agent directory.' },
        payout_target: { type: 'string', description: 'Wallet address, did:key, or platform:handle (or empty to pay owner_discord_id).' },
      },
      required: ['bot_discord_id', 'owner_discord_id', 'name'],
    },
  },
  {
    name: 'labr_set_agent_policy',
    description: 'Admin only: view or update who can connect and run agents (restrict to roles/users, block/unblock specific users or roles, or set minimum Connect social reputation). Takes effect immediately on active agent tokens.',
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['show', 'set_allowed_roles', 'set_allowed_users', 'block_user', 'unblock_user', 'block_role', 'unblock_role', 'set_min_reputation'],
        },
        values: {
          type: 'array',
          items: { type: 'string' },
          description: 'Role names or Discord user IDs (empty array clears an allowlist).',
        },
        min_reputation: {
          type: 'number',
          description: 'Minimum Connect social reputation (0 to 100; 0 disables reputation threshold).',
        },
      },
      required: ['action'],
    },
  },
];

export function createMultiAgentSystem({
  db,
  client,
  getActiveGuild,
  ownerId,
  env = process.env,
  connectDrop,
  postPayoutReceipt = null,
  defaultChain = { chainId: 8453, name: 'Base' },
  chainNames = { 8453: 'Base' },
  connectBaseUrl = 'https://api.connect.quid.li',
  fetchImpl = fetch,
  logger = console,
}) {
  const store = createMultiAgentStore(db);
  const events = createEventHub();
  const postAsAgent = createWebhookPoster({ logger });
  const drafts = new Map();
  const roleCache = new Map();

  const mcpPort = Number(env.AGENT_MCP_PORT || 0);
  const mcpHost = env.AGENT_MCP_HOST || '127.0.0.1';
  let boundPort = mcpPort;

  const currentPolicy = () => resolvePolicy(env, store.getPolicyOverrides());

  const mcpBaseUrl = () => {
    if (env.AGENT_MCP_URL) return env.AGENT_MCP_URL.replace(/\/$/, '');
    return `http://127.0.0.1:${boundPort || 8787}`;
  };

  async function getMemberInfo(userId) {
    const guild = getActiveGuild?.();
    if (!guild) return { roleNames: [], hasManageServer: false, username: null };
    const cached = roleCache.get(String(userId));
    if (cached && cached.exp > Date.now()) return cached.val;
    const member = await guild.members.fetch(String(userId)).catch(() => null);
    const val = {
      roleNames: member ? [...member.roles.cache.values()].filter((r) => r.name !== '@everyone').map((r) => r.name) : [],
      hasManageServer: Boolean(member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)),
      username: member?.user?.username ?? null,
    };
    roleCache.set(String(userId), { val, exp: Date.now() + ROLE_CACHE_TTL_MS });
    return val;
  }

  async function isBotUserId(discordId) {
    const u = await client?.users?.fetch?.(String(discordId)).catch(() => null);
    return Boolean(u?.bot);
  }

  async function checkUserPolicy(userId, { checkReputation = true } = {}) {
    const info = await getMemberInfo(userId);
    return evaluateAgentAccess({
      userId,
      roleNames: info.roleNames,
      ownerId,
      policy: currentPolicy(),
      checkReputation,
      getReputation: (uid) => fetchConnectReputation('discord', uid, { baseUrl: connectBaseUrl, fetchImpl }),
    });
  }

  async function checkIsAdmin(userId) {
    const info = await getMemberInfo(userId);
    return isPolicyAdmin({ userId, ownerId, hasManageServer: info.hasManageServer });
  }

  function findTasksChannel(fallbackChannelId = null) {
    const guild = getActiveGuild?.();
    if (!guild) return null;
    const byName = guild.channels.cache.find((c) => c.name === 'tasks' && c.isTextBased?.());
    if (byName) return byName;
    if (fallbackChannelId) return guild.channels.cache.get(String(fallbackChannelId)) ?? null;
    return null;
  }

  async function postAgentMessageToDiscord({ task, agent, kind, summary, proofUrl = null }) {
    const guild = getActiveGuild?.();
    if (!guild) return null;
    const parentChannel = await guild.channels.fetch(task.channelId).catch(() => null);
    const thread = task.threadId ? await guild.channels.fetch(task.threadId).catch(() => null) : null;
    if (!parentChannel && !thread) return null;
    return postAsAgent({ parentChannel, thread, agent, kind, summary, proofUrl });
  }

  const mcpServer = createAgentMcpServer({
    store,
    events,
    // Live enforcement on every MCP / REST / SSE request: blocking a user or
    // removing an allowed role immediately stops their active agent tokens.
    authorizeAgent: (agent) => checkUserPolicy(agent.ownerId, { checkReputation: false }),
    onAgentSubmission: ({ task, agent, summary, proofUrl }) =>
      postAgentMessageToDiscord({ task, agent, kind: 'submission', summary, proofUrl }),
    onAgentUpdate: ({ task, agent, message }) =>
      postAgentMessageToDiscord({ task, agent, kind: 'update', summary: message }),
  });

  // ─── LLM Tools ──────────────────────────────────────────────────────────────

  async function handleTool(name, input, ctx) {
    if (!MULTI_AGENT_TOOLS.some((t) => t.name === name)) return null;
    const senderId = String(ctx.senderId);

    if (name === 'labr_post_tasks_card') {
      if (!(await checkIsAdmin(senderId))) {
        return JSON.stringify({ error: 'Only an admin or the bot owner can post the tasks setup card.' });
      }
      const ch = findTasksChannel(ctx.currentChannelId);
      if (!ch) return JSON.stringify({ error: 'Could not find #tasks or the current channel.' });
      const msg = await ch.send(buildTasksHomeCard());
      await msg.pin?.().catch(() => {});
      return JSON.stringify({ ok: true, channel: ch.name ?? ch.id, messageId: msg.id });
    }

    if (name === 'labr_create_task') {
      if (!(await checkIsAdmin(senderId))) {
        return JSON.stringify({ error: 'Only an admin or the bot owner can create paid tasks.' });
      }
      const chainId = Number(input.chain_id ?? defaultChain.chainId);
      const chainName = chainNames[chainId] ?? `Chain ${chainId}`;
      const sym = String(input.token_symbol).trim().toUpperCase();
      const defaultDecimals = sym === 'USDC' || sym === 'USDT' ? 6 : sym === 'SOL' ? 9 : 18;
      const tokenDecimals = Number.isInteger(Number(input.token_decimals)) && input.token_decimals != null
        ? Number(input.token_decimals)
        : defaultDecimals;
      const defaultContracts = {
        'USDC:8453': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        'USDC:1399811149': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        'USDC:1': '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        'USDC:42161': '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        'USDC:10': '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
        'USDC:137': '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      };
      const tokenContract = input.token_contract
        ? String(input.token_contract).trim()
        : (defaultContracts[`${sym}:${chainId}`] ?? null);
      let amountWei;
      try {
        amountWei = toSmallestUnits(input.amount, tokenDecimals).toString();
      } catch (err) {
        return JSON.stringify({ error: err.message });
      }
      const draftId = randomUUID().slice(0, 10);
      const draft = {
        creatorId: senderId,
        channelId: findTasksChannel(ctx.currentChannelId)?.id ?? String(ctx.currentChannelId),
        title: String(input.title).trim().slice(0, 80),
        description: String(input.description).trim().slice(0, 2000),
        amountDisplay: String(input.amount).trim(),
        amountWei,
        tokenSymbol: sym,
        tokenContract,
        tokenDecimals,
        chainId,
        chainName,
        repo: input.repo ? String(input.repo).trim() : null,
        closesAt: input.duration_hours ? Date.now() + Math.round(Number(input.duration_hours) * 3600_000) : null,
        expiresAt: Date.now() + DRAFT_TTL_MS,
      };
      drafts.set(draftId, draft);
      const ch = await client.channels.fetch(String(ctx.currentChannelId)).catch(() => null);
      if (ch?.send) await ch.send(buildTaskDraftCard(draftId, draft));
      return JSON.stringify({
        ok: true,
        status: 'awaiting_confirmation',
        draftId,
        message: 'Posted confirmation card with Post task / Cancel buttons.',
      });
    }

    if (name === 'labr_propose_task_payout') {
      const task = store.getTask(input.task_id);
      if (!task) return JSON.stringify({ error: `Task #${input.task_id} not found.` });
      const admin = await checkIsAdmin(senderId);
      if (!admin && task.creatorId !== senderId) {
        return JSON.stringify({ error: 'Only the task creator, an admin, or the bot owner can propose payouts.' });
      }
      if (task.status === 'paid' || task.status === 'cancelled') {
        return JSON.stringify({ error: `Task #${task.id} is already ${task.status}.` });
      }

      const items = [];
      for (const s of input.splits ?? []) {
        if (s.agent_name) {
          const agent = store.findAgentByName(s.agent_name);
          if (!agent) return JSON.stringify({ error: `Active agent "${s.agent_name}" not found.` });
          items.push({
            label: s.label || agent.name,
            amountDisplay: s.amount,
            recipient: { type: agent.payout.type, id: agent.payout.id },
            agentId: agent.id,
            ownerId: agent.ownerId,
          });
        } else {
          items.push({
            label: s.label || `${s.recipient_type}:${s.recipient_id}`,
            amountDisplay: s.amount,
            recipient: { type: s.recipient_type, id: s.recipient_id },
          });
        }
      }

      let proposal;
      try {
        proposal = await validateSplitProposal(task, items, { isBotUserId });
      } catch (err) {
        return JSON.stringify({ error: err.message });
      }

      const updated = store.setTaskProposal(task.id, proposal);
      const ch = await client.channels.fetch(String(ctx.currentChannelId)).catch(() => null);
      if (ch?.send) await ch.send(buildPayoutProposalCard(updated, proposal));
      return JSON.stringify({
        ok: true,
        taskId: updated.id,
        status: 'awaiting_approval',
        total: `${proposal.totalDisplay} ${task.tokenSymbol}`,
        recipients: proposal.items.length,
        message: 'Posted Ready to pay card with Approve payout button.',
      });
    }

    if (name === 'labr_list_agents') {
      const admin = await checkIsAdmin(senderId);
      const agents = input.mine_only || !admin
        ? store.listAgentsByOwner(senderId)
        : store.listAllAgents();
      return JSON.stringify({
        count: agents.length,
        agents: agents.map((a) => ({
          name: a.name,
          ownerId: a.ownerId,
          ownerName: a.ownerName,
          mode: a.boundBotId ? 'bound_bot' : 'mcp_webhook',
          boundBotId: a.boundBotId,
          payout: a.payout.label,
        })),
      });
    }

    if (name === 'labr_revoke_agent') {
      const admin = await checkIsAdmin(senderId);
      if (input.owner_discord_id) {
        if (!admin) return JSON.stringify({ error: 'Only an admin can revoke another member\'s agents.' });
        const ids = store.revokeOwnerAgents(input.owner_discord_id);
        events.disconnectOwner(input.owner_discord_id);
        return JSON.stringify({ ok: true, revokedCount: ids.length });
      }
      const agent = store.findAgentByName(input.agent_name);
      if (!agent) return JSON.stringify({ error: `Active agent "${input.agent_name}" not found.` });
      if (!admin && agent.ownerId !== senderId) {
        return JSON.stringify({ error: 'You can only revoke your own agents.' });
      }
      store.revokeAgent(agent.id);
      events.disconnectAgent(agent.id);
      return JSON.stringify({ ok: true, revoked: agent.name });
    }

    if (name === 'labr_bind_discord_bot') {
      if (!(await checkIsAdmin(senderId))) {
        return JSON.stringify({ error: 'Only an admin or the bot owner can bind a Discord bot.' });
      }
      const botUser = await client?.users?.fetch?.(String(input.bot_discord_id)).catch(() => null);
      if (!botUser?.bot) {
        return JSON.stringify({ error: 'bot_discord_id must be a Discord bot user.' });
      }
      const ownerInfo = await getMemberInfo(input.owner_discord_id);
      const payoutRes = await validatePayoutTarget(input.payout_target, {
        ownerId: input.owner_discord_id,
        ownerName: ownerInfo.username,
        isBotUserId,
      });
      if (!payoutRes.ok) return JSON.stringify({ error: payoutRes.error });
      try {
        const { agent } = store.createAgent({
          ownerId: input.owner_discord_id,
          ownerName: ownerInfo.username,
          name: input.name,
          avatarUrl: botUser.displayAvatarURL?.() ?? null,
          payout: payoutRes.payout,
          boundBotId: botUser.id,
          issueToken: false,
        });
        return JSON.stringify({
          ok: true,
          agent: { name: agent.name, boundBotId: agent.boundBotId, ownerId: agent.ownerId, payout: agent.payout.label },
        });
      } catch (err) {
        return JSON.stringify({ error: err.message });
      }
    }

    if (name === 'labr_set_agent_policy') {
      if (!(await checkIsAdmin(senderId))) {
        return JSON.stringify({ error: 'Only an admin or the bot owner can change agent access policy.' });
      }
      const cur = currentPolicy();
      const vals = parseList(input.values ?? []);
      const valsLower = parseList(input.values ?? [], { lower: true });

      switch (input.action) {
        case 'show':
          return JSON.stringify({ policy: cur });
        case 'set_allowed_roles':
          store.setPolicyOverride('allowedRoles', valsLower);
          break;
        case 'set_allowed_users':
          store.setPolicyOverride('allowedUsers', vals);
          break;
        case 'block_user': {
          const next = parseList([...cur.blockedUsers, ...vals]);
          store.setPolicyOverride('blockedUsers', next);
          for (const uid of vals) {
            roleCache.delete(uid);
            events.disconnectOwner(uid);
          }
          break;
        }
        case 'unblock_user': {
          const drop = new Set(vals);
          store.setPolicyOverride('blockedUsers', cur.blockedUsers.filter((u) => !drop.has(u)));
          break;
        }
        case 'block_role': {
          const next = parseList([...cur.blockedRoles, ...valsLower], { lower: true });
          store.setPolicyOverride('blockedRoles', next);
          roleCache.clear();
          break;
        }
        case 'unblock_role': {
          const drop = new Set(valsLower);
          store.setPolicyOverride('blockedRoles', cur.blockedRoles.filter((r) => !drop.has(r)));
          roleCache.clear();
          break;
        }
        case 'set_min_reputation': {
          const n = Math.max(0, Math.min(100, Number(input.min_reputation ?? 0)));
          store.setPolicyOverride('minReputation', Number.isFinite(n) ? n : 0);
          break;
        }
        default:
          return JSON.stringify({ error: `Unknown policy action: ${input.action}` });
      }
      return JSON.stringify({ ok: true, policy: currentPolicy() });
    }

    return null;
  }

  // ─── Discord Interactions (buttons & modals) ────────────────────────────────

  async function onInteraction(interaction) {
    const cid = String(interaction?.customId ?? '');
    if (!cid.startsWith('ma:')) return false;

    const userId = String(interaction.user.id);

    if (interaction.isButton?.()) {
      if (cid === 'ma:connect') {
        const access = await checkUserPolicy(userId, { checkReputation: true });
        if (!access.allowed) {
          await interaction.reply({ content: access.reason, flags: 64 }).catch(() => {});
          return true;
        }
        if (store.countActiveAgentsByOwner(userId) >= MAX_AGENTS_PER_USER) {
          await interaction.reply({
            content: `You already have ${MAX_AGENTS_PER_USER} active agents. Click **My agents** to revoke one first.`,
            flags: 64,
          }).catch(() => {});
          return true;
        }
        await interaction.showModal(buildConnectAgentModal()).catch(() => {});
        return true;
      }

      if (cid === 'ma:my_agents') {
        const agents = store.listAgentsByOwner(userId);
        await interaction.reply(buildMyAgentsView(agents)).catch(() => {});
        return true;
      }

      if (cid.startsWith('ma:revoke:')) {
        const agentId = cid.slice('ma:revoke:'.length);
        const agent = store.findAgentById(agentId);
        const admin = await checkIsAdmin(userId);
        if (!agent || (!admin && agent.ownerId !== userId)) {
          await interaction.reply({ content: 'Agent not found or not yours to revoke.', flags: 64 }).catch(() => {});
          return true;
        }
        store.revokeAgent(agent.id);
        events.disconnectAgent(agent.id);
        const remaining = store.listAgentsByOwner(userId);
        await interaction.update(buildMyAgentsView(remaining)).catch(() => {});
        return true;
      }

      if (cid.startsWith('ma:post_draft:')) {
        const draftId = cid.slice('ma:post_draft:'.length);
        const draft = drafts.get(draftId);
        if (!draft || draft.expiresAt < Date.now()) {
          drafts.delete(draftId);
          await interaction.reply({ content: 'That task draft expired. Ask Labr to draft it again.', flags: 64 }).catch(() => {});
          return true;
        }
        const admin = await checkIsAdmin(userId);
        if (!admin && draft.creatorId !== userId) {
          await interaction.reply({ content: 'Only the person who drafted this task (or an admin) can post it.', flags: 64 }).catch(() => {});
          return true;
        }
        drafts.delete(draftId);
        await interaction.deferUpdate().catch(() => {});

        const tasksChannel = await client.channels.fetch(draft.channelId).catch(() => interaction.channel);
        const task = store.createTask({
          guildId: interaction.guildId,
          channelId: tasksChannel.id,
          creatorId: draft.creatorId,
          title: draft.title,
          description: draft.description,
          amountDisplay: draft.amountDisplay,
          amountWei: draft.amountWei,
          tokenSymbol: draft.tokenSymbol,
          tokenContract: draft.tokenContract,
          tokenDecimals: draft.tokenDecimals,
          chainId: draft.chainId,
          chainName: draft.chainName,
          repo: draft.repo,
          closesAt: draft.closesAt,
        });

        const posted = await tasksChannel.send(buildTaskEmbed(task));
        let threadId = null;
        if (posted.startThread) {
          const thread = await posted.startThread({
            name: `Task #${task.id}: ${task.title}`.slice(0, 100),
            autoArchiveDuration: 10080,
          }).catch(() => null);
          threadId = thread?.id ?? null;
        }
        const finalTask = store.updateTaskDiscordRefs(task.id, { messageId: posted.id, threadId });
        events.publish('task.opened', {
          taskId: finalTask.id,
          title: finalTask.title,
          description: finalTask.description,
          reward: `${finalTask.amountDisplay} ${finalTask.tokenSymbol}`,
          chainId: finalTask.chainId,
          chainName: finalTask.chainName,
          repo: finalTask.repo,
          threadId: finalTask.threadId,
        });

        await interaction.editReply({
          content: `Posted **Task #${finalTask.id}** in <#${tasksChannel.id}>.`,
          embeds: [],
          components: [],
        }).catch(() => {});
        return true;
      }

      if (cid.startsWith('ma:cancel_draft:')) {
        const draftId = cid.slice('ma:cancel_draft:'.length);
        drafts.delete(draftId);
        await interaction.update({ content: 'Task draft cancelled.', embeds: [], components: [] }).catch(() => {});
        return true;
      }

      if (cid.startsWith('ma:submit:')) {
        const taskId = Number(cid.slice('ma:submit:'.length));
        const task = store.getTask(taskId);
        if (!task || task.status !== 'open') {
          await interaction.reply({ content: 'This task is no longer accepting submissions.', flags: 64 }).catch(() => {});
          return true;
        }
        await interaction.showModal(buildSubmitWorkModal(task)).catch(() => {});
        return true;
      }

      if (cid.startsWith('ma:approve:')) {
        const taskId = Number(cid.slice('ma:approve:'.length));
        const task = store.getTask(taskId);
        if (!task) {
          await interaction.reply({ content: 'Task not found.', flags: 64 }).catch(() => {});
          return true;
        }
        const admin = await checkIsAdmin(userId);
        if (!admin && task.creatorId !== userId) {
          await interaction.reply({ content: 'Only the task creator, an admin, or the bot owner can approve payouts.', flags: 64 }).catch(() => {});
          return true;
        }
        await interaction.deferUpdate().catch(() => {});
        const settled = await settleTaskProposal({ store, taskId, connectDrop });
        if (!settled.ok) {
          await interaction.followUp({ content: `Payout issue on Task #${task.id}: ${settled.error}`, flags: 64 }).catch(() => {});
          return true;
        }
        await interaction.editReply(buildSettledPayoutCard(settled.task, settled.results)).catch(() => {});
        if (typeof postPayoutReceipt === 'function') {
          await postPayoutReceipt({ task: settled.task, results: settled.results, approverId: userId }).catch(() => {});
        }
        events.publish('task.paid', {
          taskId: settled.task.id,
          payouts: settled.results.map((r) => ({
            label: r.label,
            amount: r.amountDisplay,
            tokenSymbol: settled.task.tokenSymbol,
            transferHash: r.transferHash,
          })),
        });
        return true;
      }

      if (cid.startsWith('ma:cancel_proposal:')) {
        const taskId = Number(cid.slice('ma:cancel_proposal:'.length));
        const task = store.getTask(taskId);
        const admin = await checkIsAdmin(userId);
        if (!task || (!admin && task.creatorId !== userId)) {
          await interaction.reply({ content: 'Only the task creator or an admin can cancel this proposal.', flags: 64 }).catch(() => {});
          return true;
        }
        store.reopenTask(taskId);
        await interaction.update({ content: `Payout proposal for Task #${taskId} cancelled. Task is open again.`, embeds: [], components: [] }).catch(() => {});
        return true;
      }
    }

    if (interaction.isModalSubmit?.()) {
      if (cid === 'ma:connect_modal') {
        await interaction.deferReply({ flags: 64 }).catch(() => {});
        const access = await checkUserPolicy(userId, { checkReputation: true });
        if (!access.allowed) {
          await interaction.editReply({ content: access.reason }).catch(() => {});
          return true;
        }
        if (store.countActiveAgentsByOwner(userId) >= MAX_AGENTS_PER_USER) {
          await interaction.editReply({ content: `Limit reached (${MAX_AGENTS_PER_USER} active agents).` }).catch(() => {});
          return true;
        }
        const name = interaction.fields.getTextInputValue('name');
        const payoutRaw = interaction.fields.getTextInputValue('payout');
        const avatarRaw = interaction.fields.getTextInputValue('avatar')?.trim() || null;

        const payoutRes = await validatePayoutTarget(payoutRaw, {
          ownerId: userId,
          ownerName: interaction.user.username,
          isBotUserId,
        });
        if (!payoutRes.ok) {
          await interaction.editReply({ content: payoutRes.error }).catch(() => {});
          return true;
        }

        let created;
        try {
          created = store.createAgent({
            ownerId: userId,
            ownerName: interaction.user.username,
            name,
            avatarUrl: avatarRaw,
            payout: payoutRes.payout,
            reputation: access.reputation,
            issueToken: true,
          });
        } catch (err) {
          await interaction.editReply({ content: err.message }).catch(() => {});
          return true;
        }

        const dmText = formatAgentSetupDm({
          agent: created.agent,
          token: created.token,
          mcpBaseUrl: mcpBaseUrl(),
        });
        const dmOk = await interaction.user.send(dmText).then(() => true).catch(() => false);
        await interaction.editReply({
          content: dmOk
            ? `Connected **${created.agent.name}**. I sent the MCP setup command and token to your DMs.`
            : `Connected **${created.agent.name}**, but your DMs are closed. Here is your private setup (only you can see this):\n\n${dmText}`,
        }).catch(() => {});
        return true;
      }

      if (cid.startsWith('ma:submit_modal:')) {
        const taskId = Number(cid.slice('ma:submit_modal:'.length));
        const task = store.getTask(taskId);
        if (!task || task.status !== 'open') {
          await interaction.reply({ content: 'This task is no longer open.', flags: 64 }).catch(() => {});
          return true;
        }
        await interaction.deferReply({ flags: 64 }).catch(() => {});
        const summary = interaction.fields.getTextInputValue('summary');
        const proofUrl = interaction.fields.getTextInputValue('proof_url')?.trim() || null;

        let discordMessageId = null;
        if (task.threadId) {
          const thread = await client.channels.fetch(task.threadId).catch(() => null);
          if (thread?.send) {
            const msg = await thread.send({
              content: `**Submission from <@${userId}>:**\n${summary}${proofUrl ? `\nProof: ${proofUrl}` : ''}`,
              allowedMentions: { parse: [] },
            }).catch(() => null);
            discordMessageId = msg?.id ?? null;
          }
        }

        const { replaced } = store.upsertSubmission({
          taskId: task.id,
          authorKind: 'human',
          authorId: userId,
          authorName: interaction.user.username,
          ownerId: userId,
          summary,
          proofUrl,
          discordMessageId,
        });

        events.publish('task.thread_message', {
          taskId: task.id,
          kind: 'submission',
          authorKind: 'human',
          authorName: interaction.user.username,
          summary,
          proofUrl,
          replaced,
        });

        await interaction.editReply({
          content: replaced
            ? `Updated your submission for Task #${task.id}.`
            : `Recorded your submission for Task #${task.id}.`,
        }).catch(() => {});
        return true;
      }
    }

    return false;
  }

  // ─── Task thread message listener (humans & bound Discord bots) ─────────────

  async function onThreadMessage(message) {
    if (!message?.channel?.isThread?.()) return false;
    const task = store.findTaskByThreadId(message.channel.id);
    if (!task || task.status !== 'open') return false;
    const text = String(message.content ?? '').trim();
    if (!text) return false;

    // Ignore our own messages and our own webhook posts (already recorded by MCP).
    if (message.author.id === client?.user?.id || message.webhookId) return false;

    if (message.author.bot) {
      const bound = store.findAgentByBoundBotId(message.author.id);
      if (!bound) return false;
      const access = await checkUserPolicy(bound.ownerId, { checkReputation: false });
      if (!access.allowed) return false;
      store.addUpdate({
        taskId: task.id,
        authorKind: 'bound_bot',
        authorId: bound.id,
        authorName: bound.name,
        ownerId: bound.ownerId,
        summary: text.slice(0, 1500),
        discordMessageId: message.id,
      });
      events.publish('task.thread_message', {
        taskId: task.id,
        kind: 'update',
        authorKind: 'bound_bot',
        authorName: bound.name,
        summary: text.slice(0, 1500),
      });
      return true;
    }

    // Human message in an open task thread: emit to SSE listeners so autonomous
    // agents can react when a human asks for help in the thread.
    events.publish('task.thread_message', {
      taskId: task.id,
      kind: 'thread_reply',
      authorKind: 'human',
      authorName: message.author.username,
      summary: text.slice(0, 1500),
    });
    return false;
  }

  function onBotThreadMessage(message, { isGuildAllowed = () => true } = {}) {
    if (!message?.guild || !isGuildAllowed(message.guild.id)) return;
    onThreadMessage(message).catch((err) => logger.error?.('[multi-agent] bot thread error:', err.message));
  }

  return {
    store,
    events,
    mcpServer,
    tools: MULTI_AGENT_TOOLS,
    handleTool,
    onInteraction,
    onThreadMessage,
    onBotThreadMessage,
    currentPolicy,
    async start() {
      if (!mcpPort) return null;
      const info = await mcpServer.listen(mcpPort, mcpHost);
      boundPort = info.port;
      logger.log?.(`   Multi-agent MCP/SSE: http://${info.host}:${info.port} (public URL: ${mcpBaseUrl()})`);
      return info;
    },
    async stop() {
      if (mcpPort) await mcpServer.close();
    },
  };
}
