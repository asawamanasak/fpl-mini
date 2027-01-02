import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SUITE_TIMEOUT_MS = 10 * 60 * 1000;
// The two lanes run at the same time. Suites in the first lane share the ports 8787 and 8000, so they take turns.
const LANES = [
  [
    'verify_p0_p2.mjs',
    'verify_phases1_4.mjs',
    'verify_worker_api.mjs',
    'verify_orders.mjs',
    'verify_private_leagues.mjs',
    'verify_minigame_e2e.mjs',
    'verify_admin_monitoring.mjs',
  ],
  [
    'verify_minigame_parity.mjs',
    'verify_minigame_publish.mjs',
    'cdp_verify_departed.mjs',
    'verify_interactive_buttons.mjs',
    'verify_weekly_addon.mjs',
    'verify_visual_integrity.mjs',
    'verify_mobile.mjs',
    'verify_frontend_details.mjs',
    'cdp_verify_all.mjs',
  ],
];
const SUITES = LANES.flat();

/** Runs one suite and prints all its output at the end, so two suites never mix their lines. */
function runSuite(script) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let output = '';
    let timedOut = false;
    const proc = spawn(process.execPath, [path.join(TESTS_DIR, script)], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', (d) => { output += d; });
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, SUITE_TIMEOUT_MS);
    let spawnError = '';
    proc.on('error', (err) => { spawnError = err.message; });
    // 'exit', not 'close': a process that the suite left behind may hold the output open
    const done = (status, signal) => setTimeout(() => {
      clearTimeout(timer);
      let failure = null;
      if (timedOut) failure = `timed out after ${SUITE_TIMEOUT_MS / 60000} min`;
      else if (spawnError) failure = spawnError;
      else if (status !== 0) failure = signal ? `killed by ${signal}` : `exit code ${status}`;
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`\n==================== tests/${script} (${seconds}s) ====================\n${output}`);
      if (failure) console.error(`\n❌ Suite failed: tests/${script} (${failure})`);
      proc.stdout.destroy();
      proc.stderr.destroy();
      resolve({ script, failure, seconds });
    }, 100);
    proc.once(proc.pid ? 'exit' : 'error', done);
  });
}

// Always run every suite so one failure never hides the results of the suites after it.
const results = (await Promise.all(LANES.map(async (lane) => {
  const done = [];
  for (const script of lane) done.push(await runSuite(script));
  return done;
}))).flat();

const failed = results.filter((r) => r.failure);
console.log('\n==================== E2E SUMMARY ====================');
for (const r of results) {
  console.log(`${r.failure ? '❌' : '✅'} tests/${r.script} (${r.seconds}s)${r.failure ? ` - ${r.failure}` : ''}`);
}

if (failed.length > 0) {
  console.error(`\n❌ ${failed.length} of ${SUITES.length} E2E VERIFICATION SUITES FAILED`);
  process.exit(1);
}
console.log(`\n✅ ALL ${SUITES.length} E2E VERIFICATION SUITES PASSED (0 ERRORS, 0 OVERFLOW)`);
