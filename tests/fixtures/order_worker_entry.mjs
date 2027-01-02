// Test-only entry for every suite that starts the Worker. Runs the real Worker, but sends every outgoing request
// (FPL, Resend, SlipOK, GitHub, the public site) to the suite's mock server, so no real service is touched.
import worker from '../../workers/fpl-live-worker.js';

const MOCK_BASE = 'http://127.0.0.1:8791';
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const { cf, ...rest } = init;
  return realFetch(`${MOCK_BASE}/${url.host}${url.pathname}${url.search}`, rest);
};

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/__test/sql') {
      const { sql, binds = [] } = await request.json();
      try {
        const res = await env.DB.prepare(sql).bind(...binds).all();
        return Response.json({ results: res.results, changes: res.meta.changes });
      } catch (err) {
        return Response.json({ error: String(err && err.message) }, { status: 400 });
      }
    }
    if (new URL(request.url).pathname === '/__test/cron') {
      const tasks = [];
      await worker.scheduled({ cron: await request.text() }, env, { waitUntil: (p) => tasks.push(p) });
      await Promise.all(tasks);
      return Response.json({ done: true });
    }
    if (new URL(request.url).pathname === '/__test/kv') {
      const kv = env[new URL(request.url).searchParams.get('ns') || 'PRIVATE_KV'];
      const { keys } = await kv.list({ prefix: await request.text() });
      return Response.json(keys.map((k) => k.name));
    }
    return worker.fetch(request, env, ctx);
  },
};
