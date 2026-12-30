'use strict';

const { spawn } = require('node:child_process');
const { isAbsolute, relative } = require('node:path');
const { realpathSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const { createDiagnostics } = require('./cli-diagnostics.cjs');

const header = /^(?:来自企业微信：\r?\n)?\[wecom-request:([0-9a-f]{32})\](?=\r?\n|$)/;

const footer = /桥接自动回发，请勿代发或复述标记。\r?\n\[wecom-request:([0-9a-f]{32})\]$/;

function openReader(codexPath, workingDir, execute, timeoutMs, diagnosticOptions) {
  const diagnostics = diagnosticOptions && createDiagnostics('app-server', diagnosticOptions.prompt, diagnosticOptions.onDiagnostic);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.toUpperCase() !== 'WECOM_BOT_SECRET'));
  const child = execute(codexPath, ['app-server', '--stdio'], {
    cwd: workingDir, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', diagnostics ? 'pipe' : 'ignore'],
  });
  child.stderr?.on('data', chunk => diagnostics?.capture(chunk.toString('utf8')));
  child.on('close', (code, signal) => diagnostics?.report(code, signal));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let nextId = 0, pending, closed = false;
  function disconnected() {
    closed = true;
    pending?.reject(new Error('Codex reply reader disconnected'));
  }
  child.on('error', disconnected);
  child.on('close', disconnected);
  child.stdin.on('error', disconnected);
  child.stdout.on('error', disconnected);
  lines.on('line', line => {
    if (!pending) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== pending.id) return;
    if (Object.hasOwn(message, 'result')) pending.resolve(message.result);
    else {
      const detail = message.error?.message;
      diagnostics?.error(detail);
      const error = new Error('Codex app-server request failed');
      // Match loosely on wording, but only for the thread this request targeted.
      const notLoaded = typeof detail === 'string' &&
        /thread\s+not\s+loaded\b[^0-9a-f-]*["'`]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(detail.trim());
      if (pending.method === 'thread/turns/list' && typeof pending.threadId === 'string' &&
          notLoaded && notLoaded[1].toLowerCase() === pending.threadId.toLowerCase()) {
        error.code = 'CODEX_THREAD_NOT_LOADED';
      }
      pending.reject(error);
    }
  });

  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  async function request(method, params, signal) {
    signal?.throwIfAborted();
    if (closed) throw new Error('Codex reply reader disconnected');
    const id = ++nextId;
    let timer;
    const abort = () => pending?.reject(signal.reason);
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, method, threadId: params?.threadId, resolve, reject };
        timer = setTimeout(() => reject(new Error('Codex reply read timed out')), timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      pending = null;
    }
  }
  return {
    async initialize(signal) {
      await request('initialize', {
        clientInfo: { name: 'wecom-agent-bridge', version: '1.0' },
        capabilities: { experimentalApi: true },
      }, signal);
      send({ method: 'initialized' });
    },
    request,
    close() { lines.close(); child.stdin.end(); child.kill(); },
  };
}

function inspectTurn(turn, wanted, observations) {
  if (turn.itemsView !== 'full' || !Array.isArray(turn.items) || !turn.id) {
    throw new Error('Codex returned incomplete history');
  }
  const users = turn.items.filter(item => item.type === 'userMessage');
  const tokens = new Set();
  for (const user of users) {
    const clientKey = 'client:' + user.clientId;
    if (user.clientId && wanted.has(clientKey)) tokens.add(clientKey);
    if (user.clientId && wanted.has(user.clientId)) tokens.add(user.clientId);
    // Earlier releases embedded the correlation token in the prompt.
    const first = user.content?.[0];
    const token = first?.type === 'text' && typeof first.text === 'string' &&
      (header.exec(first.text) ?? footer.exec(first.text))?.[1];
    if (wanted.has(token)) tokens.add(token);
  }
  if (!tokens.size) return;

  let verdict = {};
  if (turn.status === 'failed' || turn.status === 'interrupted') {
    // A separate app-server may infer "interrupted" for an unfinished desktop turn.
    // The completion timestamp distinguishes a recorded interruption from that inference.
    if (Number.isFinite(turn.completedAt) && turn.error?.codexErrorInfo != null &&
        typeof turn.error.message === 'string' && turn.error.message.trim()) {
      verdict = { reason: 'turn_failed' };
    } else if (turn.status === 'interrupted' && Number.isFinite(turn.completedAt)) {
      verdict = { reason: 'turn_interrupted' };
    }
  } else if (turn.status === 'completed') {
    const finals = turn.items.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer'
      && item.delivery !== 'async');
    if (users.length === 1 && users[0].content.length === 1 && finals.length === 1 &&
        turn.items.indexOf(finals[0]) > turn.items.indexOf(users[0]) &&
        typeof finals[0].text === 'string' && finals[0].text.trim()) {
      verdict = { text: finals[0].text };
    } else {
      verdict = { reason: 'ambiguous_turn' };
    }
  }
  for (const token of tokens) {
    if (!observations.has(token)) observations.set(token, new Map());
    observations.get(token).set(turn.id, verdict);
  }
}

function createReplyReader({ codexPath, threadId, workingDir, execute = spawn, timeoutMs = 30_000 }) {
  return async function readReplies(tokens) {
    const wanted = new Set(tokens);
    const replies = new Map();
    replies.unresolved = new Map();
    replies.started = new Set();
    if (!wanted.size) return replies;
    const reader = openReader(codexPath, workingDir, execute, timeoutMs);
    const observations = new Map();
    try {
      await reader.initialize();
      let cursor;
      const visited = new Set();
      do {
        const page = await reader.request('thread/turns/list', {
          threadId, itemsView: 'full', sortDirection: 'desc', limit: 8, ...(cursor && { cursor }),
        });
        if (!Array.isArray(page?.data)) throw new Error('Invalid Codex reply history page');
        for (const turn of page.data) inspectTurn(turn, wanted, observations);
        cursor = page.nextCursor;
        if (cursor != null && (typeof cursor !== 'string' || !cursor || visited.has(cursor))) {
          throw new Error('Invalid Codex reply history cursor');
        }
        visited.add(cursor);
      } while (cursor);
    } finally {
      reader.close();
    }
    for (const [token, matches] of observations) {
      const results = [...matches.values()];
      if (matches.size === 1) replies.started.add(token);
      if (results.some(result => !result.reason && !result.text)) continue;
      if (results.length > 1) replies.unresolved.set(token, 'ambiguous_turn');
      else if (results[0].reason) replies.unresolved.set(token, results[0].reason);
      else replies.set(token, results[0].text);
    }
    return replies;
  };
}

async function listThreads({ codexPath, workingDir, execute = spawn, timeoutMs = 30_000 }) {
  const reader = openReader(codexPath, workingDir, execute, timeoutMs);
  const threads = new Map();
  const visited = new Set();
  try {
    await reader.initialize();
    let cursor;
    do {
      const page = await reader.request('thread/list', {
        cwd: workingDir, archived: false, sortKey: 'updated_at', sortDirection: 'desc',
        limit: 50, ...(cursor && { cursor }),
      });
      if (!Array.isArray(page?.data)) throw new Error('Invalid Codex thread list');
      for (const { id, name } of page.data) threads.set(id, { id, name });
      cursor = page.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor || visited.has(cursor))) {
        throw new Error('Invalid Codex thread list cursor');
      }
      visited.add(cursor);
    } while (cursor);
    return [...threads.values()];
  } finally {
    reader.close();
  }
}

async function threadSnapshot(reader, threadId, signal) {
  const { thread } = await reader.request('thread/read', { threadId, includeTurns: false }, signal);
  if (thread?.id?.toLowerCase() !== threadId.toLowerCase()) throw new Error('Unexpected Codex thread ID');
  return thread;
}

async function readThread({ codexPath, threadId, execute = spawn, timeoutMs = 30_000 }) {
  const reader = openReader(codexPath, undefined, execute, timeoutMs);
  try {
    await reader.initialize();
    return await threadSnapshot(reader, threadId);
  } finally {
    reader.close();
  }
}

async function readThreadCwd(options) {
  const { cwd } = await readThread(options);
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('Codex did not return an absolute directory');
  return cwd;
}

async function queueMessage({ codexPath, workingDir, threadId, prompt, replyToken, signal,
  execute = spawn, timeoutMs = 30_000, onDetached, onDiagnostic }) {
  let reader, submitting = false;
  const cancelled = () => ({ state: 'uncertain', reason: 'desktop_queue_cancelled' });
  if (signal?.aborted) return cancelled();
  const clientId = replyToken || randomUUID();
  try {
    reader = openReader(codexPath, workingDir, execute, timeoutMs, { prompt, onDiagnostic });
    await reader.initialize(signal);
    // Queue entries inherit the writer's directory. Validate it before submitting.
    const { cwd } = await threadSnapshot(reader, threadId, signal);
    if (signal?.aborted) return cancelled();
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || relative(realpathSync(workingDir), realpathSync(cwd))) {
      return { state: 'rejected', reason: 'desktop_working_dir_mismatch' };
    }
    onDetached?.();
    submitting = true;
    const { queuedSubmission } = await reader.request('thread/queue/add', {
      threadId, clientUserMessageId: clientId, input: [{ type: 'text', text: prompt }],
    });
    if (typeof queuedSubmission?.id !== 'string' || !queuedSubmission.id.trim() || queuedSubmission.clientUserMessageId !== clientId) {
      throw new Error('Unexpected queue receipt');
    }
    return { state: 'accepted', queueId: queuedSubmission.id, replyId: clientId, wakeConfirmed: false };
  } catch {
    if (!submitting) return signal?.aborted ? cancelled() : { state: 'rejected', reason: 'desktop_target_unavailable' };
    // The add may have committed before the connection broke. Never submit again.
    return { state: 'uncertain', reason: 'queue_outcome_unknown' };
  } finally {
    reader?.close();
  }
}

module.exports = { createReplyReader, readThread, readThreadCwd, listThreads, queueMessage };
