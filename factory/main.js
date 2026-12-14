import Anthropic from '@anthropic-ai/sdk';
import { spawnSync } from 'node:child_process';
import { runAgent } from './agent.js';

const { TASK, WORK_DIR, CHECK_COMMAND = 'npm test' } = process.env;
if (!TASK || !WORK_DIR) throw new Error('TASK and WORK_DIR are required');
const maxCostUsd = Number(process.env.MAX_COST_USD);
if (!(maxCostUsd > 0 && maxCostUsd < Infinity)) throw new Error('MAX_COST_USD must be a positive number');

const docker = (args, options) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });

// .git is read-only so the agent cannot plant hooks or config that later run on the host.
// .github/workflows is read-only because GitHub rejects workflow changes pushed with the Actions token.
const started = docker([
  'run', '-d', '--rm', '--init',
  '--user', `${process.getuid()}:${process.getgid()}`,
  '-e', 'HOME=/tmp',
  '-v', `${WORK_DIR}:/work`,
  '-v', `${WORK_DIR}/.git:/work/.git:ro`,
  '-v', `${WORK_DIR}/.github/workflows:/work/.github/workflows:ro`,
  '-w', '/work',
  'node:24', 'sleep', 'infinity',
]);
if (started.status !== 0) throw new Error(`docker run failed: ${started.stderr || started.error}`);
const container = started.stdout.trim();

async function bash(command) {
  console.error(`$ ${command}`);
  const r = docker(['exec', container, 'timeout', '-k', '5', '300', 'bash', '-c', command], { timeout: 330000 });
  const failed = r.error || r.status === null;
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}${failed ? `\n${r.error?.message ?? `killed by ${r.signal}`}` : ''}`;
  const code = failed ? 1 : r.status;
  console.error(`exit ${code}`);
  return { code, output };
}

try {
  console.log(await runAgent({ client: new Anthropic(), bash, task: TASK, check: CHECK_COMMAND, maxCostUsd }));
} finally {
  docker(['rm', '-f', container]);
}
