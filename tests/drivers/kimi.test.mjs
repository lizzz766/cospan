import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  kimiDriver,
  resolveKimiModelAndEffort,
  validateKimiAccess,
  KIMI_READONLY_AGENT_FILE as AGENT_FILE,
} from '../../src/runtime/drivers/kimi.mjs';
import { createParser } from '../../src/runtime/observation.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const FAKE_KIMI = FAKE_FILES.kimi;
const INHERIT_CONFIG = {
  defaults: {
    kimi: { model: 'inherit', effort: 'inherit', askModel: 'inherit', askEffort: 'inherit' },
  },
  mappings: {},
};
const BASE_ARGS = ['-p', '--stdin', '--output-format', 'stream-json'];
const HINT = { type: 'session.resume_hint', session_id: 'kimi-sess-1' };
const FINAL_EVENTS = [
  { role: 'assistant', content: '最终中文答案\n第二行' },
  { type: 'session.resume_hint', session_id: 'kimi-sess-42' },
];

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-kimi-'));
}

function ndjson(...events) {
  return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

function runFake(args, { cwd, input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [FAKE_KIMI, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  return { code: r.status ?? -1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function runInvocation(options, { env = {}, input } = {}) {
  const inv = kimiDriver.buildInvocation(options);
  const result = runFake(inv.args, { cwd: inv.cwd, input: input ?? inv.stdinText, env });
  return { inv, ...result };
}

function runStream(stdout, options = {}) {
  const session = kimiDriver.createStreamSession({
    onConversation: options.onConversation,
    onActivity: options.onActivity,
    expectedConversationId: options.expectedConversationId,
  });
  const parser = createParser(session.acceptEvent, session.warn);
  const buffer = Buffer.from(stdout || '', 'utf8');
  if (options.chunks) {
    let offset = 0;
    for (const size of options.chunks) {
      parser.write(buffer.subarray(offset, offset + size));
      offset += size;
    }
    if (offset < buffer.length) parser.write(buffer.subarray(offset));
  } else {
    parser.write(buffer);
  }
  parser.end();
  session.writeStderr(options.stderr || '');
  return session.finalize({ exitCode: options.exitCode ?? 0, signal: options.signal ?? null });
}

function foreground(stdout, { stderr = '', exitCode = 0, signal = null } = {}) {
  return kimiDriver.parseForegroundOutput({ stdout, stderr, exitCode, signal });
}

test('kimi resolves inherit-only model/effort and enforces read-only non-restricted access', () => {
  const send = (extra = {}) =>
    resolveKimiModelAndEffort({ kind: 'send', config: INHERIT_CONFIG, ...extra });
  const ask = (extra = {}) =>
    resolveKimiModelAndEffort({ kind: 'ask', config: INHERIT_CONFIG, ...extra });
  assert.deepEqual(send(), { model: null, effort: null });
  assert.deepEqual(ask(), { model: null, effort: null });
  assert.deepEqual(send({ model: 'inherit', effort: 'inherit' }), { model: null, effort: null });
  assert.deepEqual(send({ model: 'kimi-code/k3.2-flash' }), {
    model: 'kimi-code/k3.2-flash',
    effort: null,
  });
  const aliasConfig = {
    defaults: { kimi: { model: 'inherit' } },
    mappings: { kimi: {} },
  };
  assert.deepEqual(
    kimiDriver.resolveConfig({ kind: 'send', model: 'alias', config: aliasConfig }),
    {
      model: 'alias',
      effort: null,
    }
  );
  assert.throws(
    () => send({ effort: 'high' }),
    /invalid --effort "high" for kimi \(expected inherit\)/
  );
  assert.throws(
    () =>
      resolveKimiModelAndEffort({
        kind: 'ask',
        config: { defaults: { kimi: { askEffort: 'low' } }, mappings: {} },
      }),
    /invalid --effort/
  );
  assert.equal(typeof kimiDriver.validateAccess, 'function');
  assert.doesNotThrow(() => validateKimiAccess({ kind: 'ask' }));
  assert.doesNotThrow(() =>
    kimiDriver.validateAccess({ kind: 'send', readonly: true, conversationId: 'kimi-sess-1' })
  );
  for (const access of [
    { kind: 'send' },
    { kind: 'send', permissions: 'restricted' },
    { kind: 'ask', permissions: 'restricted' },
    { kind: 'send', readonly: true, permissions: 'restricted' },
    { kind: 'ask', readonly: true, permissions: 'restricted' },
  ]) {
    assert.throws(() => validateKimiAccess(access), /kimi/i);
  }
  for (const conversationId of [' ', 'bad\nid', 'x'.repeat(257)]) {
    assert.throws(
      () => validateKimiAccess({ kind: 'ask', conversationId }),
      /conversation|session/i
    );
  }
});

test('kimi buildInvocation emits exact args and rejects before spawn', (t) => {
  const dir = makeTempDir();
  t.after(() => rmTree(dir));
  assert.ok(path.isAbsolute(AGENT_FILE));
  assert.equal(path.basename(AGENT_FILE), 'kimi-readonly.md');
  const agentText = fs.readFileSync(AGENT_FILE, 'utf8');
  assert.match(agentText, /^tools:\s*\[Read\]\s*$/m);
  assert.match(agentText, /^subagents:\s*\[\]\s*$/m);
  assert.doesNotMatch(agentText, /tools:\s*\[[^\]]*(?:Bash|Write|Edit|Task|Agent|MCP)/i);
  assert.match(agentText, /Do not invoke subagents/i);
  const prompt = '审阅文件\n第二行 "quoted"';
  assert.deepEqual(kimiDriver.buildInvocation({ kind: 'ask', prompt, workspace: dir }), {
    args: [...BASE_ARGS, '--agent-file', AGENT_FILE],
    stdinText: prompt,
    cwd: dir,
  });
  const roSend = kimiDriver.buildInvocation({
    kind: 'send',
    prompt,
    workspace: dir,
    readonly: true,
    model: 'kimi-code/k3.2-flash',
    effort: 'inherit',
  });
  assert.deepEqual(roSend.args, [
    ...BASE_ARGS,
    '--model',
    'kimi-code/k3.2-flash',
    '--agent-file',
    AGENT_FILE,
  ]);
  assert.equal(roSend.cwd, dir);
  const resume = kimiDriver.buildInvocation({
    kind: 'send',
    prompt,
    workspace: dir,
    readonly: true,
    model: 'kimi-code/k3.2-flash',
    conversationId: 'kimi-sess-1',
  });
  assert.deepEqual(resume.args, [
    ...BASE_ARGS,
    '--model',
    'kimi-code/k3.2-flash',
    '-S',
    'kimi-sess-1',
  ]);
  for (const flag of ['--agent-file', '-c', '--agent', '--print']) {
    assert.ok(!resume.args.includes(flag), `resume unexpectedly included ${flag}`);
  }
  assert.equal(kimiDriver.humanResumeCommand('kimi-sess-1'), 'kimi -S kimi-sess-1');
  assert.equal(kimiDriver.humanResumeCommand(null), null);
  const logFile = path.join(dir, 'rejected.log');
  for (const options of [
    { kind: 'send', prompt, workspace: dir },
    { kind: 'ask', prompt, workspace: dir, permissions: 'restricted' },
    { kind: 'ask', prompt, workspace: dir, conversationId: '' },
    { kind: 'send', prompt, workspace: dir, readonly: true, permissions: 'restricted' },
    { kind: 'ask', prompt, workspace: dir, effort: 'high' },
    { kind: 'ask', prompt: '   ', workspace: dir },
  ]) {
    assert.throws(
      () => runInvocation(options, { env: { FAKE_KIMI_ARGV_LOG: logFile } }),
      /kimi|prompt|effort/i
    );
  }
  assert.equal(fs.existsSync(logFile), false);
});

test('kimi stream protocol extracts final reply, pairs tools, and matches foreground', () => {
  const events = [
    {
      role: 'assistant',
      content: '中间过程不应成为最终答案',
      tool_calls: [
        {
          id: 'call_read_1',
          type: 'function',
          function: { name: 'Read', arguments: '{"file_path":"README.md"}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call_read_1', name: 'Read', content: '# temp repo' },
    ...FINAL_EVENTS,
  ];
  const stdout = ndjson(...events);
  const seenIds = [];
  const result = runStream(stdout, { onConversation: (id) => seenIds.push(id) });
  assert.equal(result.ok, true, result.streamFailure || '');
  assert.equal(result.streamFailure, null);
  assert.equal(result.payload.response, FINAL_EVENTS[0].content);
  assert.equal(result.payload.conversation_id, 'kimi-sess-42');
  assert.equal(result.payload.usage, null);
  assert.equal(result.native.target, 'kimi');
  assert.equal(result.native.exit_code, 0);
  assert.deepEqual(seenIds, ['kimi-sess-42']);
  const fg = foreground(stdout);
  assert.equal(fg.response, FINAL_EVENTS[0].content);
  assert.equal(fg.conversationId, 'kimi-sess-42');
  assert.equal(fg.usage, null);
  assert.equal(fg.native.target, 'kimi');
  assert.equal(fg.native.exit_code, 0);

  const streamed = kimiDriver.createStreamSession();
  for (const event of events) streamed.acceptEvent(event);
  const snap = streamed.snapshot();
  assert.equal(snap.recent_activities.length, 1);
  assert.equal(snap.recent_activities[0].tool, 'Read');
  assert.equal(snap.recent_activities[0].status, 'done');
  assert.match(snap.recent_activities[0].input_preview, /README\.md/);
  assert.match(snap.recent_activities[0].output_preview, /temp repo/);
  assert.deepEqual(snap.touched_files, []);
  assert.equal(streamed.finalize(0).ok, true);
  const done = streamed.finalize(0);
  assert.equal(done.payload.response, FINAL_EVENTS[0].content);
  const finalSnap = streamed.snapshot();
  assert.equal(finalSnap.latest_text.status, 'done');
  assert.equal(finalSnap.latest_text.text, FINAL_EVENTS[0].content);

  const arrayStdout = ndjson(
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '第一段' },
        { type: 'thinking', text: '忽略' },
        { type: 'text', text: '第二段' },
      ],
      usage: { input_tokens: 12, output_tokens: 5 },
    },
    { type: 'session.resume_hint', session_id: 'kimi-arr-1' }
  );
  const arrayRes = runStream(arrayStdout);
  assert.equal(arrayRes.ok, true);
  assert.equal(arrayRes.payload.response, '第一段第二段');
  assert.deepEqual(arrayRes.payload.usage, { input_tokens: 12, output_tokens: 5 });
  const arrayFg = foreground(arrayStdout);
  assert.equal(arrayFg.response, '第一段第二段');
  assert.deepEqual(arrayFg.usage, { input_tokens: 12, output_tokens: 5 });
});

test('kimi rejects incomplete streams, empty replies, hint-only, and later tool calls', () => {
  const assistant = (content, extra = {}) => ({ role: 'assistant', content, ...extra });
  const toolOnly = (id, content) => [
    {
      role: 'assistant',
      tool_calls: [{ id, name: 'Read', arguments: '{"file_path":"a"}' }],
      ...(content === undefined ? {} : { content }),
    },
    { role: 'tool', tool_call_id: id, name: 'Read', content: 'ok' },
  ];
  const cases = [
    [ndjson(HINT), /final assistant reply/],
    [ndjson(assistant(''), HINT), /final assistant reply/],
    [ndjson(assistant('   \n'), HINT), /final assistant reply/],
    [ndjson(assistant('正文没有提示行')), /session\.resume_hint/],
    [ndjson(assistant('正文', { tool_calls: [] }), HINT), null],
    [ndjson(assistant('旧候选'), ...toolOnly('c1'), HINT), /final assistant reply/],
    [ndjson(...toolOnly('c2', '带工具调用的文本不是最终答案'), HINT), /final assistant reply/],
  ];
  for (const [stdout, expected] of cases) {
    const fin = runStream(stdout);
    if (expected === null) {
      assert.equal(fin.ok, true);
      assert.equal(fin.payload.response, '正文');
    } else {
      assert.equal(fin.ok, false, `expected failure for ${stdout}`);
      assert.equal(fin.payload, null);
      assert.match(fin.streamFailure || '', expected);
      assert.throws(() => foreground(stdout), expected);
    }
  }
});

test('kimi rejects errors, bad exits, conflicts, mismatches, busy, and timeouts', () => {
  const reply = ndjson({ role: 'assistant', content: '完整正文' }, HINT);
  const truncated = ndjson({ role: 'assistant', content: '完整正文' }).trimEnd();
  const errorCases = [
    [
      ndjson(
        { role: 'assistant', content: '旧答案' },
        { type: 'error', message: 'post-reply boom' },
        HINT
      ),
      0,
      null,
      /post-reply boom/,
    ],
    [ndjson({ type: 'error', message: 'auth failed' }, HINT), 0, null, /auth failed/],
    [reply, 1, null, /code 1/],
    [reply, null, 'SIGKILL', /signal SIGKILL/],
    [truncated + '\n' + JSON.stringify(HINT).slice(0, -20), 0, null, /malformed|incomplete/i],
  ];
  for (const [stdout, exitCode, signal, expected] of errorCases) {
    const fin = runStream(stdout, { exitCode, signal, stderr: 'stderr detail' });
    assert.equal(fin.ok, false, `expected failure for ${stdout}`);
    assert.equal(fin.payload, null);
    assert.match(fin.streamFailure || '', expected);
    assert.throws(
      () => foreground(stdout, { exitCode, signal, stderr: 'stderr detail' }),
      expected
    );
  }
  const lateTools = ndjson(
    { role: 'assistant', content: '正文' },
    HINT,
    { role: 'assistant', tool_calls: [{ id: 'late', name: 'Read' }] },
    { role: 'tool', tool_call_id: 'late', name: 'Read', content: 'ok' }
  );
  assert.equal(runStream(lateTools).ok, false);
  const conflict = ndjson(
    { role: 'assistant', content: '正文' },
    { type: 'session.resume_hint', session_id: 'id-a' },
    { type: 'session.resume_hint', session_id: 'id-b' }
  );
  assert.match(runStream(conflict).streamFailure || '', /conflicting/i);
  const repeated = runStream(ndjson({ role: 'assistant', content: '正文' }, HINT, HINT));
  assert.equal(repeated.ok, true);
  for (const sessionId of [' ', '--auto', 'id;other', 'x'.repeat(257)]) {
    const emptyHint = ndjson(
      { role: 'assistant', content: '正文' },
      { type: 'session.resume_hint', session_id: sessionId }
    );
    assert.match(runStream(emptyHint).streamFailure || '', /invalid or empty/i);
  }

  const seen = [];
  const mismatchStdout = ndjson(
    { role: 'assistant', content: '正文' },
    { type: 'session.resume_hint', session_id: 'id-other' }
  );
  const mismatch = runStream(mismatchStdout, {
    expectedConversationId: 'id-expected',
    onConversation: (id) => seen.push(id),
  });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.streamFailure || '', /does not match the expected conversation/i);
  assert.deepEqual(seen, []);
  const expectedOk = runStream(ndjson({ role: 'assistant', content: '正文' }, HINT), {
    expectedConversationId: 'kimi-sess-1',
    onConversation: (id) => seen.push(id),
  });
  assert.equal(expectedOk.ok, true);
  assert.deepEqual(seen, ['kimi-sess-1']);

  const busy = runStream(ndjson(HINT), { exitCode: 4 });
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, 'target_error');
  assert.match(busy.streamFailure || '', /busy/i);
  assert.equal(busy.native.exit_code, 4);
  assert.equal(busy.native.session_busy, true);
  assert.throws(
    () => foreground(ndjson(HINT), { exitCode: 4 }),
    (err) => {
      assert.match(err.message, /busy/i);
      assert.equal(err.native.exit_code, 4);
      assert.equal(err.native.session_busy, true);
      return true;
    }
  );
  const withAnswer = ndjson({ role: 'assistant', content: '写完挂起' }, HINT);
  for (const stopReason of ['hard_timeout', 'canceled']) {
    const session = kimiDriver.createStreamSession();
    session.acceptEvent({ role: 'assistant', content: '写完挂起' });
    session.acceptEvent(HINT);
    const result = session.finalize({ exitCode: 0, stopReason });
    assert.equal(result.ok, false);
    assert.equal(result.reason, stopReason);
    assert.equal(result.payload, null);
    assert.equal(result.cleanupWarning, false);
  }
  assert.equal(runStream(withAnswer, { exitCode: 0 }).ok, true);
});

test('kimi parser handles CRLF, no trailing newline, UTF-8 splits, and long lines', () => {
  const lf = ndjson(
    { role: 'assistant', content: '中文分片答案' },
    { type: 'session.resume_hint', session_id: 'kimi-fmt-1' }
  );
  const crlf = lf.replace(/\n/g, '\r\n');
  assert.equal(foreground(crlf).response, '中文分片答案');
  assert.equal(runStream(crlf).payload.response, '中文分片答案');
  const noTrailing = lf.trimEnd();
  assert.equal(foreground(noTrailing).response, '中文分片答案');
  assert.equal(runStream(noTrailing).payload.response, '中文分片答案');
  const buffer = Buffer.from(lf, 'utf8');
  const cjkOffset = buffer.indexOf(Buffer.from('中', 'utf8')) + 1;
  const splitResult = runStream(lf, { chunks: [cjkOffset, 1, 2, 3] });
  assert.equal(splitResult.ok, true);
  assert.equal(splitResult.payload.response, '中文分片答案');
  assert.equal(splitResult.payload.conversation_id, 'kimi-fmt-1');
  const longText = '长'.repeat(70000) + 'END';
  const longStdout = ndjson(
    { role: 'assistant', content: longText },
    { type: 'session.resume_hint', session_id: 'kimi-long-1' }
  );
  assert.equal(foreground(longStdout).response, longText);
  const longStream = runStream(longStdout);
  assert.equal(longStream.ok, true);
  assert.equal(longStream.payload.response, longText);
});

test('kimi fake mirrors 2.11.0 flags, logs args, and supports offline sessions', (t) => {
  const dir = makeTempDir();
  t.after(() => rmTree(dir));
  const version = runFake(['--version']);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), '2.11.0');
  const help = runFake(['--help']);
  assert.equal(help.code, 0);
  for (const flag of [
    '--prompt',
    '--stdin',
    '--output-format',
    'stream-json',
    '--model',
    '--session',
    '-S',
    '--agent-file',
    '--version',
    '--help',
  ]) {
    assert.ok(help.stdout.includes(flag), `help missing ${flag}`);
  }
  for (const args of [
    ['--print'],
    ['--wire'],
    ['-c'],
    [...BASE_ARGS, '-S'],
    [...BASE_ARGS, '--prompt', 'inline'],
    [...BASE_ARGS],
    [...BASE_ARGS, '-S', 'kimi-sess-1', '--agent-file', AGENT_FILE],
    [...BASE_ARGS, '--unknown-flag'],
  ]) {
    const rejected = runFake(args, { cwd: dir, input: 'prompt' });
    assert.equal(rejected.code, 2, `${args.join(' ')} => ${rejected.stderr}`);
    assert.match(rejected.stderr, /fake-kimi:/);
  }

  const prompt = '机密提示词 — 中文\n"quotes" and \'single\' 结束';
  const logFile = path.join(dir, 'argv.log');
  const env = { FAKE_KIMI_ARGV_LOG: logFile, FAKE_KIMI_SESSION_ID: 'kimi-sess-fixed' };
  const askRun = runInvocation(
    { kind: 'ask', prompt, workspace: dir, model: 'kimi-code/k3.2-flash' },
    { env }
  );
  assert.equal(askRun.code, 0, askRun.stderr);
  const logText = fs.readFileSync(logFile, 'utf8');
  assert.ok(!logText.includes('机密提示词'));
  const logged = JSON.parse(logText.trim().split('\n')[0]);
  assert.deepEqual(logged, {
    argv: askRun.inv.args,
    cwd: dir,
    model: 'kimi-code/k3.2-flash',
    session_id: null,
    agent_file: AGENT_FILE,
    stdin_bytes: Buffer.byteLength(prompt, 'utf8'),
    stdin_text_sha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
    resumed: false,
  });
  const askParsed = foreground(askRun.stdout);
  assert.match(askParsed.response, /^Status: DONE\n/);
  assert.ok(askParsed.response.includes(prompt), askParsed.response);
  assert.match(askParsed.response, /kimi_model=kimi-code\/k3\.2-flash/);
  assert.match(askParsed.response, /resumed=false/);
  assert.equal(askParsed.conversationId, 'kimi-sess-fixed');

  const resumeRun = runInvocation(
    {
      kind: 'send',
      prompt: 'follow up',
      workspace: dir,
      readonly: true,
      conversationId: 'kimi-sess-resume',
    },
    { env: { FAKE_KIMI_ARGV_LOG: logFile } }
  );
  assert.equal(resumeRun.code, 0, resumeRun.stderr);
  const resumeParsed = foreground(resumeRun.stdout);
  assert.match(resumeParsed.response, /session=kimi-sess-resume resumed=true/);
  assert.equal(resumeParsed.conversationId, 'kimi-sess-resume');
  const logs = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(logs.length, 2);
  assert.equal(logs[1].resumed, true);
  assert.equal(logs[1].session_id, 'kimi-sess-resume');
  assert.equal(logs[1].agent_file, null);

  const fresh1 = foreground(runInvocation({ kind: 'ask', prompt: 'a', workspace: dir }).stdout);
  const fresh2 = foreground(runInvocation({ kind: 'ask', prompt: 'b', workspace: dir }).stdout);
  assert.notEqual(fresh1.conversationId, fresh2.conversationId);
  assert.match(fresh1.conversationId, /^kimi-/);
  assert.ok(fresh1.conversationId.length <= 256);
});

test('kimi fake supports error, busy, hint, format, and delay injection modes', (t) => {
  const dir = makeTempDir();
  t.after(() => rmTree(dir));
  const runWith = (env) => runInvocation({ kind: 'ask', prompt: 'ping', workspace: dir }, { env });
  const cases = [
    [{ FAKE_KIMI_FAIL: '1' }, /Simulated Kimi execution failure/],
    [{ FAKE_KIMI_STDERR_FAIL: '1' }, /code 1: Simulated Kimi stderr failure/],
    [
      { FAKE_KIMI_FAIL_AFTER_REPLY: '1', FAKE_KIMI_ERROR_MESSAGE: 'post-reply boom' },
      /post-reply boom/,
    ],
    [{ FAKE_KIMI_NONZERO_EXIT: '1' }, /code 1/],
    [{ FAKE_KIMI_SESSION_BUSY: '1' }, /busy/i],
    [{ FAKE_KIMI_HINT_MISSING: '1' }, /session\.resume_hint/],
    [{ FAKE_KIMI_HINT_EMPTY: '1' }, /invalid or empty/],
    [{ FAKE_KIMI_CONFLICTING_HINTS: '1' }, /conflicting/],
    [{ FAKE_KIMI_EMPTY_REPLY: '1' }, /final assistant reply/],
    [{ FAKE_KIMI_TOOL_ONLY: '1' }, /final assistant reply/],
    [{ FAKE_KIMI_MALFORMED_JSON: '1' }, /malformed|incomplete/i],
  ];
  for (const [env, expected] of cases) {
    const res = runWith(env);
    assert.throws(
      () => foreground(res.stdout, { stderr: res.stderr, exitCode: res.code }),
      expected
    );
  }
  const busy = runWith({ FAKE_KIMI_SESSION_BUSY: '1' });
  assert.equal(busy.code, 4);
  assert.throws(
    () => foreground(busy.stdout, { stderr: busy.stderr, exitCode: busy.code }),
    (err) => {
      assert.match(err.message, /busy/i);
      assert.equal(err.native.exit_code, 4);
      return true;
    }
  );
  const resumeRun = (conversationId, env) =>
    runInvocation(
      { kind: 'send', prompt: 'ping', workspace: dir, readonly: true, conversationId },
      { env }
    );
  assert.equal(resumeRun('kimi-busy-1', { FAKE_KIMI_BUSY_SESSION_ID: 'kimi-busy-1' }).code, 4);
  assert.equal(resumeRun('kimi-free-1', { FAKE_KIMI_BUSY_SESSION_ID: 'kimi-busy-1' }).code, 0);
  const expectedId = 'kimi-expected-1';
  const mismatchRun = runInvocation(
    {
      kind: 'send',
      prompt: 'ping',
      workspace: dir,
      readonly: true,
      conversationId: expectedId,
    },
    { env: { FAKE_KIMI_HINT_SESSION_ID: 'id-wrong' } }
  );
  const mismatch = runStream(mismatchRun.stdout, { expectedConversationId: expectedId });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.streamFailure || '', /does not match the expected conversation/);
  const arrayReply = runWith({ FAKE_KIMI_CONTENT_ARRAY: '1' });
  assert.match(foreground(arrayReply.stdout).response, /prompt_echo=ping/);
  assert.deepEqual(foreground(runWith({ FAKE_KIMI_USAGE: '1' }).stdout).usage, {
    input_tokens: 12,
    output_tokens: 5,
  });
  assert.ok(foreground(runWith({ FAKE_KIMI_NO_TRAILING_NEWLINE: '1' }).stdout).conversationId);
  assert.ok(foreground(runWith({ FAKE_KIMI_CRLF: '1' }).stdout).response.includes('ping'));
  const started = Date.now();
  const delayed = runWith({ FAKE_KIMI_DELAY_MS: '150' });
  assert.ok(Date.now() - started >= 100);
  assert.equal(delayed.code, 0, delayed.stderr);
});
