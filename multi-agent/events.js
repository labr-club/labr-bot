// Lightweight in-process SSE event hub for always-on autonomous agents
// (OpenClaw, custom workers) listening to live Labr task events.

export function createEventHub({ heartbeatMs = 25_000 } = {}) {
  const clients = new Set();

  function subscribe({ res, agentId, ownerId }) {
    const sub = { res, agentId: String(agentId), ownerId: String(ownerId), timer: null };
    clients.add(sub);

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ agentId: sub.agentId, ts: Date.now() })}\n\n`);

    if (heartbeatMs > 0) {
      sub.timer = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { unsubscribe(sub); }
      }, heartbeatMs);
      sub.timer.unref?.();
    }

    res.on('close', () => unsubscribe(sub));
    return () => unsubscribe(sub);
  }

  function unsubscribe(sub) {
    if (!clients.has(sub)) return;
    clients.delete(sub);
    if (sub.timer) clearInterval(sub.timer);
  }

  function publish(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify({ ...payload, ts: Date.now() })}\n\n`;
    for (const sub of [...clients]) {
      try {
        sub.res.write(frame);
      } catch {
        unsubscribe(sub);
      }
    }
  }

  function disconnectAgent(agentId) {
    const target = String(agentId);
    for (const sub of [...clients]) {
      if (sub.agentId === target) {
        try { sub.res.end(); } catch { /* ignore */ }
        unsubscribe(sub);
      }
    }
  }

  function disconnectOwner(ownerId) {
    const target = String(ownerId);
    for (const sub of [...clients]) {
      if (sub.ownerId === target) {
        try { sub.res.end(); } catch { /* ignore */ }
        unsubscribe(sub);
      }
    }
  }

  function closeAll() {
    for (const sub of [...clients]) {
      try { sub.res.end(); } catch { /* ignore */ }
      unsubscribe(sub);
    }
  }

  return {
    subscribe,
    publish,
    disconnectAgent,
    disconnectOwner,
    closeAll,
    get size() { return clients.size; },
  };
}
