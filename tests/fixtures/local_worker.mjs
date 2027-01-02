// What the suites need to run the staging Worker on this computer: its local secrets and its ports.
// Secrets live in workers/.dev.vars, which is never committed: this repo is public.
import fs from 'node:fs';
import net from 'node:net';

const FILE = new URL('../../workers/.dev.vars', import.meta.url);

export function readDevVars() {
  if (!fs.existsSync(FILE)) throw new Error('workers/.dev.vars is missing. Copy workers/.dev.vars.example and choose local values.');
  const vars = {};
  for (const line of fs.readFileSync(FILE, 'utf8').split('\n')) {
    const text = line.trim();
    const eq = text.indexOf('=');
    if (!text.startsWith('#') && eq > 0) vars[text.slice(0, eq).trim()] = text.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
  }
  return vars;
}

/** The passkey of the local admin page. Never print it. */
export function adminKey() {
  const key = readDevVars().ADMIN_SECRET_KEY;
  if (!key) throw new Error('ADMIN_SECRET_KEY is missing in workers/.dev.vars');
  return key;
}

/** The pages only accept a local Worker on 8787 and a local site on 8000, so these suites cannot pick other ports. */
export async function assertPortsFree(...ports) {
  for (const port of ports) {
    const used = await new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (used) throw new Error(`Port ${port} is already in use. Stop the local server on that port and run this suite again.`);
  }
}
