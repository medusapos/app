// ADR 0027 section 8 item 5: ~/.claude/bin/stripe-test-run.sh run medusapos terminal-live (never in CI).
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { ensureLiveTerminal, LIVE_ENV, requireTestKey } from '../integration-tests/live/stripe-account'

async function main() {
  let key: string
  try {
    key = requireTestKey()
  } catch (error) {
    console.error((error as Error).message)
    return 2
  }
  // The live app loads .medusa/server, not src.
  const build = spawnSync('npm', ['run', 'build'], {
    cwd: path.resolve(__dirname, '..'), stdio: 'inherit', env: process.env,
  })
  if (build.status !== 0) {
    console.error(`plugin build failed (exit ${build.status}); the live suite tests .medusa/server, so it will not run on a stale build`)
    return 1
  }
  const { locationId, readerId } = await ensureLiveTerminal(key)
  console.log(`live suite: location ${locationId}, reader ${readerId}`)
  const printed = spawnSync('stripe', ['listen', '--print-secret', '--skip-update'], {
    env: { ...process.env, STRIPE_API_KEY: key }, encoding: 'utf8', timeout: 60_000,
  })
  const secret = printed.stdout?.trim()
  if (printed.status !== 0 || !secret || !/^whsec_[A-Za-z0-9]+$/.test(secret)) {
    console.error(`stripe listen --print-secret gave no signing secret (exit ${printed.status})`)
    return 1
  }
  // The desk wrapper passes only PATH, HOME, TMPDIR, LANG and the key, so DB defaults live here.
  const jest = spawnSync(process.execPath, [require.resolve('jest/bin/jest'), '-c', 'jest.config.js', '--runInBand', '--forceExit', 'integration-tests/live'], {
    cwd: path.resolve(__dirname, '..'), stdio: 'inherit', env: { ...process.env,
      TEST_TYPE: 'integration:live', NODE_OPTIONS: '--experimental-vm-modules',
      DB_USERNAME: process.env.DB_USERNAME ?? 'claude', DB_HOST: process.env.DB_HOST ?? 'localhost', DB_PASSWORD: process.env.DB_PASSWORD ?? '',
      [LIVE_ENV.LOCATION]: locationId, [LIVE_ENV.READER]: readerId, [LIVE_ENV.WEBHOOK_SECRET]: secret,
    },
  })
  return jest.status ?? 1
}

main().then(status => { process.exitCode = status }).catch(error => { console.error(error.message); process.exitCode = 1 })
