import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SUITE_TIMEOUT_MS = 10 * 60 * 1000;
const SUITES = [
  'verify_p0_p2.mjs',
  'verify_phases1_4.mjs',
  'verify_worker_api.mjs',
  'verify_orders.mjs',
  'verify_private_leagues.mjs',
  'verify_minigame_parity.mjs',
  'verify_minigame_publish.mjs',
  'verify_minigame_e2e.mjs',
  'verify_admin_monitoring.mjs',
  'cdp_verify_departed.mjs',
  'verify_interactive_buttons.mjs',
  'verify_weekly_addon.mjs',
  'verify_visual_integrity.mjs',
  'verify_mobile.mjs',
  'verify_frontend_details.mjs',
  'cdp_verify_all.mjs',
];

// Always run every suite so one failure never hides the results of the suites after it.
const results = [];
for (const script of SUITES) {
  console.log(`\n==================== RUNNING tests/${script} ====================`);
  const startedAt = Date.now();
  const res = spawnSync(process.execPath, [path.join(TESTS_DIR, script)], { stdio: 'inherit', timeout: SUITE_TIMEOUT_MS });
  let failure = null;
  if (res.error && res.error.code === 'ETIMEDOUT') failure = `timed out after ${SUITE_TIMEOUT_MS / 60000} min`;
  else if (res.error) failure = res.error.message;
  else if (res.status !== 0) failure = res.signal ? `killed by ${res.signal}` : `exit code ${res.status}`;
  if (failure) console.error(`\n❌ Suite failed: tests/${script} (${failure})`);
  results.push({ script, failure, seconds: ((Date.now() - startedAt) / 1000).toFixed(1) });
}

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
