export class SseHub {
  constructor() {
    this.clients = new Set();
    this.heartbeatTimer = null;
  }

  startHeartbeat(intervalMs = 15000) {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const payload = `event: ping\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
      for (const res of this.clients) {
        try {
          res.write(payload);
        } catch {
          this.clients.delete(res);
        }
      }
    }, intervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  addClient(req, res, helloPayload = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`retry: 3000\n`);
    res.write(`event: hello\ndata: ${JSON.stringify({ ...helloPayload, ts: Date.now() })}\n\n`);
    this.clients.add(res);
    this.startHeartbeat();

    const cleanup = () => {
      this.clients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  broadcast(event, data) {
    if (this.clients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  get clientCount() {
    return this.clients.size;
  }
}
