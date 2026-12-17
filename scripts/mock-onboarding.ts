// #136 mock onboarding runner (local only).
//
// Runs the second-manager onboarding assertion end to end — owner identity,
// recorder session encrypted for the owner, second manager provisioned,
// owner-triggered rewrap via runRewrapOperation against the real server
// rewrap functions, second-manager verification, commit, and decryption of
// the retained session by the new manager — by executing
// server/onboarding-rewrap.mock.test.ts under the Node test runner.
//
//   npm run mock:onboarding
//
// For the networked variant, start the Firebase emulator profile
// (docker compose --profile emulator up firebase-emulator) and/or enable
// the fake second manager in compose.yaml, then drive the same flow over
// HTTP. This script never connects to a network or a real database.
import { spawnSync } from 'node:child_process';

const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', 'server/onboarding-rewrap.mock.test.ts'], {
  stdio: 'inherit',
  cwd: process.cwd(),
});
process.exit(result.status ?? 1);
