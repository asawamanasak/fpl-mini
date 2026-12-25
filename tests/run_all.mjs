import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SUITES = [
  'verify_p0_p2.mjs',
  'verify_phases1_4.mjs',
  'verify_minigame_parity.mjs',
  'verify_minigame_e2e.mjs',
  'verify_admin_monitoring.mjs',
  'cdp_verify_departed.mjs',
  'verify_interactive_buttons.mjs',
  'verify_visual_integrity.mjs',
  'cdp_verify_all.mjs',
];

for (const script of SUITES) {
  console.log(`\n==================== RUNNING tests/${script} ====================`);
  const res = spawnSync(process.execPath, [path.join(TESTS_DIR, script)], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`\n❌ Suite failed: tests/${script} (exit code ${res.status})`);
    process.exit(res.status || 1);
  }
}

console.log(`\n✅ ALL ${SUITES.length} E2E VERIFICATION SUITES PASSED (0 ERRORS, 0 OVERFLOW)`);
