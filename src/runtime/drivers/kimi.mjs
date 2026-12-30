import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActivityTracker, excerpt } from '../observation.mjs';
import {
  createSessionCapturer,
  replayForegroundNdjson,
  resolveDriverModelAndEffort,
} from './shared.mjs';
import { createStreamOutcome } from './stream-outcome.mjs';

export const KIMI_READONLY_AGENT_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'kimi-readonly.md'
);

const KIMI_EDIT_AGENT_FILE = fileURLToPath(new URL('./kimi-edit.md', import.meta.url));

const SESSION_ID_MAX_LENGTH = 256;
const SESSION_BUSY_MESSAGE =
  'Kimi session is busy (native exit code 4); wait for the active run to finish or ' +
  'resume a different conversation.';
const KIMI_STREAM_ERROR = 'Kimi stream error.';
const KIMI_INCOMPLETE = 'Kimi stream incomplete.';

const KIMI_EFFORT = {
  targetId: 'kimi',
  validEfforts: new Set(),
  expectedLabel: 'inherit',
};

const KIMI_CANCEL_TYPES = new Set(['canceled', 'cancelled', 'cancel', 'aborted', 'abort']);
const KIMI_TIMEOUT_TYPES = new Set(['timeout', 'hard_timeout', 'timed_out']);
const KIMI_BAD_FINISH_REASONS = new Set([
  'canceled',
  'cancelled',
  'error',
  'timeout',
  'max_tokens',
  'length',
  'content_filter',
  'aborted',
  'failed',
]);

export function resolveKimiModelAndEffort(options = {}) {
  return resolveDriverModelAndEffort({
    ...options,
    ...KIMI_EFFORT,
    defaultSendModel: 'inherit',
    defaultSendEffort: 'inherit',
    defaultAskEffort: 'inherit',
  });
}

function normalizeSessionId(value) {
  if (typeof value !== 'string') return null;
  if (!value || value.length > SESSION_ID_MAX_LENGTH) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value)) return null;
  return value;
}

export function validateKimiAccess({
  kind = 'send',
  readonly,
  permissions = 'unrestricted',
  conversationId = null,
  prior,
} = {}) {
  const effectiveReadonly = kind === 'ask' || readonly;
  if (typeof effectiveReadonly !== 'boolean') {
    throw new Error(
      'kimi send requires --readonly for review or --write for automatic edits and shell commands.'
    );
  }
  if (permissions === 'restricted') {
    throw new Error('kimi does not support --restricted OS isolation.');
  }
  // Kimi restores the original agent with -S. It cannot accept a new profile on resume.
  if (
    conversationId &&
    prior !== undefined &&
    (prior?.target !== 'kimi' ||
      prior.conversation_id !== conversationId ||
      prior.readonly !== effectiveReadonly)
  ) {
    throw new Error('Cannot change Kimi session or access on resume. Start a new job instead.');
  }
  let resumeId = null;
  if (conversationId !== null && conversationId !== undefined) {
    resumeId = normalizeSessionId(conversationId);
    if (!resumeId) {
      throw new Error('invalid kimi conversation ID for resume; expected a non-empty session_id.');
    }
  }
  return { kind, readonly: effectiveReadonly, permissions, conversationId: resumeId };
}
export const validateAccess = validateKimiAccess;

function assertKimiEffort(effort) {
  const raw = String(effort ?? '').trim();
  if (!raw || raw.toLowerCase() === 'inherit') return;
  throw new Error(`invalid --effort "${raw}" for kimi (expected inherit)`);
}

function extractKimiContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  let out = '';
  for (const segment of content) {
    if (typeof segment === 'string') {
      out += segment;
      continue;
    }
    if (!segment || typeof segment !== 'object') continue;
    const type = segment.type;
    if (type && type !== 'text' && type !== 'output_text') continue;
    if (typeof segment.text === 'string') out += segment.text;
    else if (typeof segment.content === 'string') out += segment.content;
  }
  return out;
}

function parseKimiToolArgs(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function normalizeKimiToolCall(item) {
  const fn = item.function && typeof item.function === 'object' ? item.function : {};
  const name = item.name || fn.name || item.tool || item.type || 'tool';
  const id = item.id || item.tool_call_id || item.toolCallId;
  const rawArgs = item.arguments ?? item.args ?? item.input ?? fn.arguments ?? fn.input;
  return {
    id: typeof id === 'string' && id ? id : null,
    name,
    input: parseKimiToolArgs(rawArgs),
  };
}

function extractKimiToolCalls(event) {
  const raw = event.tool_calls ?? event.toolCalls;
  if (!Array.isArray(raw)) return [];
  const calls = [];
  for (const item of raw) {
    if (item && typeof item === 'object') calls.push(normalizeKimiToolCall(item));
  }
  return calls;
}

function extractKimiTouchedFiles(toolName, input) {
  const mutating = /(?:write|edit|patch|delete)/i.test(String(toolName || ''));
  if (!mutating || !input || typeof input !== 'object') return [];
  const candidate = input.file_path || input.path || input.filePath || input.target_file;
  return typeof candidate === 'string' && candidate ? [candidate] : [];
}

function projectKimiToolCall(call, ctx) {
  const id = call.id || `kimi_tool_${++ctx.toolSeq}`;
  ctx.toolNames.set(id, call.name);
  ctx.tracker.upsertActivity({
    key: id,
    tool: call.name,
    status: 'running',
    input: call.input,
    touchedFiles: extractKimiTouchedFiles(call.name, call.input),
  });
}

function kimiToolResultIsError(event) {
  if (event.is_error === true || event.isError === true) return true;
  if (event.error !== undefined && event.error !== null && event.error !== false) {
    if (typeof event.error !== 'string' || event.error.trim()) return true;
  }
  const status = String(event.status || '').toLowerCase();
  return status === 'error' || status === 'failed';
}

function projectKimiToolResult(event, ctx) {
  const rawId = event.tool_call_id || event.toolCallId || event.call_id || event.id;
  const id = typeof rawId === 'string' && rawId ? rawId : `kimi_tool_result_${++ctx.toolSeq}`;
  const name = event.name || event.tool_name || event.toolName || ctx.toolNames.get(id) || 'tool';
  const content = extractKimiContent(event.content);
  const output =
    event.error ?? event.output ?? event.result ?? (content !== null ? content : event.content);
  ctx.tracker.upsertActivity({
    key: id,
    tool: name,
    status: kimiToolResultIsError(event) ? 'error' : 'done',
    ...(output !== undefined ? { output } : {}),
  });
}

function nonEmptyErrorField(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

function pickKimiErrorMessage(event, fallback) {
  const candidates = [
    event.message,
    event.error,
    event.error?.message,
    event.error?.detail,
    event.detail,
    typeof event.content === 'string' ? event.content : null,
  ];
  for (const raw of candidates) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text) return text;
  }
  if (event.error && typeof event.error === 'object') {
    try {
      const serialized = JSON.stringify(event.error);
      if (serialized && serialized !== '{}') return serialized;
    } catch {}
  }
  return fallback;
}

function extractKimiFatalError(event) {
  if (!event || typeof event !== 'object' || event.role === 'tool') return null;
  if (event.type === 'session.resume_hint') return null;
  const type = String(event.type || '').toLowerCase();
  const role = String(event.role || '').toLowerCase();
  const errorLike =
    type === 'error' || type === 'turn.error' || type === 'session.error' || role === 'error';
  const explicit =
    nonEmptyErrorField(event.error) || event.is_error === true || event.isError === true;
  if (!errorLike && !explicit) return null;
  return pickKimiErrorMessage(event, 'Kimi stream reported an error.');
}

function extractKimiStopFailure(event) {
  if (!event || typeof event !== 'object' || event.role === 'tool') return null;
  const type = String(event.type || '').toLowerCase();
  if (KIMI_CANCEL_TYPES.has(type)) return 'Kimi stream reported cancellation.';
  if (KIMI_TIMEOUT_TYPES.has(type)) return 'Kimi stream timed out.';
  const reason = event.finish_reason ?? event.finishReason ?? event.stop_reason ?? event.stopReason;
  if (typeof reason === 'string' && KIMI_BAD_FINISH_REASONS.has(reason.toLowerCase())) {
    return `Kimi turn did not complete normally (finish_reason=${excerpt(reason, 64).text}).`;
  }
  return null;
}

function applyKimiAssistantEvent(event, state) {
  const calls = extractKimiToolCalls(event);
  if (calls.length > 0) {
    state.outcome.resetCompletion();
    state.replyText = null;
    for (const call of calls) projectKimiToolCall(call, state);
    return;
  }
  const text = extractKimiContent(event.content) ?? '';
  state.replyText = text;
  state.outcome.setCandidateReply(text);
  state.tracker.updateText({
    key: `${state.session.id || 'kimi'}:text`,
    text,
    delta: false,
  });
}

function handleKimiResumeHint(event, state) {
  const id = normalizeSessionId(event.session_id);
  if (!id) {
    state.outcome.markTerminalFailure(
      'Kimi session.resume_hint carried an invalid or empty session_id.',
      KIMI_STREAM_ERROR,
      { override: true }
    );
    return true;
  }
  if (state.hintId !== null) {
    if (state.hintId !== id) {
      state.outcome.markTerminalFailure(
        `Kimi stream emitted conflicting session.resume_hint IDs (${state.hintId} vs ${id}).`,
        KIMI_STREAM_ERROR,
        { override: true }
      );
    }
    return true;
  }
  if (state.expectedConversationId && state.expectedConversationId !== id) {
    state.outcome.markTerminalFailure(
      `Kimi session.resume_hint ID "${id}" does not match the expected conversation ` +
        `"${state.expectedConversationId}".`,
      KIMI_STREAM_ERROR,
      { override: true }
    );
    return true;
  }
  state.hintId = id;
  state.session.capture(id);
  return false;
}

function confirmKimiCompletionIfValid(state) {
  const reply = state.replyText;
  const hasReply = typeof reply === 'string' && reply.trim().length > 0;
  const hasHint = state.hintId !== null;
  if (!hasReply && !hasHint) {
    state.outcome.markTerminalFailure(
      'Kimi stream ended without a final assistant reply or session.resume_hint.',
      KIMI_INCOMPLETE
    );
    return;
  }
  if (!hasReply) {
    state.outcome.markTerminalFailure(
      'Kimi stream ended without a final assistant reply.',
      KIMI_INCOMPLETE
    );
    return;
  }
  if (!hasHint) {
    state.outcome.markTerminalFailure(
      'Kimi stream ended without a session.resume_hint.',
      KIMI_INCOMPLETE
    );
    return;
  }
  if (state.expectedConversationId && state.hintId !== state.expectedConversationId) {
    state.outcome.markTerminalFailure(
      `Kimi session.resume_hint ID "${state.hintId}" does not match the expected conversation ` +
        `"${state.expectedConversationId}".`,
      KIMI_STREAM_ERROR,
      { override: true }
    );
    return;
  }
  const text = state.outcome.confirmCompletion({ reply, conversationId: state.hintId });
  if (text !== undefined) {
    state.tracker.updateText({
      key: `${state.hintId}:final`,
      text,
      status: 'done',
    });
  }
}

function finalizeKimiState(exitOrCtx, state) {
  const ctx = exitOrCtx && typeof exitOrCtx === 'object' ? exitOrCtx : { exitCode: exitOrCtx };
  const exitCode = ctx.exitCode ?? null;
  const blockedStop =
    ctx.stopReason === 'canceled' ||
    ctx.stopReason === 'hard_timeout' ||
    Boolean(ctx.spawnError) ||
    Boolean(ctx.streamError) ||
    Boolean(ctx.signal);
  const busy = !blockedStop && exitCode === 4;
  if (busy) {
    state.outcome.markTerminalFailure(SESSION_BUSY_MESSAGE, 'Kimi session is busy.', {
      override: true,
    });
  }
  if (!blockedStop && exitCode === 0) confirmKimiCompletionIfValid(state);
  return state.outcome.finalize(exitOrCtx, busy ? { session_busy: true } : {});
}

export const kimiDriver = {
  id: 'kimi',
  displayName: 'Kimi Code',
  installHint:
    'Kimi Code CLI (`kimi`) was not found. Install Kimi Code CLI and verify with ' +
    '`kimi --version`.',

  humanResumeCommand(conversationId) {
    return conversationId ? `kimi -S ${conversationId}` : null;
  },

  validateAccess: validateKimiAccess,

  resolveConfig({ kind = 'send', model, effort, config } = {}) {
    return resolveKimiModelAndEffort({ kind, model, effort, config });
  },

  buildInvocation({
    kind = 'send',
    prompt,
    model = null,
    effort = null,
    workspace,
    readonly,
    permissions = 'unrestricted',
    conversationId = null,
  }) {
    const access = validateKimiAccess({ kind, readonly, permissions, conversationId });
    assertKimiEffort(effort);
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('kimi requires a non-empty prompt on stdin.');
    }
    if (typeof workspace !== 'string' || !workspace) {
      throw new Error('kimi requires a workspace directory.');
    }
    const args = ['-p', '--stdin', '--output-format', 'stream-json'];
    const trimmedModel = typeof model === 'string' ? model.trim() : '';
    if (trimmedModel && trimmedModel.toLowerCase() !== 'inherit') args.push('--model', model);
    if (access.conversationId) {
      args.push('-S', access.conversationId);
    } else {
      const profile = access.readonly ? KIMI_READONLY_AGENT_FILE : KIMI_EDIT_AGENT_FILE;
      if (!fs.existsSync(profile)) throw new Error(`kimi agent file is missing: ${profile}`);
      args.push('--agent-file', profile);
    }
    return { args, stdinText: prompt, cwd: workspace };
  },

  parseForegroundOutput(options) {
    return replayForegroundNdjson({ ...options, driver: kimiDriver });
  },

  createStreamSession({
    onConversation = () => {},
    onActivity,
    expectedConversationId = null,
  } = {}) {
    const tracker = createActivityTracker(onActivity);
    const session = createSessionCapturer(onConversation);
    const outcome = createStreamOutcome({
      target: 'kimi',
      displayName: 'Kimi Code',
      tracker,
      defaultFailureMessage: 'Kimi execution failed.',
    });
    const state = {
      tracker,
      session,
      outcome,
      toolNames: new Map(),
      toolSeq: 0,
      expectedConversationId:
        typeof expectedConversationId === 'string' && expectedConversationId
          ? expectedConversationId
          : null,
      hintId: null,
      replyText: null,
    };
    const warn = (message) => {
      tracker.warn(message);
      if (typeof message === 'string' && /^(?:Malformed record|Oversized record)/.test(message)) {
        outcome.markTerminalFailure(
          `Kimi stream output was incomplete or malformed (${message})`,
          KIMI_STREAM_ERROR
        );
      }
    };

    return {
      warn,
      snapshot: tracker.snapshot,
      writeStderr: outcome.noteStderr,
      acceptEvent(event) {
        tracker.touch();
        if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
        if (event.usage && typeof event.usage === 'object') outcome.setUsage(event.usage);
        const fatal = extractKimiFatalError(event);
        if (fatal) {
          outcome.markTerminalFailure(fatal, KIMI_STREAM_ERROR, { override: true });
          return true;
        }
        const stopFailure = extractKimiStopFailure(event);
        if (stopFailure) {
          outcome.markTerminalFailure(stopFailure, KIMI_STREAM_ERROR, { override: true });
          return true;
        }
        if (event.type === 'session.resume_hint') {
          return handleKimiResumeHint(event, state);
        }
        const role = String(event.role || '').toLowerCase();
        if (role === 'assistant') {
          applyKimiAssistantEvent(event, state);
        } else if (role === 'tool') {
          outcome.resetCompletion();
          state.replyText = null;
          projectKimiToolResult(event, state);
        }
        return false;
      },
      finalize(exitOrCtx) {
        return finalizeKimiState(exitOrCtx, state);
      },
    };
  },
};
