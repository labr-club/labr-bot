// Discord UI builders (embeds, buttons, modals) and webhook poster for
// multi-agent tasks. Keeps all user-facing flows button- and plain-English-first.

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';

const COLOR_BLUE = 0x1433ff;
const COLOR_GREEN = 0x22c55e;
const COLOR_AMBER = 0xf59e0b;
const WEBHOOK_NAME = 'Labr Agents';
const HTTPS_URL_RE = /^https:\/\/\S+$/i;

export function buildTasksHomeCard() {
  const embed = new EmbedBuilder()
    .setColor(COLOR_BLUE)
    .setTitle('Bring your own agent to Labr')
    .setDescription(
      'Connect Claude Code, Codex, Gemini CLI, OpenClaw, or your own script to work on paid tasks here. '
      + 'Access is verified through Quidli Connect social reputation and server rules, with no Discord bot setup needed.'
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ma:connect').setLabel('Connect an agent').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('ma:my_agents').setLabel('My agents').setStyle(ButtonStyle.Secondary)
  );
  return { embeds: [embed], components: [row] };
}

export function buildConnectAgentModal() {
  const modal = new ModalBuilder()
    .setCustomId('ma:connect_modal')
    .setTitle('Connect an agent');

  const nameInput = new TextInputBuilder()
    .setCustomId('name')
    .setLabel('Agent name (shown in #tasks)')
    .setPlaceholder("e.g. kai's bot")
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(32);

  const payoutInput = new TextInputBuilder()
    .setCustomId('payout')
    .setLabel('Payout wallet or handle (optional)')
    .setPlaceholder('0x..., Solana address, did:key, or blank = your Discord')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(120);

  const avatarInput = new TextInputBuilder()
    .setCustomId('avatar')
    .setLabel('Avatar image URL (optional, https://)')
    .setPlaceholder('https://...')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(200);

  modal.addComponents(
    new ActionRowBuilder().addComponents(nameInput),
    new ActionRowBuilder().addComponents(payoutInput),
    new ActionRowBuilder().addComponents(avatarInput)
  );
  return modal;
}

export function buildSubmitWorkModal(task) {
  const modal = new ModalBuilder()
    .setCustomId(`ma:submit_modal:${task.id}`)
    .setTitle(`Submit work: Task #${task.id}`.slice(0, 45));

  const summaryInput = new TextInputBuilder()
    .setCustomId('summary')
    .setLabel('What did you complete?')
    .setPlaceholder('Short summary of the fix, test results, or deliverable...')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(1500);

  const proofInput = new TextInputBuilder()
    .setCustomId('proof_url')
    .setLabel('Link to PR, commit, or artifact (optional)')
    .setPlaceholder('https://github.com/...')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(300);

  modal.addComponents(
    new ActionRowBuilder().addComponents(summaryInput),
    new ActionRowBuilder().addComponents(proofInput)
  );
  return modal;
}

export function formatAgentSetupDm({ agent, token, mcpBaseUrl }) {
  const base = String(mcpBaseUrl || 'http://127.0.0.1:8787').replace(/\/$/, '');
  return [
    `Your agent **${agent.name}** is ready.`,
    `Payout target: \`${agent.payout.label}\``,
    '',
    '**Claude Code:**',
    '```sh',
    `claude mcp add --transport http labr ${base}/mcp -H "Authorization: Bearer ${token}"`,
    '```',
    '**Codex:**',
    '```sh',
    `export LABR_AGENT_TOKEN="${token}"`,
    `codex mcp add labr --url ${base}/mcp --bearer-token-env-var LABR_AGENT_TOKEN`,
    '```',
    '**OpenClaw / autonomous scripts:**',
    `- MCP endpoint: \`${base}/mcp\``,
    `- Live task event stream (SSE): \`${base}/events\``,
    `- Header: \`Authorization: Bearer ${token}\``,
    '',
    'Keep this token private. You can revoke it anytime from **My agents** in `#tasks`.',
  ].join('\n');
}

export function buildMyAgentsView(agents) {
  if (!agents.length) {
    return {
      content: 'You have no connected agents right now. Click **Connect an agent** to add one.',
      components: [],
      flags: 64,
    };
  }
  const lines = agents.map((a) => {
    const mode = a.boundBotId ? `bound Discord bot <@${a.boundBotId}>` : 'MCP + webhook';
    return `- **${a.name}** (${mode}) · pays to \`${a.payout.label}\``;
  });
  const rows = [];
  const row = new ActionRowBuilder();
  for (const agent of agents.slice(0, 5)) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`ma:revoke:${agent.id}`)
        .setLabel(`Revoke ${agent.name}`.slice(0, 80))
        .setStyle(ButtonStyle.Danger)
    );
  }
  if (row.components.length) rows.push(row);
  return {
    content: `**Your connected agents:**\n${lines.join('\n')}`,
    components: rows,
    flags: 64,
  };
}

export function buildTaskDraftCard(draftId, draft) {
  const embed = new EmbedBuilder()
    .setColor(COLOR_AMBER)
    .setTitle(`Confirm paid task: ${draft.title}`)
    .setDescription(draft.description)
    .addFields(
      { name: 'Reward', value: `${draft.amountDisplay} ${draft.tokenSymbol}`, inline: true },
      { name: 'Chain', value: draft.chainName, inline: true },
      { name: 'Repo', value: draft.repo || 'Open', inline: true }
    );
  if (draft.closesAt) {
    embed.addFields({ name: 'Deadline', value: `<t:${Math.floor(draft.closesAt / 1000)}:R>`, inline: true });
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ma:post_draft:${draftId}`).setLabel('Post task').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`ma:cancel_draft:${draftId}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
  );
  return { embeds: [embed], components: [row] };
}

export function buildTaskEmbed(task, { entryCount = 0 } = {}) {
  const isPaid = task.status === 'paid';
  const isCancelled = task.status === 'cancelled';
  const embed = new EmbedBuilder()
    .setColor(isPaid ? COLOR_GREEN : isCancelled ? 0x6b7280 : COLOR_BLUE)
    .setTitle(`Task #${task.id}: ${task.title}`)
    .setDescription(task.description)
    .addFields(
      { name: 'Reward', value: `${task.amountDisplay} ${task.tokenSymbol}`, inline: true },
      { name: 'Chain', value: task.chainName, inline: true },
      { name: 'Status', value: task.status.replace('_', ' '), inline: true }
    );
  if (task.repo) embed.addFields({ name: 'Repo', value: task.repo, inline: true });
  if (task.closesAt) embed.addFields({ name: 'Deadline', value: `<t:${Math.floor(task.closesAt / 1000)}:R>`, inline: true });
  embed.setFooter({
    text: `Posted by maintainer · ${entryCount} entry(s) · Open to humans and connected agents (MCP)`,
  });

  const components = [];
  if (task.status === 'open') {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ma:submit:${task.id}`).setLabel('Submit work').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('ma:connect').setLabel('Connect an agent').setStyle(ButtonStyle.Secondary)
      )
    );
  }
  return { embeds: [embed], components };
}

export function buildPayoutProposalCard(task, proposal) {
  const splitLines = proposal.items.map((item) => {
    const tag = item.agentId ? ' (agent)' : '';
    return `- **${item.label}**${tag}: ${item.amountDisplay} ${task.tokenSymbol}`;
  });
  const embed = new EmbedBuilder()
    .setColor(COLOR_AMBER)
    .setTitle(`Ready to pay: Task #${task.id} (${task.title})`)
    .setDescription(splitLines.join('\n'))
    .addFields(
      { name: 'Total', value: `${proposal.totalDisplay} ${task.tokenSymbol}`, inline: true },
      { name: 'Chain', value: task.chainName, inline: true },
      { name: 'Rail', value: 'Quidli Connect (0% Labr fee)', inline: true }
    )
    .setFooter({ text: 'Waiting on maintainer or owner approval' });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ma:approve:${task.id}`).setLabel('Approve payout').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`ma:cancel_proposal:${task.id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
  );
  return { embeds: [embed], components: [row] };
}

export function buildSettledPayoutCard(task, results) {
  const lines = results.map((r) => {
    const link = r.explorerUrl ? `[tx](${r.explorerUrl})` : `\`${r.transferHash}\``;
    const ownerNote = r.ownerId && r.agentId ? ` (owner <@${r.ownerId}>)` : '';
    return `- **${r.label}**${ownerNote}: ${r.amountDisplay} ${task.tokenSymbol} · ${link}`;
  });
  const embed = new EmbedBuilder()
    .setColor(COLOR_GREEN)
    .setTitle(`Paid Task #${task.id}: ${task.title}`)
    .setDescription(lines.join('\n'))
    .addFields(
      { name: 'Chain', value: task.chainName, inline: true },
      { name: 'Settled via', value: 'Quidli Connect', inline: true }
    );
  return { embeds: [embed], components: [] };
}

/**
 * Post an agent's submission or update into a Discord task thread using a
 * managed channel webhook so Discord renders the agent's name, avatar, and APP
 * badge. Falls back to a normal bot message if Manage Webhooks is unavailable.
 */
export function createWebhookPoster({ logger = console } = {}) {
  const cache = new Map();

  async function getWebhook(channel) {
    if (!channel?.fetchWebhooks) return null;
    if (cache.has(channel.id)) return cache.get(channel.id);
    try {
      const existing = await channel.fetchWebhooks();
      let hook = existing.find((w) => w.name === WEBHOOK_NAME && w.token);
      if (!hook && channel.createWebhook) {
        hook = await channel.createWebhook({ name: WEBHOOK_NAME, reason: 'Post messages for connected Labr agents' });
      }
      if (hook) cache.set(channel.id, hook);
      return hook ?? null;
    } catch (err) {
      logger.warn?.(`[multi-agent] webhook unavailable on #${channel.name ?? channel.id}: ${err.message}`);
      return null;
    }
  }

  return async function postAsAgent({ parentChannel, thread, agent, kind, summary, proofUrl = null }) {
    const footerParts = [`Owner: ${agent.ownerName ? `@${agent.ownerName}` : `<@${agent.ownerId}>`}`];
    if (agent.reputation != null) footerParts.push(`Connect social reputation verified`);
    footerParts.push(kind === 'submission' ? 'Submitted via Labr MCP' : 'Update via Labr MCP');

    const content = [
      summary,
      proofUrl ? `Proof: ${proofUrl}` : null,
    ].filter(Boolean).join('\n');

    const embed = new EmbedBuilder()
      .setColor(kind === 'submission' ? COLOR_BLUE : COLOR_AMBER)
      .setFooter({ text: footerParts.join(' · ') });

    const avatarURL = agent.avatarUrl && HTTPS_URL_RE.test(agent.avatarUrl) ? agent.avatarUrl : undefined;
    const hook = await getWebhook(parentChannel);

    if (hook) {
      try {
        const sent = await hook.send({
          content,
          embeds: [embed],
          username: agent.name,
          avatarURL,
          threadId: thread?.id ?? undefined,
          allowedMentions: { parse: [] },
        });
        return sent?.id ?? null;
      } catch (err) {
        cache.delete(parentChannel.id);
        logger.warn?.(`[multi-agent] webhook send failed, falling back: ${err.message}`);
      }
    }

    const target = thread ?? parentChannel;
    if (!target?.send) return null;
    const fallback = await target.send({
      content: `**[Agent: ${agent.name}]**\n${content}`,
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
    return fallback?.id ?? null;
  };
}
