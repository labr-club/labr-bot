// Task amount parsing, split validation, and idempotent multi-recipient
// settlement through Quidli Connect (any token across 12 chains).

export function toSmallestUnits(amount, decimals) {
  const clean = String(amount ?? '').trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(clean);
  if (!m) throw new Error(`Invalid amount: "${amount}"`);
  const [, whole, frac = ''] = m;
  if (frac.length > decimals) {
    throw new Error(`Amount "${amount}" has more than ${decimals} decimals.`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
  if (units <= 0n) throw new Error('Amount must be greater than zero.');
  return units;
}

export function fromSmallestUnits(units, decimals) {
  const big = typeof units === 'bigint' ? units : BigInt(String(units));
  if (decimals === 0) return big.toString();
  const s = big.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/**
 * Format a stored payout target into the exact recipient object Connect's
 * connect_drop expects (id vs username).
 */
export function toConnectRecipient(payout) {
  if (!payout || !payout.type) throw new Error('Missing payout recipient.');
  const type = String(payout.type).toLowerCase();
  const id = String(payout.id ?? '').trim();
  const username = String(payout.username ?? '').trim();

  if (type === 'wallet') {
    if (!id) throw new Error('Wallet recipient requires an address.');
    return { type: 'wallet', id };
  }
  if (type === 'discord') {
    if (id && /^\d{15,22}$/.test(id)) return { type: 'discord', id };
    if (username) return { type: 'discord', username: username.replace(/^@/, '') };
    throw new Error('Discord recipient requires a numeric user ID or username.');
  }
  if (type === 'bluesky') {
    if (id.startsWith('did:')) return { type: 'bluesky', id };
    const handle = (username || id).replace(/^@/, '');
    if (!handle) throw new Error('Bluesky recipient requires a DID or handle.');
    return { type: 'bluesky', username: handle };
  }
  if (type === 'github') {
    if (id && /^\d+$/.test(id)) return { type: 'github', id };
    const handle = (username || id).replace(/^@/, '');
    if (!handle) throw new Error('GitHub recipient requires a numeric ID or username.');
    return { type: 'github', username: handle };
  }
  // x, farcaster, telegram, linkedin, email, phone, etc.
  if (id && !username) {
    // If id looks numeric, pass id; otherwise pass username.
    if (/^\d+$/.test(id)) return { type, id };
    return { type, username: id.replace(/^@/, '') };
  }
  if (username) return { type, username: username.replace(/^@/, '') };
  throw new Error(`Invalid recipient for ${type}.`);
}

/**
 * Validate a proposed single-recipient or multi-recipient split for a task.
 * Ensures every share is > 0, no recipient is a Discord bot ID, and the total
 * never exceeds the task's committed reward.
 */
export async function validateSplitProposal(task, items, { isBotUserId = async () => false } = {}) {
  if (!task) throw new Error('Task not found.');
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one payout recipient is required.');
  }
  if (items.length > 20) {
    throw new Error('A single task split can include at most 20 recipients.');
  }

  const maxWei = BigInt(task.amountWei);
  let totalWei = 0n;
  const normalized = [];

  for (const item of items) {
    const amountWei = item.amountWei != null
      ? BigInt(String(item.amountWei))
      : toSmallestUnits(item.amountDisplay, task.tokenDecimals);
    if (amountWei <= 0n) {
      throw new Error(`Amount for ${item.label ?? 'recipient'} must be greater than zero.`);
    }
    const recipient = toConnectRecipient(item.recipient);
    if (recipient.type === 'discord' && recipient.id && await isBotUserId(recipient.id)) {
      throw new Error(
        `Cannot pay Discord bot ID ${recipient.id}: bot IDs resolve to receive-only wallets. Use the agent's bound wallet or owner handle instead.`
      );
    }
    totalWei += amountWei;
    normalized.push({
      label: String(item.label ?? recipient.username ?? recipient.id),
      recipient,
      amountWei: amountWei.toString(),
      amountDisplay: fromSmallestUnits(amountWei, task.tokenDecimals),
      agentId: item.agentId ?? null,
      ownerId: item.ownerId ?? null,
    });
  }

  if (totalWei > maxWei) {
    throw new Error(
      `Split total (${fromSmallestUnits(totalWei, task.tokenDecimals)} ${task.tokenSymbol}) exceeds task reward (${task.amountDisplay} ${task.tokenSymbol}).`
    );
  }

  return {
    items: normalized,
    totalWei: totalWei.toString(),
    totalDisplay: fromSmallestUnits(totalWei, task.tokenDecimals),
  };
}

/**
 * Execute a task's approved payout proposal via Connect, one idempotent call
 * per recipient. Already-paid recipients are skipped on retry.
 */
export async function settleTaskProposal({
  store,
  taskId,
  connectDrop,
  now = () => Date.now(),
}) {
  const task = store.getTask(taskId);
  if (!task) return { ok: false, error: 'Task not found.' };
  if (task.status === 'paid') return { ok: false, error: `Task #${task.id} is already paid.` };
  if (!task.proposal?.items?.length) {
    return { ok: false, error: `Task #${task.id} has no payout proposal to settle.` };
  }

  const locked = store.markTaskPaying(task.id);
  if (!locked) {
    return { ok: false, error: `Task #${task.id} is currently being settled or already closed.` };
  }

  const prior = Array.isArray(task.payouts) ? task.payouts : [];
  const results = [];
  let allSucceeded = true;

  for (let i = 0; i < task.proposal.items.length; i++) {
    const item = task.proposal.items[i];
    const prev = prior[i];
    if (prev?.ok && prev.transferHash) {
      results.push(prev);
      continue;
    }

    const idempotencyKey = `labr-task-${task.id}-split-${i}`;
    const dropArgs = {
      chainId: task.chainId,
      ...(task.tokenContract ? { tokenContract: task.tokenContract } : {}),
      amountInWeiPerRecipient: item.amountWei,
      recipients: [item.recipient],
      idempotencyKey,
    };

    try {
      const res = await connectDrop(dropArgs);
      if (res?.transferHash) {
        results.push({
          index: i,
          ok: true,
          label: item.label,
          recipient: item.recipient,
          amountDisplay: item.amountDisplay,
          amountWei: item.amountWei,
          agentId: item.agentId ?? null,
          ownerId: item.ownerId ?? null,
          idempotencyKey,
          transferHash: res.transferHash,
          explorerUrl: res.explorerUrl ?? null,
        });
      } else {
        allSucceeded = false;
        results.push({
          index: i,
          ok: false,
          label: item.label,
          recipient: item.recipient,
          amountDisplay: item.amountDisplay,
          amountWei: item.amountWei,
          idempotencyKey,
          error: res?.error ?? res?.message ?? 'No transfer hash returned by Connect.',
        });
      }
    } catch (err) {
      allSucceeded = false;
      results.push({
        index: i,
        ok: false,
        label: item.label,
        recipient: item.recipient,
        amountDisplay: item.amountDisplay,
        amountWei: item.amountWei,
        idempotencyKey,
        error: err?.message ?? 'Connect transfer failed.',
      });
    }

    // Persist after each recipient so a crash mid-split never double-pays on retry.
    store.saveTaskPayoutProgress(task.id, results);
  }

  if (allSucceeded) {
    const updated = store.markTaskPaid(task.id, results, now());
    return { ok: true, task: updated, results };
  }

  // Return to awaiting_approval so the maintainer can retry only the failed legs.
  store.setTaskProposal(task.id, task.proposal);
  const failedCount = results.filter((r) => !r.ok).length;
  return {
    ok: false,
    partial: results.some((r) => r.ok),
    error: `${failedCount} of ${results.length} payout transfer(s) did not complete. Already-settled legs are saved and will not be resent on retry.`,
    task: store.getTask(task.id),
    results,
  };
}
