import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  kimiDriver,
  KIMI_READONLY_AGENT_FILE as AGENT_FILE,
} from '../../src/runtime/drivers/kimi.mjs';
import { checkLaunchAccess } from '../../src/runtime/drivers/contract-check.mjs';
import { probeTargetVersion } from '../../src/runtime/targets/registry.mjs';
import { agent } from '../../src/runtime/flow/index.mjs';
import { callTool } from '../../src/mcp/tools.mjs';
import { COSPAN_BIN } from '../helpers/paths.mjs';
import { scanFlowPlan } from '../../src/runtime/flow/board-graph.mjs';
import {
  buildChildEnv,
  FAKE_FILES,
  makeTempGitRepo,
  rmTree,
  runCospan,
} from '../helpers/windows.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-kimi-cli-'));
  t.after(() => rmTree(dir));
  const cwd = makeTempGitRepo(dir);
  const log = path.join(dir, 'argv.jsonl');
  const home = path.join(dir, 'home');
  const env = buildChildEnv({
    COSPAN_HOME: home,
    COSPAN_CONFIG_DIR: home,
    COSPAN_NO_UPDATE_CHECK: '1',
    KIMI_BIN: FAKE_FILES.kimi,
    FAKE_KIMI_ARGV_LOG: log,
  });
  const run = (args, extra = {}, input) =>
    runCospan(args, { cwd, env: { ...env, ...extra }, input });
  const ok = (args, extra, input) => {
    const result = run(args, extra, input);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  return { cwd, log, run, ok, env };
}

test('only Kimi gets a longer version probe on cold starts', (t) => {
  const timeouts = [];
  t.mock.method(childProcess, 'spawnSync', (_cmd, _args, options) => {
    timeouts.push(options.timeout);
    return options.timeout < 4800 ? { status: null } : { status: 0, stdout: '2.11.0\n' };
  });
  syncBuiltinESMExports();
  try {
    assert.equal(probeTargetVersion(FAKE_FILES.agy, 'agy'), null);
    checkLaunchAccess(kimiDriver, FAKE_FILES.kimi, { kind: 'ask', readonly: true });
    assert.deepEqual(timeouts, [3000, 15000]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Kimi Flow preserves the provider prefix, read intent and board target', () => {
  assert.equal(agent('kimi').readonly, true);
  assert.equal(agent('kimi', { readonly: false }).readonly, false);
  assert.equal(agent('kimi', { readonly: null }).readonly, true);
  const alias = 'kimi-code/example';
  const preset = agent('kimi/' + alias, { readonly: true });
  const [[step]] = scanFlowPlan(`
    const reviewer = agent('kimi/${alias}', { readonly: true });
    export default async ({ prompt }) => reviewer.run(prompt, { stage: 'review' });`);
  for (const item of [preset, step.agent]) {
    assert.equal(item.target, 'kimi');
    assert.equal(item.model, alias);
    assert.equal(item.readonly, true);
  }
});

test('Kimi refuses unsupported access, effort and legacy binaries before dispatch', (t) => {
  const { cwd, log, run } = setup(t);
  for (const flags of [
    [],
    ['--raw'],
    ['--unrestricted'],
    ['--readonly', '--write'],
    ['--write', '--restricted'],
    ['--readonly', '--restricted'],
  ]) {
    const res = run(['send', '--to', 'kimi', '--json', '--prompt', 'Review', ...flags]);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /--readonly|--restricted/);
    assert.doesNotMatch(res.stdout, /job_id/);
  }
  const ask = ['ask', '--to', 'kimi', '--prompt', 'Review'];
  assert.match(run([...ask, '--write']).stderr, /--write/);
  assert.match(run([...ask, '--restricted']).stderr, /--restricted/);
  assert.match(run([...ask, '--effort', 'high']).stderr, /--effort/);
  const legacy = path.join(cwd, 'legacy.mjs');
  fs.writeFileSync(legacy, "console.log('kimi, version 1.12.0');");
  const result = run(ask, { KIMI_BIN: legacy });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /KIMI_BIN/);
  assert.equal(fs.existsSync(log), false);
});

test('Kimi CLI uses UTF-8 stdin, inherits the model, observes and resumes the exact job', (t) => {
  const { cwd, log, run, ok } = setup(t);
  const input = '检查 "A&B" 的计算\n请说明 | 误差 % 以及 <条件>。';
  const ask = ok(['ask', '--to', 'kimi', '--stdin'], {}, input);
  assert.ok(ask.includes(input));
  assert.match(ask, /kimi_model=inherit/);
  const alias = 'kimi-code/example';
  const spec = ['send', '--to', 'kimi', '--readonly', '--model', alias, '--json', '--prompt'];
  const id = JSON.parse(ok([...spec, '复核问题 A'])).job_id;
  assert.match(id, /^kimi-/);
  const settled = ok(['wait', id, '--timeout', '45s']);
  assert.match(settled, /复核问题 A/);
  const snapshot = ok(['observe', id]);
  assert.ok(Buffer.byteLength(snapshot) <= 8192);
  assert.equal(JSON.parse(snapshot).status, 'done');
  assert.match(ok(['result', id]), /复核问题 A/);
  const follow = ['continue', '--id', id, '--wait', '--prompt', '第二轮'];
  assert.match(ok(follow), /resumed=true/);
  const [one, two, three] = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!one.argv.includes('--model'));
  assert.ok(!one.argv.includes(input));
  assert.equal(two.cwd, cwd);
  assert.equal(two.model, alias);
  assert.ok(two.agent_file);
  assert.equal(three.model, alias);
  assert.equal(three.session_id, /kimi_model=\S+ session=(\S+)/.exec(settled)[1]);
  assert.equal(three.agent_file, null);
  const busy = run(follow, { FAKE_KIMI_SESSION_BUSY: '1' });
  assert.equal(busy.code, 3);
  assert.match(busy.stdout + busy.stderr, /session is busy/i);
  const mismatch = run(follow, { FAKE_KIMI_HINT_SESSION_ID: 'unexpected' });
  assert.equal(mismatch.code, 3);
  assert.match(mismatch.stdout + mismatch.stderr, /does not match/);
});

test('kimi explicit edits include Bash, keep ask read-only and resume without flags', (t) => {
  const { cwd: dir } = setup(t);
  const BASE_ARGS = ['-p', '--stdin', '--output-format', 'stream-json'];
  const options = { prompt: '更新说明', workspace: dir, readonly: false };
  const edit = kimiDriver.buildInvocation(options);
  const file = path.join(path.dirname(AGENT_FILE), 'kimi-edit.md');
  assert.deepEqual(edit.args, [...BASE_ARGS, '--agent-file', file]);
  const profile = fs.readFileSync(file, 'utf8');
  assert.match(profile, /^tools: \[Read, Write, Edit, Bash\]$/m);
  assert.match(profile, /^subagents: \[\]$/m);
  assert.deepEqual(kimiDriver.buildInvocation({ ...options, kind: 'ask' }).args, [
    ...BASE_ARGS,
    '--agent-file',
    AGENT_FILE,
  ]);
  assert.deepEqual(kimiDriver.buildInvocation({ ...options, conversationId: 'edit-1' }).args, [
    ...BASE_ARGS,
    '-S',
    'edit-1',
  ]);
  for (const readonly of [undefined, null, 0, 'false']) {
    assert.throws(() => kimiDriver.buildInvocation({ ...options, readonly }), /--readonly/);
  }
  assert.throws(
    () => kimiDriver.buildInvocation({ ...options, permissions: 'restricted' }),
    /--restricted/
  );
});

test('Kimi edit jobs need explicit consent and keep the same tools on follow-up', async (t) => {
  const { cwd, log, run, ok, env } = setup(t);
  const send = (options) =>
    callTool(
      COSPAN_BIN,
      'cospan_send',
      {
        cwd,
        to: 'kimi',
        prompt: '修改说明',
        ...options,
      },
      { env }
    );
  for (const options of [{}, { restricted: false }, { readonly: null }, { readonly: 0 }]) {
    assert.equal((await send(options)).isError, true);
  }
  assert.equal(fs.existsSync(log), false);
  const launched = await send({ readonly: false, raw: true });
  assert.equal(launched.isError, false, launched.content[0].text);
  const job = JSON.parse(launched.content[0].text);
  assert.equal(job.readonly, false);
  const id = job.job_id;
  const result = ok(['wait', id, '--timeout', '60s']);
  assert.match(result, /kimi-edit\.md/);
  const follow = ['continue', '--id', id, '--wait', '--prompt', '再修改一处'];
  assert.match(run([...follow, '--readonly']).stderr, /cannot change/i);
  assert.match(run(['restart', id, '--readonly']).stderr, /cannot change/i);
  assert.match(ok(follow), /resumed=true/);
  const [first, second] = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(path.basename(first.agent_file), 'kimi-edit.md');
  assert.equal(second.agent_file, null);
  assert.equal(second.session_id, /kimi_model=\S+ session=(\S+)/.exec(result)[1]);
});

test('Kimi cancellation and timeouts are not successful replies', (t) => {
  const { run, ok } = setup(t);
  const send = ['send', '--to', 'kimi', '--readonly', '--json', '--prompt', 'slow'];
  const launch = (flags, env) => JSON.parse(ok([...send, ...flags], env)).job_id;
  const wait = (id) => run(['wait', id, '--timeout', '45s']);
  const id = launch([], { FAKE_KIMI_DELAY_MS: '60000' });
  ok(['cancel', id]);
  assert.equal(wait(id).code, 4);

  const before = launch(['--timeout', '1s'], { FAKE_KIMI_DELAY_MS: '60000' });
  assert.equal(wait(before).code, 3);
  const missingId = run(['continue', '--id', before, '--prompt', 'retry']);
  assert.match(missingId.stderr, /no recorded session/);

  const after = launch(['--timeout', '3s'], { FAKE_KIMI_HANG_MS: '60000' });
  const attention = wait(after);
  assert.equal(attention.code, 5, attention.stdout + attention.stderr);
  assert.match(attention.stdout, /Job needs attention/);
});
