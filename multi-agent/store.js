import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const MAX_AGENTS_PER_USER = 3;
export const MAX_UPDATES_PER_AGENT_TASK = 5;

export function generateAgentToken() {
  return `lbr_agt_${randomBytes(24).toString('hex')}`;
}

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function createMultiAgentStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ma_agents (
    id            TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL,
    owner_name    TEXT,
    name          TEXT NOT NULL,
    avatar_url    TEXT,
    payout_type   TEXT NOT NULL,
    payout_id     TEXT NOT NULL,
    payout_label  TEXT,
    token_hash    TEXT UNIQUE,
    bound_bot_id  TEXT UNIQUE,
    reputation    REAL,
    revoked_at    INTEGER,
    created_at    INTEGER NOT NULL
  )`);

  db.exec(`CREATE TABLE IF NOT EXISTS ma_policy (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);

  db.exec(`CREATE TABLE IF NOT EXISTS ma_tasks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id        TEXT,
    channel_id      TEXT NOT NULL,
    message_id      TEXT,
    thread_id       TEXT,
    creator_id      TEXT NOT NULL,
    title           TEXT NOT NULL,
    description     TEXT NOT NULL,
    amount_display  TEXT NOT NULL,
    amount_wei      TEXT NOT NULL,
    token_symbol    TEXT NOT NULL,
    token_contract  TEXT,
    token_decimals  INTEGER NOT NULL,
    chain_id        INTEGER NOT NULL,
    chain_name      TEXT NOT NULL,
    repo            TEXT,
    closes_at       INTEGER,
    status          TEXT NOT NULL DEFAULT 'open',
    proposal_json   TEXT,
    payouts_json    TEXT,
    created_at      INTEGER NOT NULL,
    paid_at         INTEGER
  )`);

  db.exec(`CREATE TABLE IF NOT EXISTS ma_entries (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id            INTEGER NOT NULL,
    kind               TEXT NOT NULL,
    author_kind        TEXT NOT NULL,
    author_id          TEXT NOT NULL,
    author_name        TEXT NOT NULL,
    owner_id           TEXT,
    summary            TEXT NOT NULL,
    proof_url          TEXT,
    discord_message_id TEXT,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
  )`);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_ma_agents_owner ON ma_agents(owner_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_ma_entries_task ON ma_entries(task_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_ma_tasks_thread ON ma_tasks(thread_id)`);

  const mapAgent = (row) => {
    if (!row) return null;
    return {
      id: row.id,
      ownerId: row.owner_id,
      ownerName: row.owner_name ?? null,
      name: row.name,
      avatarUrl: row.avatar_url ?? null,
      payout: {
        type: row.payout_type,
        id: row.payout_id,
        label: row.payout_label ?? row.payout_id,
      },
      boundBotId: row.bound_bot_id ?? null,
      reputation: row.reputation ?? null,
      revokedAt: row.revoked_at ?? null,
      createdAt: row.created_at,
    };
  };

  const mapTask = (row) => {
    if (!row) return null;
    return {
      id: row.id,
      guildId: row.guild_id ?? null,
      channelId: row.channel_id,
      messageId: row.message_id ?? null,
      threadId: row.thread_id ?? null,
      creatorId: row.creator_id,
      title: row.title,
      description: row.description,
      amountDisplay: row.amount_display,
      amountWei: row.amount_wei,
      tokenSymbol: row.token_symbol,
      tokenContract: row.token_contract ?? null,
      tokenDecimals: row.token_decimals,
      chainId: row.chain_id,
      chainName: row.chain_name,
      repo: row.repo ?? null,
      closesAt: row.closes_at ?? null,
      status: row.status,
      proposal: row.proposal_json ? JSON.parse(row.proposal_json) : null,
      payouts: row.payouts_json ? JSON.parse(row.payouts_json) : null,
      createdAt: row.created_at,
      paidAt: row.paid_at ?? null,
    };
  };

  const mapEntry = (row) => {
    if (!row) return null;
    return {
      id: row.id,
      taskId: row.task_id,
      kind: row.kind,
      authorKind: row.author_kind,
      authorId: row.author_id,
      authorName: row.author_name,
      ownerId: row.owner_id ?? null,
      summary: row.summary,
      proofUrl: row.proof_url ?? null,
      discordMessageId: row.discord_message_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  return {
    // ─── Agents ───────────────────────────────────────────────────────────────

    countActiveAgentsByOwner(ownerId) {
      const row = db.prepare(
        'SELECT COUNT(*) AS n FROM ma_agents WHERE owner_id = ? AND revoked_at IS NULL'
      ).get(String(ownerId));
      return Number(row?.n ?? 0);
    },

    createAgent({
      ownerId,
      ownerName = null,
      name,
      avatarUrl = null,
      payout,
      boundBotId = null,
      reputation = null,
      issueToken = true,
      now = Date.now(),
    }) {
      const cleanName = String(name ?? '').trim();
      if (!cleanName || cleanName.length > 32) {
        throw new Error('Agent name must be between 1 and 32 characters.');
      }
      const existingName = db.prepare(
        'SELECT id FROM ma_agents WHERE LOWER(name) = LOWER(?) AND revoked_at IS NULL'
      ).get(cleanName);
      if (existingName) {
        throw new Error(`An active agent named "${cleanName}" already exists.`);
      }
      if (boundBotId) {
        const existingBot = db.prepare(
          'SELECT id FROM ma_agents WHERE bound_bot_id = ? AND revoked_at IS NULL'
        ).get(String(boundBotId));
        if (existingBot) {
          throw new Error('That Discord bot is already bound to an active agent.');
        }
      }
      const id = randomUUID();
      const token = issueToken ? generateAgentToken() : null;
      const tokenHash = token ? hashToken(token) : null;
      db.prepare(`
        INSERT INTO ma_agents (
          id, owner_id, owner_name, name, avatar_url,
          payout_type, payout_id, payout_label,
          token_hash, bound_bot_id, reputation, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      `).run(
        id,
        String(ownerId),
        ownerName ? String(ownerName) : null,
        cleanName,
        avatarUrl ? String(avatarUrl) : null,
        payout.type,
        String(payout.id),
        payout.label ?? String(payout.id),
        tokenHash,
        boundBotId ? String(boundBotId) : null,
        reputation ?? null,
        now
      );
      return { agent: this.findAgentById(id), token };
    },

    findAgentById(id) {
      return mapAgent(db.prepare('SELECT * FROM ma_agents WHERE id = ?').get(String(id)));
    },

    findAgentByToken(token) {
      if (!token) return null;
      const row = db.prepare(
        'SELECT * FROM ma_agents WHERE token_hash = ? AND revoked_at IS NULL'
      ).get(hashToken(token));
      return mapAgent(row);
    },

    findAgentByBoundBotId(botId) {
      if (!botId) return null;
      const row = db.prepare(
        'SELECT * FROM ma_agents WHERE bound_bot_id = ? AND revoked_at IS NULL'
      ).get(String(botId));
      return mapAgent(row);
    },

    findAgentByName(name) {
      if (!name) return null;
      const row = db.prepare(
        'SELECT * FROM ma_agents WHERE LOWER(name) = LOWER(?) AND revoked_at IS NULL'
      ).get(String(name).trim());
      return mapAgent(row);
    },

    listAgentsByOwner(ownerId, { includeRevoked = false } = {}) {
      const sql = includeRevoked
        ? 'SELECT * FROM ma_agents WHERE owner_id = ? ORDER BY created_at DESC'
        : 'SELECT * FROM ma_agents WHERE owner_id = ? AND revoked_at IS NULL ORDER BY created_at DESC';
      return db.prepare(sql).all(String(ownerId)).map(mapAgent);
    },

    listAllAgents({ includeRevoked = false } = {}) {
      const sql = includeRevoked
        ? 'SELECT * FROM ma_agents ORDER BY created_at DESC'
        : 'SELECT * FROM ma_agents WHERE revoked_at IS NULL ORDER BY created_at DESC';
      return db.prepare(sql).all().map(mapAgent);
    },

    revokeAgent(id, now = Date.now()) {
      const res = db.prepare(
        'UPDATE ma_agents SET revoked_at = ?, token_hash = NULL, bound_bot_id = NULL WHERE id = ? AND revoked_at IS NULL'
      ).run(now, String(id));
      return Number(res?.changes ?? 0) > 0;
    },

    revokeOwnerAgents(ownerId, now = Date.now()) {
      const ids = db.prepare(
        'SELECT id FROM ma_agents WHERE owner_id = ? AND revoked_at IS NULL'
      ).all(String(ownerId)).map((r) => r.id);
      if (!ids.length) return [];
      db.prepare(
        'UPDATE ma_agents SET revoked_at = ?, token_hash = NULL, bound_bot_id = NULL WHERE owner_id = ? AND revoked_at IS NULL'
      ).run(now, String(ownerId));
      return ids;
    },

    // ─── Policy overrides ─────────────────────────────────────────────────────

    getPolicyOverrides() {
      const out = {};
      for (const row of db.prepare('SELECT key, value FROM ma_policy').all()) {
        try { out[row.key] = JSON.parse(row.value); } catch { /* ignore malformed */ }
      }
      return out;
    },

    setPolicyOverride(key, value) {
      if (value === undefined) return;
      if (value === null) {
        db.prepare('DELETE FROM ma_policy WHERE key = ?').run(String(key));
        return;
      }
      db.prepare(
        'INSERT INTO ma_policy (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ).run(String(key), JSON.stringify(value));
    },

    // ─── Tasks ────────────────────────────────────────────────────────────────

    createTask({
      guildId = null,
      channelId,
      messageId = null,
      threadId = null,
      creatorId,
      title,
      description,
      amountDisplay,
      amountWei,
      tokenSymbol,
      tokenContract = null,
      tokenDecimals,
      chainId,
      chainName,
      repo = null,
      closesAt = null,
      now = Date.now(),
    }) {
      const res = db.prepare(`
        INSERT INTO ma_tasks (
          guild_id, channel_id, message_id, thread_id, creator_id,
          title, description, amount_display, amount_wei,
          token_symbol, token_contract, token_decimals,
          chain_id, chain_name, repo, closes_at, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
      `).run(
        guildId ? String(guildId) : null,
        String(channelId),
        messageId ? String(messageId) : null,
        threadId ? String(threadId) : null,
        String(creatorId),
        String(title).trim(),
        String(description).trim(),
        String(amountDisplay),
        String(amountWei),
        String(tokenSymbol),
        tokenContract ? String(tokenContract) : null,
        Number(tokenDecimals),
        Number(chainId),
        String(chainName),
        repo ? String(repo) : null,
        closesAt ? Number(closesAt) : null,
        now
      );
      return this.getTask(Number(res.lastInsertRowid));
    },

    updateTaskDiscordRefs(taskId, { messageId, threadId }) {
      const fields = [];
      const vals = [];
      if (messageId !== undefined) { fields.push('message_id = ?'); vals.push(messageId ? String(messageId) : null); }
      if (threadId !== undefined) { fields.push('thread_id = ?'); vals.push(threadId ? String(threadId) : null); }
      if (!fields.length) return this.getTask(taskId);
      vals.push(Number(taskId));
      db.prepare(`UPDATE ma_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
      return this.getTask(taskId);
    },

    getTask(taskId) {
      return mapTask(db.prepare('SELECT * FROM ma_tasks WHERE id = ?').get(Number(taskId)));
    },

    findTaskByThreadId(threadId) {
      if (!threadId) return null;
      return mapTask(db.prepare('SELECT * FROM ma_tasks WHERE thread_id = ?').get(String(threadId)));
    },

    listTasks({ status = 'open', limit = 25 } = {}) {
      if (status === 'all') {
        return db.prepare('SELECT * FROM ma_tasks ORDER BY id DESC LIMIT ?').all(Number(limit)).map(mapTask);
      }
      return db.prepare('SELECT * FROM ma_tasks WHERE status = ? ORDER BY id DESC LIMIT ?')
        .all(String(status), Number(limit))
        .map(mapTask);
    },

    upsertSubmission({
      taskId,
      authorKind,
      authorId,
      authorName,
      ownerId = null,
      summary,
      proofUrl = null,
      discordMessageId = null,
      now = Date.now(),
    }) {
      const existing = db.prepare(
        `SELECT id FROM ma_entries WHERE task_id = ? AND kind = 'submission' AND author_kind = ? AND author_id = ?`
      ).get(Number(taskId), String(authorKind), String(authorId));
      if (existing) {
        db.prepare(`
          UPDATE ma_entries
          SET author_name = ?, summary = ?, proof_url = ?, discord_message_id = COALESCE(?, discord_message_id), updated_at = ?
          WHERE id = ?
        `).run(
          String(authorName),
          String(summary).trim(),
          proofUrl ? String(proofUrl).trim() : null,
          discordMessageId ? String(discordMessageId) : null,
          now,
          existing.id
        );
        return { entry: mapEntry(db.prepare('SELECT * FROM ma_entries WHERE id = ?').get(existing.id)), replaced: true };
      }
      const res = db.prepare(`
        INSERT INTO ma_entries (
          task_id, kind, author_kind, author_id, author_name, owner_id,
          summary, proof_url, discord_message_id, created_at, updated_at
        ) VALUES (?, 'submission', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        Number(taskId),
        String(authorKind),
        String(authorId),
        String(authorName),
        ownerId ? String(ownerId) : null,
        String(summary).trim(),
        proofUrl ? String(proofUrl).trim() : null,
        discordMessageId ? String(discordMessageId) : null,
        now,
        now
      );
      return { entry: mapEntry(db.prepare('SELECT * FROM ma_entries WHERE id = ?').get(Number(res.lastInsertRowid))), replaced: false };
    },

    addUpdate({
      taskId,
      authorKind,
      authorId,
      authorName,
      ownerId = null,
      summary,
      discordMessageId = null,
      now = Date.now(),
    }) {
      const res = db.prepare(`
        INSERT INTO ma_entries (
          task_id, kind, author_kind, author_id, author_name, owner_id,
          summary, proof_url, discord_message_id, created_at, updated_at
        ) VALUES (?, 'update', ?, ?, ?, ?, ?, NULL, ?, ?, ?)
      `).run(
        Number(taskId),
        String(authorKind),
        String(authorId),
        String(authorName),
        ownerId ? String(ownerId) : null,
        String(summary).trim(),
        discordMessageId ? String(discordMessageId) : null,
        now,
        now
      );
      return mapEntry(db.prepare('SELECT * FROM ma_entries WHERE id = ?').get(Number(res.lastInsertRowid)));
    },

    countUpdatesByAuthor(taskId, authorKind, authorId) {
      const row = db.prepare(
        `SELECT COUNT(*) AS n FROM ma_entries WHERE task_id = ? AND kind = 'update' AND author_kind = ? AND author_id = ?`
      ).get(Number(taskId), String(authorKind), String(authorId));
      return Number(row?.n ?? 0);
    },

    listEntries(taskId) {
      return db.prepare('SELECT * FROM ma_entries WHERE task_id = ? ORDER BY id ASC')
        .all(Number(taskId))
        .map(mapEntry);
    },

    setTaskProposal(taskId, proposal) {
      db.prepare(`UPDATE ma_tasks SET status = 'awaiting_approval', proposal_json = ? WHERE id = ?`)
        .run(JSON.stringify(proposal), Number(taskId));
      return this.getTask(taskId);
    },

    markTaskPaying(taskId) {
      const res = db.prepare(
        `UPDATE ma_tasks SET status = 'paying' WHERE id = ? AND status IN ('awaiting_approval', 'open')`
      ).run(Number(taskId));
      return Number(res?.changes ?? 0) > 0;
    },

    saveTaskPayoutProgress(taskId, payouts) {
      db.prepare('UPDATE ma_tasks SET payouts_json = ? WHERE id = ?')
        .run(JSON.stringify(payouts), Number(taskId));
      return this.getTask(taskId);
    },

    markTaskPaid(taskId, payouts, now = Date.now()) {
      db.prepare(`UPDATE ma_tasks SET status = 'paid', payouts_json = ?, paid_at = ? WHERE id = ?`)
        .run(JSON.stringify(payouts), now, Number(taskId));
      return this.getTask(taskId);
    },

    reopenTask(taskId) {
      db.prepare(`UPDATE ma_tasks SET status = 'open', proposal_json = NULL WHERE id = ? AND status != 'paid'`)
        .run(Number(taskId));
      return this.getTask(taskId);
    },

    cancelTask(taskId) {
      const res = db.prepare(`UPDATE ma_tasks SET status = 'cancelled' WHERE id = ? AND status NOT IN ('paying', 'paid')`)
        .run(Number(taskId));
      return Number(res?.changes ?? 0) > 0;
    },
  };
}
