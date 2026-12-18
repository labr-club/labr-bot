// Admin role/user access controls, Connect social reputation gate, and payout
// target validation for multi-agent participation.

const EVM_RE = /^0x[a-fA-F0-9]{40}$/;
const SOL_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DISCORD_MENTION_RE = /^<@!?(\d{15,22})>$/;
const DISCORD_ID_RE = /^\d{15,22}$/;
const DID_PLC_RE = /^did:plc:[a-z2-7]{24}$/;
const DID_KEY_RE = /^did:key:z([1-9A-HJ-NP-Za-km-z]+)$/;

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map([...BASE58_ALPHABET].map((c, i) => [c, i]));

function decodeBase58(input) {
  let bytes = [0];
  for (const ch of input) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) return null;
    let carry = val;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of input) {
    if (ch !== '1') break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

function encodeBase58(bytes) {
  let digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = '';
  for (const b of bytes) {
    if (b !== 0) break;
    out += '1';
  }
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}

/** Decode an ed25519 did:key to its Solana public key address, or null. */
export function solanaAddressOfDidKey(did) {
  const m = DID_KEY_RE.exec(String(did ?? '').trim());
  if (!m) return null;
  const bytes = decodeBase58(m[1]);
  if (!bytes || bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 0x01) return null;
  return encodeBase58(bytes.subarray(2));
}

export function shortAddress(addr) {
  const s = String(addr ?? '');
  return s.length > 14 ? `${s.slice(0, 6)}...${s.slice(-4)}` : s;
}

export function parseList(raw, { lower = false } = {}) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(',');
  return [...new Set(
    arr.map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .map((s) => (lower ? s.toLowerCase() : s))
  )];
}

export function resolvePolicy(env = {}, overrides = {}) {
  const pickList = (overrideKey, envKey, opts) => {
    if (Array.isArray(overrides[overrideKey])) return parseList(overrides[overrideKey], opts);
    return parseList(env[envKey], opts);
  };
  const minRepRaw = overrides.minReputation !== undefined && overrides.minReputation !== null
    ? overrides.minReputation
    : env.AGENT_MIN_REPUTATION;
  const minReputation = minRepRaw !== undefined && minRepRaw !== '' && Number.isFinite(Number(minRepRaw))
    ? Math.max(0, Math.min(100, Number(minRepRaw)))
    : 0;

  return {
    allowedRoles: pickList('allowedRoles', 'AGENT_ALLOWED_ROLES', { lower: true }),
    allowedUsers: pickList('allowedUsers', 'AGENT_ALLOWED_USERS'),
    blockedRoles: pickList('blockedRoles', 'AGENT_BLOCKED_ROLES', { lower: true }),
    blockedUsers: pickList('blockedUsers', 'AGENT_BLOCKED_USERS'),
    minReputation,
  };
}

export function isPolicyAdmin({ userId, ownerId, hasManageServer = false }) {
  if (ownerId && String(userId) === String(ownerId)) return true;
  return Boolean(hasManageServer);
}

/**
 * Evaluate whether a Discord member is permitted to connect or operate agents.
 * Deny rules always win over allow rules. The bot owner is always allowed.
 */
export async function evaluateAgentAccess({
  userId,
  roleNames = [],
  ownerId = null,
  policy,
  getReputation = null,
  checkReputation = true,
}) {
  const uid = String(userId);
  if (ownerId && uid === String(ownerId)) {
    return { allowed: true, reason: null, reputation: null };
  }

  const rolesLower = new Set(roleNames.map((r) => String(r).trim().toLowerCase()).filter(Boolean));

  if (policy.blockedUsers.includes(uid)) {
    return { allowed: false, reason: 'An admin has restricted your account from connecting agents.', reputation: null };
  }
  const hitBlockedRole = policy.blockedRoles.find((r) => rolesLower.has(r));
  if (hitBlockedRole) {
    return { allowed: false, reason: 'An admin has restricted one of your roles from connecting agents.', reputation: null };
  }

  const hasAllowlist = policy.allowedRoles.length > 0 || policy.allowedUsers.length > 0;
  if (hasAllowlist) {
    const okUser = policy.allowedUsers.includes(uid);
    const okRole = policy.allowedRoles.some((r) => rolesLower.has(r));
    if (!okUser && !okRole) {
      const rolesNote = policy.allowedRoles.length
        ? ` Allowed roles: ${policy.allowedRoles.join(', ')}.`
        : '';
      return {
        allowed: false,
        reason: `Connecting agents is currently restricted to approved roles or members.${rolesNote}`,
        reputation: null,
      };
    }
  }

  if (checkReputation && policy.minReputation > 0 && typeof getReputation === 'function') {
    const rep = await getReputation(uid);
    if (!rep?.ok) {
      return {
        allowed: false,
        reason: `Could not verify your Quidli Connect social reputation right now (${rep?.error ?? 'Connect unreachable'}). Try again shortly.`,
        reputation: null,
      };
    }
    if (rep.value == null || rep.value < policy.minReputation) {
      return {
        allowed: false,
        reason: `Connecting an agent requires a verified Quidli Connect social reputation of at least ${policy.minReputation}.`,
        reputation: rep.value,
      };
    }
    return { allowed: true, reason: null, reputation: rep.value };
  }

  return { allowed: true, reason: null, reputation: null };
}

/**
 * Keyless read of a user's Quidli Connect social reputation.
 * Never creates an account or provisions a wallet.
 */
export async function fetchConnectReputation(platform, id, {
  baseUrl = 'https://api.connect.quid.li',
  fetchImpl = fetch,
} = {}) {
  try {
    const res = await fetchImpl(
      `${baseUrl.replace(/\/$/, '')}/scores/${encodeURIComponent(platform)}/${encodeURIComponent(String(id))}`,
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12_000) }
    );
    if (res.status === 404) return { ok: true, value: null };
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const body = await res.json().catch(() => ({}));
    const raw = body?.quidliScore ?? body?.score ?? body?.reputation ?? null;
    return { ok: true, value: typeof raw === 'number' && Number.isFinite(raw) ? raw : null };
  } catch (err) {
    return { ok: false, error: err?.message ?? 'network error' };
  }
}

/**
 * Parse and validate an agent payout destination.
 * Explicitly refuses Discord bot user IDs because Connect resolves them to
 * unclaimable receive-only wallets.
 */
export async function validatePayoutTarget(raw, {
  ownerId,
  ownerName = null,
  isBotUserId = async () => false,
} = {}) {
  const text = String(raw ?? '').trim();
  if (!text || text.toLowerCase() === 'self' || text.toLowerCase() === 'me') {
    return {
      ok: true,
      payout: {
        type: 'discord',
        id: String(ownerId),
        label: ownerName ? `@${ownerName}` : `<@${ownerId}>`,
      },
    };
  }

  if (EVM_RE.test(text)) {
    return { ok: true, payout: { type: 'wallet', id: text, label: shortAddress(text) } };
  }

  const didSol = solanaAddressOfDidKey(text);
  if (didSol) {
    return { ok: true, payout: { type: 'wallet', id: didSol, label: shortAddress(didSol) } };
  }

  if (DID_PLC_RE.test(text)) {
    return { ok: true, payout: { type: 'bluesky', id: text, label: text } };
  }

  const mentionMatch = DISCORD_MENTION_RE.exec(text);
  const discordId = mentionMatch ? mentionMatch[1] : (DISCORD_ID_RE.test(text) ? text : null);
  if (discordId) {
    if (await isBotUserId(discordId)) {
      return {
        ok: false,
        error: 'Cannot pay a Discord bot user ID: funds sent to a bot Discord ID are stuck in a receive-only wallet. Enter a wallet address, a did:key, or leave blank to pay your own handle.',
      };
    }
    return { ok: true, payout: { type: 'discord', id: discordId, label: `<@${discordId}>` } };
  }

  const prefixed = /^(github|x|twitter|bluesky|farcaster):(.+)$/i.exec(text);
  if (prefixed) {
    const plat = prefixed[1].toLowerCase() === 'twitter' ? 'x' : prefixed[1].toLowerCase();
    const val = prefixed[2].trim().replace(/^@/, '');
    if (!val) return { ok: false, error: `Missing handle after ${plat}:` };
    return { ok: true, payout: { type: plat, id: val, label: `${plat}:${val}` } };
  }

  if (SOL_BASE58_RE.test(text)) {
    const bytes = decodeBase58(text);
    if (bytes && bytes.length === 32) {
      return { ok: true, payout: { type: 'wallet', id: text, label: shortAddress(text) } };
    }
  }

  return {
    ok: false,
    error: 'Unrecognized payout target. Enter an EVM address (0x...), Solana address, ed25519 did:key, platform:handle (e.g. github:name), or leave blank to pay your Discord account.',
  };
}
