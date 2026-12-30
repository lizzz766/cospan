#!/usr/bin/env node
// Deterministic fake for Kimi Code CLI 2.11.0 driver tests.
// Env injection:
//   FAKE_KIMI_ARGV_LOG=<file>            append redacted argv/cwd/session metadata JSONL
//   FAKE_KIMI_SESSION_ID=<id>            fixed ID for new sessions (default: unique per run)
//   FAKE_KIMI_HINT_SESSION_ID=<id>       override session.resume_hint session_id
//   FAKE_KIMI_HINT_EMPTY=1               emit an empty resume hint session_id
//   FAKE_KIMI_HINT_MISSING=1             omit the resume hint line
//   FAKE_KIMI_CONFLICTING_HINTS=1        emit two different resume hint IDs
//   FAKE_KIMI_EMPTY_REPLY=1              emit an empty final assistant message
//   FAKE_KIMI_TOOL_ONLY=1                emit a tool call/result but no final assistant message
//   FAKE_KIMI_NO_TOOL_EVENTS=1           skip default intermediate tool call/result events
//   FAKE_KIMI_CONTENT_ARRAY=1            emit final content as text segments array
//   FAKE_KIMI_USAGE=1                    include usage on final assistant event
//   FAKE_KIMI_NO_TRAILING_NEWLINE=1      omit newline on final line
//   FAKE_KIMI_CRLF=1                     emit CRLF line endings
//   FAKE_KIMI_MALFORMED_JSON=1           emit one malformed JSON line before the hint
//   FAKE_KIMI_FAIL=1                     emit error event and exit 1
//   FAKE_KIMI_STDERR_FAIL=1              write stderr and exit 1 with no JSON
//   FAKE_KIMI_FAIL_AFTER_REPLY=1         emit final reply, error event, hint, exit 0
//   FAKE_KIMI_ERROR_MESSAGE=<text>       override injected error message
//   FAKE_KIMI_NONZERO_EXIT=1             emit valid reply+hint then exit 1
//   FAKE_KIMI_SESSION_BUSY=1             stderr session busy and native exit 4
//   FAKE_KIMI_BUSY_SESSION_ID=<id>       native exit 4 only when resuming that ID
//   FAKE_KIMI_DELAY_MS=<ms>              delay before output
//   FAKE_KIMI_HANG_MS=<ms>               hang after emitting output before exit
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const HELP_TEXT = [
  'Usage: kimi [options]',
  '  -p                         Non-interactive print mode',
  '  --prompt <text>            Inline prompt (cannot combine with --stdin)',
  '  --stdin                    Read the prompt from UTF-8 stdin',
  '  --output-format <format>   Output format: stream-json',
  '  --model <alias>            Full model alias (omitted inherits local config)',
  '  -S, --session <id>         Resume an explicit session by ID',
  '  --agent-file <file>        Fixed read-only Markdown agent file (new sessions)',
  '  --version                  Print version',
  '  --help                     Print help',
].join('\n');

const FORBIDDEN_FLAGS = new Set([
  '-c',
  '--continue',
  '--resume',
  '--print',
  '--wire',
  '--work-dir',
  '--thinking',
  '--no-thinking',
  '--plan',
  '--auto',
  '--yolo',
]);

function fail(message) {
  process.stderr.write(`fake-kimi: ${message}\n`);
  process.exit(2);
}

function redactArgv(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    out.push(arg);
    if (arg === '--prompt' && i + 1 < argv.length) {
      out.push('<redacted>');
      i += 1;
    }
  }
  return out;
}

function setFlagValue(state, seen, arg, key, value) {
  if (value === undefined) fail(`${arg} requires a value`);
  if (key !== 'prompt' && (!value || value.startsWith('-'))) fail(`${arg} requires a value`);
  if (key === 'sessionId' && state.sessionId !== null) fail('duplicate session flag');
  if (seen.has(key)) fail(`duplicate ${arg}`);
  seen.add(key);
  state[key] = value;
}

function parseFakeKimiArgs(argv) {
  const state = {
    print: false,
    stdin: false,
    outputFormat: null,
    model: null,
    sessionId: null,
    agentFile: null,
    prompt: null,
    promptSeen: false,
  };
  const valueFlags = {
    '--output-format': 'outputFormat',
    '--model': 'model',
    '-S': 'sessionId',
    '--session': 'sessionId',
    '--agent-file': 'agentFile',
    '--prompt': 'prompt',
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-p') {
      state.print = true;
      continue;
    }
    if (arg === '--stdin') {
      state.stdin = true;
      continue;
    }
    if (FORBIDDEN_FLAGS.has(arg)) fail(`unsupported legacy flag ${arg}`);
    if (Object.hasOwn(valueFlags, arg)) {
      const key = valueFlags[arg];
      setFlagValue(state, seen, arg, key, argv[++i]);
      continue;
    }
    if (arg.startsWith('-')) fail(`unknown option ${arg}`);
    if (state.promptSeen) fail(`unexpected positional argument ${arg}`);
    state.prompt = arg;
    state.promptSeen = true;
  }
  return state;
}

function validateFakeKimiArgs(st) {
  if (!st.print) fail('interactive TUI not supported; pass -p');
  if (st.outputFormat !== 'stream-json') {
    fail(`expected --output-format stream-json, got ${st.outputFormat || 'missing'}`);
  }
  if (st.stdin && (st.promptSeen || st.prompt !== null)) {
    fail('cannot combine --stdin with an inline prompt');
  }
  if (!st.stdin && !st.promptSeen) fail('missing prompt: pass --stdin or --prompt');
  if (st.sessionId !== null && st.agentFile !== null) {
    fail('cannot combine -S/--session with --agent-file');
  }
  if (st.sessionId === null && st.agentFile === null) {
    fail('new sessions require --agent-file');
  }
  if (st.agentFile !== null) {
    let content;
    try {
      content = fs.readFileSync(st.agentFile, 'utf8');
    } catch {
      fail(`cannot read --agent-file ${st.agentFile}`);
    }
    if (
      !/^tools: \[Read(?:, Write, Edit, Bash)?\]$/m.test(content) ||
      !/^subagents: \[\]$/m.test(content)
    ) {
      fail('--agent-file must use an approved tool list and disable subagents');
    }
  }
}

function readPrompt(st) {
  const prompt = st.stdin ? fs.readFileSync(0, 'utf8') : st.prompt;
  if (!prompt || !prompt.trim()) fail('prompt is empty');
  return prompt;
}

function writeArgvLog(st, cwd, prompt) {
  const logFile = process.env.FAKE_KIMI_ARGV_LOG;
  if (!logFile) return;
  const entry = {
    argv: redactArgv(process.argv.slice(2)),
    cwd,
    model: st.model || 'inherit',
    session_id: st.sessionId,
    agent_file: st.agentFile,
    stdin_bytes: Buffer.byteLength(prompt, 'utf8'),
    stdin_text_sha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
    resumed: st.sessionId !== null,
  };
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
}

function resolveSessionId(st) {
  if (st.sessionId !== null) return st.sessionId;
  if (process.env.FAKE_KIMI_SESSION_ID) return process.env.FAKE_KIMI_SESSION_ID;
  const rand = Math.random().toString(36).slice(2, 8);
  return `kimi-${process.pid}-${Date.now().toString(36)}-${rand}`;
}

function buildSummary(st, prompt, sessionId) {
  return (
    `Status: DONE\n` +
    `kimi_model=${st.model || 'inherit'} session=${sessionId} ` +
    `resumed=${st.sessionId !== null} agent_file=${st.agentFile || 'none'} ` +
    `cwd=${process.cwd()}\nprompt_echo=${prompt}`
  );
}

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.11.0\n');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`${HELP_TEXT}\n`);
  process.exit(0);
}

const st = parseFakeKimiArgs(argv);
validateFakeKimiArgs(st);
const prompt = readPrompt(st);
const cwd = process.cwd();
writeArgvLog(st, cwd, prompt);

const sessionId = resolveSessionId(st);
const hintId =
  process.env.FAKE_KIMI_HINT_EMPTY === '1'
    ? ''
    : process.env.FAKE_KIMI_HINT_SESSION_ID !== undefined
      ? process.env.FAKE_KIMI_HINT_SESSION_ID
      : sessionId;
const crlf = process.env.FAKE_KIMI_CRLF === '1';
const eol = crlf ? '\r\n' : '\n';
const writeLine = (obj, { newline = true } = {}) => {
  process.stdout.write(JSON.stringify(obj) + (newline ? eol : ''));
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const delayMs = Number(process.env.FAKE_KIMI_DELAY_MS || 0);
if (delayMs > 0) await sleep(delayMs);

const busy =
  process.env.FAKE_KIMI_SESSION_BUSY === '1' ||
  (Boolean(process.env.FAKE_KIMI_BUSY_SESSION_ID) &&
    process.env.FAKE_KIMI_BUSY_SESSION_ID === sessionId);
if (busy) {
  process.stderr.write(`Session is busy: ${sessionId}\n`);
  process.exit(4);
}
if (process.env.FAKE_KIMI_STDERR_FAIL === '1') {
  process.stderr.write('Simulated Kimi stderr failure\n');
  process.exit(1);
}
const errorMessage = process.env.FAKE_KIMI_ERROR_MESSAGE || 'Simulated Kimi execution failure';
if (process.env.FAKE_KIMI_FAIL === '1') {
  writeLine({ type: 'error', message: errorMessage });
  process.exit(1);
}

writeLine({ role: 'meta', type: 'system.version', version: '2.11.0' });
if (process.env.FAKE_KIMI_NO_TOOL_EVENTS !== '1') {
  writeLine({
    role: 'assistant',
    content: 'Kimi fake intermediate step; not the final answer.',
    tool_calls: [
      {
        id: 'call_fake_1',
        type: 'function',
        function: { name: 'Read', arguments: JSON.stringify({ file_path: 'README.md' }) },
      },
    ],
  });
  writeLine({
    role: 'tool',
    tool_call_id: 'call_fake_1',
    name: 'Read',
    content: '# temp repo\n',
  });
}

const toolOnly = process.env.FAKE_KIMI_TOOL_ONLY === '1';
if (!toolOnly) {
  const summary = buildSummary(st, prompt, sessionId);
  const contentArray = process.env.FAKE_KIMI_CONTENT_ARRAY === '1';
  const split = Math.floor(summary.length / 2);
  const content = contentArray
    ? [
        { type: 'text', text: summary.slice(0, split) },
        { type: 'text', text: summary.slice(split) },
      ]
    : process.env.FAKE_KIMI_EMPTY_REPLY === '1'
      ? ''
      : summary;
  writeLine({
    role: 'assistant',
    content,
    ...(process.env.FAKE_KIMI_USAGE === '1'
      ? { usage: { input_tokens: 12, output_tokens: 5 } }
      : {}),
  });
}

const failAfter = process.env.FAKE_KIMI_FAIL_AFTER_REPLY === '1';
if (failAfter) writeLine({ type: 'error', message: errorMessage });

if (process.env.FAKE_KIMI_MALFORMED_JSON === '1') {
  process.stdout.write('{"role":"assistant","content":"truncated"\n');
}

const noTrailing = process.env.FAKE_KIMI_NO_TRAILING_NEWLINE === '1';
if (process.env.FAKE_KIMI_HINT_MISSING !== '1') {
  writeLine(
    { role: 'meta', type: 'session.resume_hint', session_id: hintId, content: 'Resume session' },
    { newline: !noTrailing }
  );
  if (process.env.FAKE_KIMI_CONFLICTING_HINTS === '1') {
    writeLine({ type: 'session.resume_hint', session_id: `${sessionId}-conflict` });
  }
}

const hangMs = Number(process.env.FAKE_KIMI_HANG_MS || 0);
if (hangMs > 0) await sleep(hangMs);
if (process.env.FAKE_KIMI_NONZERO_EXIT === '1') process.exit(1);
