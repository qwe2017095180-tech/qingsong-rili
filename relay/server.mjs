// In-memory ntfy-compatible mailbox. Put a TLS reverse proxy in front for public deployments.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function createRelayServer({ ttl = 12 * 3600000, maxMessages = 512, maxTopics = 256 } = {}) {
  const topics = new Map();
  const prune = topic => {
    const cutoff = Date.now() - ttl;
    while (topic.history[0]?.at <= cutoff) topic.history.shift();
  };
  function backlog(history, since) {
    if (!since) return [];
    if (since === 'all') return history;
    const duration = /^(\d+)([smhd])$/.exec(since);
    if (duration) {
      const cutoff = Date.now() - +duration[1] * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 })[duration[2]];
      return history.filter(entry => entry.at >= cutoff);
    }
    return history.slice(history.findIndex(entry => entry.event.id === since) + 1);
  }
  const stream = (res, event) => {
    if (res.writableLength > 2 ** 20) return res.destroy();
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  };
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/v1/health') return json(200, { ok: true });
      const match = /^\/([\w-]{1,80})(?:\/(sse|json))?$/.exec(url.pathname);
      if (!match) return json(404, { error: 'not found' });
      const [, name, mode] = match;
      if (req.method !== (mode ? 'GET' : 'POST')) return json(405, { error: 'method' });
      let message = '';
      if (!mode) {
        const chunks = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 4096) return json(413, { error: 'too large' });
          chunks.push(chunk);
        }
        message = Buffer.concat(chunks).toString();
        if (!message) return json(400, { error: 'empty' });
      }
      if (!topics.has(name) && topics.size >= maxTopics) return json(429, { error: 'busy' });
      const topic = topics.get(name) ?? { history: [], clients: new Set() };
      prune(topic);
      if (mode !== 'json') topics.set(name, topic);
      const event = { id: randomBytes(9).toString('base64url'), time: Math.floor(Date.now() / 1000), topic: name };
      if (!mode) {
        Object.assign(event, { event: 'message', title: 'qs2', message });
        topic.history.push({ at: Date.now(), event });
        if (topic.history.length > maxMessages) topic.history.shift();
        for (const client of topic.clients) stream(client, event);
        return json(200, event);
      }
      const entries = backlog(topic.history, url.searchParams.get('since') || (mode === 'json' ? 'all' : ''));
      if (mode === 'json') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
        for (const entry of entries) res.write(JSON.stringify(entry.event) + '\n');
        return res.end();
      }
      if (topic.clients.size >= 32) return json(429, { error: 'busy' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      stream(res, { ...event, event: 'open' });
      for (const entry of entries) stream(res, entry.event);
      topic.clients.add(res);
      res.on('close', () => topic.clients.delete(res));
    } catch {
      if (!res.headersSent) json(400, { error: 'invalid request' });
      else res.destroy();
    }
  });
  const timer = setInterval(() => {
    for (const [name, topic] of topics) {
      prune(topic);
      for (const client of topic.clients) stream(client, { event: 'keepalive', time: Math.floor(Date.now() / 1000), topic: name });
      if (!topic.clients.size && !topic.history.length) topics.delete(name);
    }
  }, 20000).unref();
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createRelayServer().listen(Number(process.env.PORT || 8080), process.env.HOST || '0.0.0.0');
}
