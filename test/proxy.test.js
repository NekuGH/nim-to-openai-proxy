// test/proxy.test.js — Runs the real server.js against the mock NIM upstream.
// Run with: npm test

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { startMockNim, answerFor, reasoningFor, NIM_KEY } = require('./mock-nim');

const CLIENT_KEY = 'test-client-key-0123456789abcdef';
const SERVER = path.join(__dirname, '..', 'server.js');

// ─── Helpers ───────────────────────────────────────────────────────────────

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startProxy(nimUrl, extraEnv = {}) {
  const port = await freePort();
  const env = { ...process.env };
  // Talk to the mock directly, never through an outbound HTTP proxy
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    delete env[k];
  }
  for (const k of ['SHOW_REASONING', 'ENABLE_THINKING_MODE', 'SKIP_VALIDATION', 'DISCORD_WEBHOOK_URL',
    'GLM_REASONING_EFFORT', 'DEEPSEEK_REASONING_EFFORT', 'KIMI_REASONING_EFFORT', 'REQUEST_TIMEOUT_MS', 'KEEPALIVE_MS', 'RENDER_GIT_COMMIT',
    'MINIMAX_REASONING_EFFORT', 'MISTRAL_REASONING_EFFORT', 'QWEN_REASONING_EFFORT', 'INKLING_REASONING_EFFORT',
    'SUPER_VL_THINKING_BUDGET', 'DEFAULT_MAX_TOKENS', 'NEMOTRON_THINKING',
    'INSTRUCTIONS_PATH', 'INSTRUCTIONS_POSITION', 'LOREBOOK_PATH', 'LOREBOOK_SCAN_DEPTH', 'LOREBOOK_TOKEN_BUDGET',
    'PATIENT_MS', 'STUCK_MS', 'RETRY_PAUSE_MS', 'RATE_LIMIT_PAUSE_MS']) {
    delete env[k];
  }
  Object.assign(env, {
    PORT: String(port),
    NIM_API_BASE: nimUrl,
    NIM_API_KEY: NIM_KEY,
    CLIENT_AUTH_KEY: CLIENT_KEY,
    // Ignore instructions/lorebooks lying around on this machine
    PROMPT_FILES_DEFAULT_LOCATIONS: 'off'
  }, extraEnv);

  const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });

  const proxy = {
    url: `http://127.0.0.1:${port}`,
    logs: () => logs,
    waitForLog: (text, timeoutMs = 5000) => new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        if (logs.includes(text)) return resolve();
        if (child.exitCode !== null) return reject(new Error(`Proxy exited early:\n${logs}`));
        if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for "${text}" in:\n${logs}`));
        setTimeout(check, 20);
      };
      check();
    }),
    stop: () => new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill();
    })
  };

  await proxy.waitForLog('[PROXY] Hybrid proxy running');
  return proxy;
}

function chat(proxy, body, { auth = CLIENT_KEY, signal, headers: extraHeaders = {} } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (auth) headers.Authorization = `Bearer ${auth}`;
  return fetch(`${proxy.url}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal
  });
}

// Parses an SSE body into its JSON chunks, checking framing as it goes.
// Comment frames (keep-alive pings) are skipped.
function parseSse(text) {
  const frames = text.split('\n\n').filter(f => f.length > 0 && !f.startsWith(':'));
  const chunks = [];
  let doneCount = 0;
  for (const frame of frames) {
    assert.ok(frame.startsWith('data: '), `bad SSE frame: ${JSON.stringify(frame)}`);
    const payload = frame.slice(6);
    if (payload === '[DONE]') {
      doneCount++;
      continue;
    }
    assert.equal(doneCount, 0, 'chunk arrived after [DONE]');
    chunks.push(JSON.parse(payload));
  }
  assert.equal(doneCount, 1, 'stream must end with exactly one [DONE]');
  return chunks;
}

function streamedContent(chunks) {
  return chunks.map(c => c.choices?.[0]?.delta?.content ?? '').join('');
}

// What SHOW_REASONING renders: thinking on one line, then the reply
function shownReasoning(model, effort) {
  return `<thinking>\n${reasoningFor(model, effort).replace(/\n/g, '\\n')}\n</thinking>\n\n${answerFor(model)}`;
}

const MESSAGES = [
  { role: 'system', content: 'You are a narrator.' },
  { role: 'user', content: 'Say hi.' }
];

// ─── Default configuration ─────────────────────────────────────────────────

describe('default config (thinking hidden)', () => {
  let nim;
  let proxy;

  before(async () => {
    nim = await startMockNim();
    proxy = await startProxy(nim.url);
  });

  after(async () => {
    await proxy?.stop();
    await nim?.close();
  });

  const CASES = [
    {
      alias: 'kimi-k3.1-pro',
      nimId: 'moonshotai/kimi-k3.1-pro',
      kwargs: undefined,
      fields: { reasoning_effort: 'high' },
      maxTokens: 8192 + 8192
    },
    {
      alias: 'glm-5.3-flash',
      nimId: 'z-ai/glm-5.3-flash',
      kwargs: { reasoning_effort: 'low', clear_thinking: true },
      maxTokens: 8192 + 4096
    },
    {
      alias: 'nemotron-3.5-super-vl',
      nimId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      // Full thinking by default, with room for it, and NVIDIA's top_p
      kwargs: { enable_thinking: true },
      fields: { top_p: 0.95 },
      maxTokens: 8192 + 32768
    },
    {
      alias: 'minimax-m3.1-flash',
      nimId: 'minimaxai/minimax-m3.1-flash',
      kwargs: { reasoning_effort: 'low' },
      maxTokens: 8192 + 4096
    },
    {
      alias: 'qwen4-35b-a3b',
      nimId: 'qwen/qwen4-35b-a3b',
      kwargs: undefined,
      fields: { reasoning_effort: 'high' },
      maxTokens: 8192 + 8192
    },
    {
      alias: 'inkling-2-small',
      nimId: 'thinkingmachines/inkling-2-small',
      kwargs: undefined,
      fields: { reasoning_effort: 'high' },
      maxTokens: 8192 + 8192
    },
    {
      alias: 'inkling-2-mini',
      nimId: 'thinkingmachines/inkling-2-mini',
      kwargs: undefined,
      fields: { reasoning_effort: 'high' },
      maxTokens: 8192 + 8192
    }
  ];

  it('shows the deployed commit on /health, or "unknown" off Render', async () => {
    const res = await fetch(`${proxy.url}/health`);
    assert.deepEqual(await res.json(), { status: 'ok', commit: 'unknown' });

    const render = await startProxy(nim.url, { RENDER_GIT_COMMIT: 'abcdef0123456789', SKIP_VALIDATION: 'true' });
    try {
      assert.deepEqual(await (await fetch(`${render.url}/health`)).json(), { status: 'ok', commit: 'abcdef0' });
      assert.ok(render.logs().includes('(commit abcdef0)'), render.logs());
    } finally {
      await render.stop();
    }
  });

  it('lists the aliases on /v1/models without auth', async () => {
    const res = await fetch(`${proxy.url}/v1/models`);
    assert.equal(res.status, 200);
    const ids = (await res.json()).data.map(m => m.id);
    for (const { alias } of CASES) assert.ok(ids.includes(alias), `${alias} missing from ${ids}`);
  });

  it('waits up to 480 s on NIM by default', () => {
    assert.ok(proxy.logs().includes('[CONFIG] Upstream timeout: 480s'), proxy.logs());
  });

  it('finds every mapped model in the NIM catalog at startup', async () => {
    await proxy.waitForLog('[VALIDATION] All models valid.');
    for (const { alias, nimId } of CASES) {
      assert.ok(proxy.logs().includes(`✓ ${alias} → ${nimId}`), `no ✓ line for ${alias}`);
    }
  });

  for (const { alias, nimId, kwargs, fields = {}, maxTokens } of CASES) {
    it(`${alias}: non-streaming reply is clean and the upstream request is right`, async () => {
      const res = await chat(proxy, { model: alias, messages: MESSAGES });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.model, alias);
      assert.equal(body.choices[0].message.content, answerFor(nimId));
      assert.equal(body.choices[0].message.role, 'assistant');
      assert.equal(body.choices[0].finish_reason, 'stop');
      assert.equal(body.choices[0].message.reasoning_content, undefined);
      assert.equal(body.choices[0].message.reasoning, undefined);
      assert.deepEqual(body.usage, { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 });

      const sent = nim.lastRequest();
      assert.equal(sent.model, nimId);
      assert.deepEqual(sent.chat_template_kwargs, kwargs);
      assert.equal(sent.reasoning_effort, fields.reasoning_effort, 'top-level reasoning_effort only where the model needs it');
      assert.equal(sent.top_p, fields.top_p, 'top_p only where the proxy sets one');
      assert.equal(sent.max_tokens, maxTokens);
      assert.equal(sent.stream, false);
      assert.equal(sent.temperature, 0.7);
      assert.deepEqual(sent.messages, MESSAGES);
      assert.ok(!('extra_body' in sent), 'extra_body must not be sent');
    });

    it(`${alias}: streaming reply reassembles exactly, with no thinking leaked`, async () => {
      const res = await chat(proxy, { model: alias, messages: MESSAGES, stream: true, temperature: 1 });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /^text\/event-stream/);

      const chunks = parseSse(await res.text());
      assert.equal(streamedContent(chunks), answerFor(nimId));
      for (const c of chunks) {
        const delta = c.choices?.[0]?.delta || {};
        assert.ok(!('reasoning_content' in delta) && !('reasoning' in delta), 'reasoning field leaked');
        assert.equal(c.error, undefined, `stream error chunk: ${JSON.stringify(c)}`);
      }
      assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');

      const sent = nim.lastRequest();
      assert.equal(sent.model, nimId);
      assert.equal(sent.stream, true);
      assert.equal(sent.temperature, 1);
      assert.deepEqual(sent.chat_template_kwargs, kwargs);
    });
  }

  it('adds thinking headroom on top of the client max_tokens, capped at 65536', async () => {
    let res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, max_tokens: 1000 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().max_tokens, 1000 + 4096);

    res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, max_tokens: 100000 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().max_tokens, 65536);

    res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES, max_tokens: 777 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().max_tokens, 777 + 8192);
  });

  it('forwards image content untouched to the multimodal models', async () => {
    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: 'What is in this picture?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
      ]
    }];
    for (const model of ['kimi-k3.1-pro', 'glm-5.3-flash']) {
      const res = await chat(proxy, { model, messages });
      assert.equal(res.status, 200);
      assert.deepEqual(nim.lastRequest().messages, messages);
    }
  });

  it('rejects an unknown alias and names the new ones', async () => {
    const before = nim.requests.length;
    const res = await chat(proxy, { model: 'glm-9000', messages: MESSAGES });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'model_not_found');
    for (const alias of ['kimi-k3.1-pro', 'glm-5.3-flash', 'qwen4-35b-a3b', 'inkling-2-small', 'inkling-2-mini']) {
      assert.ok(body.error.message.includes(alias), `${alias} not listed`);
    }
    for (const retired of ['deepseek', 'mistral']) {
      assert.ok(!body.error.message.includes(retired), `retired ${retired} must not be offered`);
    }
    assert.equal(nim.requests.length, before, 'unknown alias must not reach NIM');
  });

  it('serves the Nemotron models under their own names', async () => {
    for (const [alias, nimId] of [
      ['nemotron-3-ultra', 'nvidia/nemotron-3-ultra-550b-a55b'],
      ['nemotron-3.5-lightning', 'nvidia/nemotron-3.5-lightning-30b-a3b']
    ]) {
      const res = await chat(proxy, { model: alias, messages: MESSAGES });
      assert.equal(res.status, 200);
      assert.equal(nim.lastRequest().model, nimId);
      // Thinking asked for explicitly, with room for it and the family's top_p
      assert.deepEqual(nim.lastRequest().chat_template_kwargs, { enable_thinking: true });
      assert.equal(nim.lastRequest().top_p, 0.95);
      assert.equal(nim.lastRequest().max_tokens, 8192 + 16384);
    }
  });

  it('tells clients using an old name what to switch to, without calling NIM', async () => {
    const before = nim.requests.length;
    for (const [oldName, now] of [['gpt-4', 'nemotron-3-ultra']]) {
      const res = await chat(proxy, { model: oldName, messages: MESSAGES });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error.message, new RegExp(`renamed to "${now.replace('.', '\\.')}"`));
    }
    for (const [oldName, suggestion] of [['deepseek-v4.1-flash', 'glm-5.3-flash'], ['mistral-large-4', 'kimi-k3.1-pro'],
      ['gpt-4o', 'glm-5.3-flash'], ['gpt-4-flash', 'glm-5.3-flash'],
      ['gemini-pro', 'nemotron-3.5-lightning'], ['gpt-3.5o', 'nemotron-3.5-lightning'],
      ['nemotron-3-super', 'nemotron-3-ultra'], ['gpt-3.5-turbo', 'nemotron-3-ultra'],
      ['glm-5.3', 'glm-5.3-flash'], ['glm-5.2', 'glm-5.3-flash']]) {
      const res = await chat(proxy, { model: oldName, messages: MESSAGES });
      assert.equal(res.status, 400);
      const message = (await res.json()).error.message;
      assert.ok(message.includes('NVIDIA retired') && message.includes(`Try "${suggestion}"`), message);
    }
    assert.equal(nim.requests.length, before);
  });

  it('answers a body that is not JSON with a JSON error, not an HTML page', async () => {
    const res = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CLIENT_KEY}` },
      body: '{"model": "glm-5.3", oops'
    });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal((await res.json()).error.message, 'Request body is not valid JSON');
  });

  it('rejects requests without the client key', async () => {
    const before = nim.requests.length;
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES }, { auth: null });
    assert.equal(res.status, 403);
    const wrong = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES }, { auth: 'nope' });
    assert.equal(wrong.status, 403);
    assert.equal(nim.requests.length, before);
  });
});

// ─── Thinking enabled and shown ────────────────────────────────────────────

describe('thinking shown (SHOW_REASONING, custom efforts)', () => {
  let nim;
  let proxy;

  before(async () => {
    nim = await startMockNim();
    proxy = await startProxy(nim.url, {
      SHOW_REASONING: 'true',
      KIMI_REASONING_EFFORT: 'max',
      GLM_REASONING_EFFORT: 'high',
      SKIP_VALIDATION: 'true'
    });
  });

  after(async () => {
    await proxy?.stop();
    await nim?.close();
  });

  it('logs the effective thinking settings', () => {
    assert.ok(proxy.logs().includes('Kimi-K3.1-Pro reasoning effort: max'));
    assert.ok(proxy.logs().includes('GLM-5.3-Flash reasoning effort: high'));
    assert.ok(!proxy.logs().includes('Unused setting'), 'no warning without the old DeepSeek settings');
  });

  it('kimi-k3.1-pro: sends KIMI_REASONING_EFFORT at the top level and shows the thinking', async () => {
    const res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.choices[0].message.content, shownReasoning('moonshotai/kimi-k3.1-pro', 'max'));

    const sent = nim.lastRequest();
    assert.equal(sent.reasoning_effort, 'max');
    assert.equal(sent.chat_template_kwargs, undefined);
    assert.equal(sent.max_tokens, 8192 + 16384);
    assert.ok(!('extra_body' in sent), 'extra_body must not be sent');
  });

  it('kimi-k3.1-pro: streams thinking then reply', async () => {
    const res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES, stream: true });
    assert.equal(res.status, 200);
    const chunks = parseSse(await res.text());
    assert.equal(streamedContent(chunks), shownReasoning('moonshotai/kimi-k3.1-pro', 'max'));
  });

  for (const [alias, nimId] of [['glm-5.3-flash', 'z-ai/glm-5.3-flash']]) {
    it(`${alias}: uses GLM_REASONING_EFFORT and never gets a thinking switch`, async () => {
      const res = await chat(proxy, { model: alias, messages: MESSAGES });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.choices[0].message.content, shownReasoning(nimId, 'high'));

      const sent = nim.lastRequest();
      assert.deepEqual(sent.chat_template_kwargs, { reasoning_effort: 'high', clear_thinking: true });
      assert.equal(sent.max_tokens, 8192 + 8192);
      assert.ok(!('extra_body' in sent), 'extra_body must not be sent');
    });

    it(`${alias}: streams thinking then reply`, async () => {
      const res = await chat(proxy, { model: alias, messages: MESSAGES, stream: true });
      assert.equal(res.status, 200);
      const chunks = parseSse(await res.text());
      assert.equal(streamedContent(chunks), shownReasoning(nimId, 'high'));
    });
  }
});

// ─── Bad effort values ─────────────────────────────────────────────────────

describe('unsupported effort values fall back to safe defaults', () => {
  let nim;
  let proxy;

  before(async () => {
    nim = await startMockNim();
    proxy = await startProxy(nim.url, {
      // Real effort names, but hosted NIM rejects them for these models
      KIMI_REASONING_EFFORT: 'xhigh',
      GLM_REASONING_EFFORT: 'medium',
      SKIP_VALIDATION: 'true'
    });
  });

  after(async () => {
    await proxy?.stop();
    await nim?.close();
  });

  it('kimi-k3.1-pro falls back to high', async () => {
    const res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().reasoning_effort, 'high');
    // Thinking stays hidden without SHOW_REASONING
    assert.equal((await res.json()).choices[0].message.content, answerFor('moonshotai/kimi-k3.1-pro'));
  });

  it('glm-5.3-flash falls back to low', async () => {
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().chat_template_kwargs.reasoning_effort, 'low');
  });
});

// ─── Upstream timeout ──────────────────────────────────────────────────────

// Same rules as the 480 s default, scaled down to 1 s via REQUEST_TIMEOUT_MS
describe('upstream timeout', () => {
  let slowNim;
  let quietNim;
  let slowProxy;
  let quietProxy;

  before(async () => {
    slowNim = await startMockNim({ headerDelayMs: 3000 });
    quietNim = await startMockNim({ midStreamSilenceMs: 3000 });
    // Patient mode off: these check the single-try timeouts
    slowProxy = await startProxy(slowNim.url, { REQUEST_TIMEOUT_MS: '1000', SKIP_VALIDATION: 'true', PATIENT_MS: '0' });
    quietProxy = await startProxy(quietNim.url, { REQUEST_TIMEOUT_MS: '1000', SKIP_VALIDATION: 'true', PATIENT_MS: '0' });
  });

  after(async () => {
    await slowProxy?.stop();
    await quietProxy?.stop();
    await slowNim?.close();
    await quietNim?.close();
  });

  it('logs the configured timeout', () => {
    assert.ok(slowProxy.logs().includes('[CONFIG] Upstream timeout: 1s'), slowProxy.logs());
  });

  for (const stream of [false, true]) {
    it(`gives up when NIM does not start answering in time (${stream ? 'streaming' : 'plain'})`, async () => {
      const requestsBefore = slowNim.requests.length;
      const started = Date.now();
      const res = await chat(slowProxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream });
      const elapsed = Date.now() - started;

      assert.equal(res.status, 504);
      assert.match((await res.json()).error.message, /did not start answering within 1s/);
      assert.ok(elapsed >= 900 && elapsed < 2500, `took ${elapsed} ms`);
      // A slow failure is not retried: one request only
      assert.equal(slowNim.requests.length, requestsBefore + 1);
    });
  }

  it('ends a stream that goes silent mid-reply with an error chunk and [DONE]', async () => {
    const started = Date.now();
    const res = await chat(quietProxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true });
    assert.equal(res.status, 200);
    const chunks = parseSse(await res.text());
    const elapsed = Date.now() - started;

    assert.equal(chunks.at(-1).error?.type, 'stream_error');
    assert.ok(elapsed >= 900 && elapsed < 2500, `took ${elapsed} ms`);
  });

  it('falls back to 480 s when REQUEST_TIMEOUT_MS is not a usable number', async () => {
    // 9999999999 ms overflows Node's timers, which would then fire at once
    for (const bad of ['abc', '0', '-5', '1.5', '9999999999']) {
      const proxy = await startProxy(slowNim.url, { REQUEST_TIMEOUT_MS: bad, SKIP_VALIDATION: 'true' });
      try {
        assert.ok(proxy.logs().includes('[CONFIG] Upstream timeout: 480s'), `${bad}: ${proxy.logs()}`);
        assert.ok(proxy.logs().includes(`Ignoring REQUEST_TIMEOUT_MS=${bad}`), `${bad}: ${proxy.logs()}`);
      } finally {
        await proxy.stop();
      }
    }
  });

  it('keeps the 15 s keep-alive when KEEPALIVE_MS is unusable, and 0 turns it off', async () => {
    for (const [value, expected] of [['5000000000', 'every 15s'], ['soon', 'every 15s'], ['0', 'OFF']]) {
      const proxy = await startProxy(slowNim.url, { KEEPALIVE_MS: value, SKIP_VALIDATION: 'true' });
      try {
        assert.ok(proxy.logs().includes(`[CONFIG] Keep-alive: ${expected}`), `${value}: ${proxy.logs()}`);
      } finally {
        await proxy.stop();
      }
    }
  });
});

// ─── NVIDIA errors and retries ─────────────────────────────────────────────

// NVCF's problem+json shape, as NIM sends for retired models
const GONE = {
  status: 410,
  body: { status: 410, title: 'Gone', detail: "The model 'z-ai/glm-5.3-flash' has reached its end of life on 2026-12-01T09:00:00Z" }
};
// What the client sees for it: NVIDIA's words plus the proxy's explanation
const GONE_MESSAGE = `NVIDIA NIM error 410 (z-ai/glm-5.3-flash): ${GONE.body.detail} — ` +
  'NVIDIA has retired this model for good, so it will not come back. Pick another model in your client.';

describe('NVIDIA errors and retries', () => {
  const started = [];
  after(async () => {
    for (const { proxy, nim } of started) {
      await proxy.stop();
      await nim.close();
    }
  });
  // The quick retries of plain replies; streams get them too with patient mode
  // off (patient streaming has its own suite)
  const setup = async (mockOptions, env = {}) => {
    const nim = await startMockNim(mockOptions);
    const proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true', PATIENT_MS: '0', ...env });
    started.push({ proxy, nim });
    return { proxy, nim };
  };

  for (const stream of [false, true]) {
    it(`passes NVIDIA's own error message through (${stream ? 'streaming' : 'plain'})`, async () => {
      const { proxy, nim } = await setup({ failures: [GONE] });
      const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream });
      assert.equal(res.status, 410);
      const { error } = await res.json();
      assert.equal(error.message, GONE_MESSAGE);
      assert.equal(nim.requests.length, 1, '410 must not be retried');
      assert.ok(proxy.logs().includes(GONE.body.detail), 'NVIDIA message missing from the log');
      // Facts for diagnosing: what NVIDIA sent back, and how big our request was
      assert.match(proxy.logs(), /z-ai\/glm-5\.3-flash failed \(attempt 1\) after [\d.]+s: 410 .*\[content-type=application\/json, (content-length=\d+, )?body=\d+ B, sent=[\d.]+ KB in 2 messages\]/);
      assert.ok(!proxy.logs().includes(NIM_KEY), 'the NVIDIA key must never be logged');
    });
  }

  it('retries a quick empty 404 once, which usually rides out NVIDIA flapping', async () => {
    const { proxy, nim } = await setup({ failures: [{ status: 404, raw: '' }] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true });
    assert.equal(res.status, 200);
    assert.equal(streamedContent(parseSse(await res.text())), answerFor('z-ai/glm-5.3-flash'));
    assert.equal(nim.requests.length, 2);
    assert.match(proxy.logs(), /failed \(attempt 1\) after [\d.]+s: 404 Request failed with status code 404 \[content-type=application\/json, (content-length=0, )?body=0 B,/);
  });

  it('names the model and explains a bare 404 that keeps coming back', async () => {
    const { proxy, nim } = await setup({ failures: [{ status: 404, raw: '' }, { status: 404, raw: '' }] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true });
    assert.equal(res.status, 404);
    const { error } = await res.json();
    assert.match(error.message, /^NVIDIA NIM error 404 \(z-ai\/glm-5\.3-flash\): NVIDIA had nothing to serve this model with right now/);
    assert.ok(!error.message.includes('Request failed with status code'), error.message);
    assert.ok(!error.message.includes('Public API Endpoints'), 'a bare 404 is not an account problem');
    assert.equal(nim.requests.length, 2);
  });

  it("points at account access only when NVIDIA says 'Not found for account'", async () => {
    const ACCOUNT_404 = { status: 404, body: { status: 404, title: 'Not Found', detail: "Function 'f00d': Not found for account 'acc1'" } };
    const { proxy } = await setup({ failures: [ACCOUNT_404, ACCOUNT_404] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(res.status, 404);
    const { error } = await res.json();
    assert.ok(error.message.includes("Not found for account 'acc1'") && error.message.includes('Public API Endpoints'), error.message);
  });

  it("explains NVIDIA's structured 'chat too long' error", async () => {
    const TOO_LONG = {
      status: 400,
      body: { message: 'Invalid request', type: 'Bad Request', code: 400, details: { type: 'context_length', limit: 262144, actual: 262323 } }
    };
    const { proxy, nim } = await setup({ failures: [TOO_LONG] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true });
    assert.equal(res.status, 400);
    const { error } = await res.json();
    assert.equal(error.message,
      'NVIDIA NIM error 400 (z-ai/glm-5.3-flash): Invalid request: the chat plus the reply budget is 262323 tokens, ' +
      'over this model\'s limit of 262144. Lower "Context Size" or "Max new tokens" in your client, or start a new chat');
    assert.equal(nim.requests.length, 1, 'a 400 is not retried');
  });

  it('says a ResourceExhausted 500 means the model is busy, not broken', async () => {
    const BUSY = { status: 500, body: { error: { message: 'ResourceExhausted: Worker local total request limit reached (16/16)' } } };
    const { proxy, nim } = await setup({ failures: [BUSY, BUSY] });
    const res = await chat(proxy, { model: 'nemotron-3-ultra', messages: MESSAGES });
    assert.equal(res.status, 500);
    const { error } = await res.json();
    assert.ok(error.message.includes('ResourceExhausted') && error.message.includes('full right now'), error.message);
    assert.equal(nim.requests.length, 2, 'one quick retry first');
  });

  it('logs an error NVIDIA sends inside a stream that already started', async () => {
    const { proxy } = await setup({ failures: [{ inBand: { message: 'Internal error while making inference request', code: 500 } }] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true });
    assert.equal(res.status, 200);
    const chunks = parseSse(await res.text());
    assert.equal(chunks[0].error.message, 'Internal error while making inference request');
    await proxy.waitForLog('[PROXY] z-ai/glm-5.3-flash stream error: Internal error while making inference request', 2000);
  });

  it("retries a quick 500 once, and explains it if it happens again", async () => {
    const INFERENCE_500 = { status: 500, body: { status: 500, title: 'Internal Server Error', detail: 'Internal error while making inference request' } };
    const once = await setup({ failures: [INFERENCE_500] });
    const ok = await chat(once.proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(ok.status, 200);
    assert.equal(once.nim.requests.length, 2);

    const twice = await setup({ failures: [INFERENCE_500, INFERENCE_500] });
    const bad = await chat(twice.proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(bad.status, 500);
    assert.equal((await bad.json()).error.message,
      "NVIDIA NIM error 500 (z-ai/glm-5.3-flash): Internal error while making inference request — NVIDIA's server failed while writing the reply. This is usually temporary: try again, or pick another model.");
    assert.equal(twice.nim.requests.length, 2);
  });

  it('retries once after a quick 503 and then succeeds', async () => {
    const { proxy, nim } = await setup({ failures: [{ status: 503 }] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).choices[0].message.content, answerFor('z-ai/glm-5.3-flash'));
    assert.equal(nim.requests.length, 2);
  });

  it('gives up after the one retry when NVIDIA keeps failing', async () => {
    const { proxy, nim } = await setup({ failures: [{ status: 502 }, { status: 503 }, { status: 504 }] });
    const res = await chat(proxy, { model: 'nemotron-3-ultra', messages: MESSAGES, stream: true });
    assert.equal(res.status, 503);
    assert.equal(nim.requests.length, 2);
  });

  it('does not retry a 503 that only came after a long wait', async () => {
    // With a 2 s timeout, "quickly" means within 0.5 s; this one takes 0.7 s
    const { proxy, nim } = await setup({ headerDelayMs: 700, failures: [{ status: 503 }] }, { REQUEST_TIMEOUT_MS: '2000' });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(res.status, 503);
    assert.equal(nim.requests.length, 1);
  });

  it('retries a plain reply that was cut off after it started, and reports a second cut-off as 502', async () => {
    const once = await setup({ failures: [{ cutOff: true }] });
    const ok = await chat(once.proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).choices[0].message.content, answerFor('z-ai/glm-5.3-flash'));
    assert.equal(once.nim.requests.length, 2);

    const twice = await setup({ failures: [{ cutOff: true }, { cutOff: true }] });
    const bad = await chat(twice.proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(bad.status, 502);
    assert.match((await bad.json()).error.message, /cut off before it finished/);
    assert.equal(twice.nim.requests.length, 2);
  });

  it('waits and retries the same model on 429, up to two more times', async () => {
    const once = await setup({ failures: [{ status: 429 }] });
    const ok = await chat(once.proxy, { model: 'nemotron-3-ultra', messages: MESSAGES });
    assert.equal(ok.status, 200);
    assert.deepEqual(once.nim.requests.map(r => r.model), ['nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3-ultra-550b-a55b']);

    const always = await setup({ failures: [{ status: 529 }, { status: 529 }, { status: 529 }, { status: 529 }] });
    const bad = await chat(always.proxy, { model: 'nemotron-3-ultra', messages: MESSAGES });
    assert.equal(bad.status, 529);
    assert.equal(always.nim.requests.length, 3);
  });
});

// ─── Patient streaming ─────────────────────────────────────────────────────

describe('patient streaming: keeps asking NVIDIA until a streamed reply completes', () => {
  const started = [];
  after(async () => {
    for (const { proxy, nim } of started) {
      await proxy.stop();
      await nim.close();
    }
  });
  // Same rules as the 1 hour / 10 min defaults, scaled down
  const setup = async (mockOptions, env = {}) => {
    const nim = await startMockNim(mockOptions);
    const proxy = await startProxy(nim.url, {
      SKIP_VALIDATION: 'true', PATIENT_MS: '6000', STUCK_MS: '400', RETRY_PAUSE_MS: '50', RATE_LIMIT_PAUSE_MS: '200', ...env
    });
    started.push({ proxy, nim });
    return { proxy, nim };
  };
  const REPLY = answerFor('z-ai/glm-5.3-flash');
  const ask = (proxy, options) => chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true }, options);
  const errorChunks = chunks => chunks.filter(c => c.error);

  it('logs that it is on by default', async () => {
    const nim = await startMockNim();
    const proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true' });
    started.push({ proxy, nim });
    assert.ok(proxy.logs().includes('[CONFIG] Patient streaming: keeps trying for up to 60 min, resends a try that is silent for 600s'), proxy.logs());
  });

  it('resends tries NVIDIA never answers, and streams the reply from the one it does', async () => {
    const { proxy, nim } = await setup({ failures: [{ hang: true }, { hang: true }] });
    const res = await ask(proxy);
    assert.equal(res.status, 200);
    const chunks = parseSse(await res.text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.deepEqual(errorChunks(chunks), [], 'the failed tries must not show');
    assert.equal(nim.requests.length, 3);
    await waitFor(() => nim.disconnects() >= 2, 'the stuck tries were not cancelled at NVIDIA');
    assert.match(proxy.logs(), /z-ai\/glm-5\.3-flash try 1 nothing for 0\.4s, cancelled after 0\.\d+s — trying again in/);
    assert.match(proxy.logs(), /z-ai\/glm-5\.3-flash try 3: first token after/);
    await proxy.waitForLog('on try 3', 2000);
  });

  it("gives each try its full stuck time, even past the proxy's answer timeout", async () => {
    // NVIDIA starts answering after 0.7 s: later than REQUEST_TIMEOUT_MS, sooner than STUCK_MS
    const { proxy, nim } = await setup({ headerDelayMs: 700 }, { REQUEST_TIMEOUT_MS: '300', STUCK_MS: '1500' });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.equal(nim.requests.length, 1);
  });

  it('resends a try that answered 200 but then stayed silent', async () => {
    const { proxy, nim } = await setup({ failures: [{ hangAfterHeaders: true }] });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.equal(nim.requests.length, 2);
  });

  it('retries a try that died mid-thought, without showing the error', async () => {
    const DIED = { thinkThenError: { message: 'Internal error while making inference request', code: 500 } };
    const { proxy, nim } = await setup({ failures: [DIED, DIED] });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.deepEqual(errorChunks(chunks), []);
    assert.equal(nim.requests.length, 3);
    assert.match(proxy.logs(), /try 1 failed: 500 Internal error while making inference request after/);
  });

  it('keeps waiting while the model thinks, but resends once its thinking stops', async () => {
    const { proxy, nim } = await setup({ failures: [{ thinkThenHang: true }] });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.equal(nim.requests.length, 2);
    assert.match(proxy.logs(), /try 1: first token after/);
  });

  it('never cuts off a model that thinks slowly but steadily', async () => {
    // 8 thoughts 150 ms apart: 1.2 s in all, three times the 0.4 s stuck limit
    const { proxy, nim } = await setup({ failures: [{ slowThink: { chunks: 8, gapMs: 150 } }] });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.equal(nim.requests.length, 1);
  });

  it('retries an error NVIDIA sends inside the stream before the reply started', async () => {
    const { proxy, nim } = await setup({ failures: [{ inBand: { message: 'Internal error while making inference request', code: 500 } }] });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.equal(nim.requests.length, 2);
  });

  it('waits out a 429 for as long as NVIDIA asks', async () => {
    const { proxy, nim } = await setup({ failures: [{ status: 429, headers: { 'Retry-After': '1' } }] });
    const begun = Date.now();
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.ok(Date.now() - begun >= 950, `retried after ${Date.now() - begun} ms, before NVIDIA's Retry-After`);
    assert.equal(nim.requests.length, 2);
    assert.match(proxy.logs(), /try 1 rate-limited \(429\) after [\d.]+s — trying again in 1\.0s/);
  });

  it('pauses longer after each 429 when NVIDIA gives no wait', async () => {
    const { proxy, nim } = await setup({ failures: [{ status: 429 }, { status: 429 }] });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), REPLY);
    assert.equal(nim.requests.length, 3);
    assert.match(proxy.logs(), /try 1 rate-limited \(429\) after [\d.]+s — trying again in 0\.2s/);
    assert.match(proxy.logs(), /try 2 rate-limited \(429\) after [\d.]+s — trying again in 0\.4s/);
  });

  it('fails at once on errors that trying again cannot fix', async () => {
    const TOO_LONG = { status: 400, body: { message: 'Invalid request', details: { type: 'context_length', limit: 262144, actual: 262323 } } };
    for (const failure of [GONE, TOO_LONG]) {
      const { proxy, nim } = await setup({ failures: [failure] });
      const res = await ask(proxy);
      assert.equal(res.status, failure.status);
      const { error } = await res.json();
      assert.match(error.message, new RegExp(`^NVIDIA NIM error ${failure.status} \\(z-ai/glm-5\\.3-flash\\)`));
      assert.equal(nim.requests.length, 1, `${failure.status} must not be retried`);
    }
  });

  it("gives up after PATIENT_MS with a message that says NVIDIA had no slot", async () => {
    const { proxy, nim } = await setup({ failures: Array(20).fill({ hang: true }) }, { PATIENT_MS: '1500', KEEPALIVE_MS: '100' });
    const begun = Date.now();
    const res = await ask(proxy);
    assert.equal(res.status, 200, 'keep-alive already sent the 200');
    const chunks = parseSse(await res.text());
    const elapsed = Date.now() - begun;
    assert.ok(elapsed >= 1000 && elapsed < 3000, `gave up after ${elapsed} ms`);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].error.code, 504);
    assert.match(chunks[0].error.message, /^NVIDIA had no free slot for z-ai\/glm-5\.3-flash: \d tries over 1 min got no reply started/);
    assert.ok(nim.requests.length >= 3, `${nim.requests.length} tries`);
  });

  it('does not retry once reply text has reached the client', async () => {
    const { proxy, nim } = await setup({ failures: [{ textThenError: { message: 'Internal error while making inference request', code: 500 } }] });
    const chunks = parseSse(await (await ask(proxy)).text());
    assert.equal(streamedContent(chunks), 'Partial reply');
    assert.equal(errorChunks(chunks).length, 1);
    assert.equal(errorChunks(chunks)[0].error.message, 'Internal error while making inference request');
    assert.equal(nim.requests.length, 1);
  });

  it('stops trying when the client hangs up', async () => {
    const { proxy, nim } = await setup({ failures: Array(20).fill({ hang: true }) });
    const controller = new AbortController();
    const pending = ask(proxy, { signal: controller.signal });
    setTimeout(() => controller.abort(), 700);
    await assert.rejects(pending.then(r => r.text()));
    await proxy.waitForLog('Client disconnected before NVIDIA answered; request cancelled', 2000);
    const tries = nim.requests.length;
    await new Promise(r => setTimeout(r, 900));
    assert.equal(nim.requests.length, tries, 'kept trying after the client left');
    await waitFor(() => nim.disconnects() === tries, 'a try was left open at NVIDIA');
  });

  it('tells clients that ask for it when it is waiting and when the model has started', async () => {
    const { proxy } = await setup({ failures: [{ hang: true }] });
    const text = await (await ask(proxy, { headers: { 'X-Proxy-Status': '1' } })).text();
    assert.ok(text.startsWith(': proxy-status waiting\n\n'), JSON.stringify(text.slice(0, 60)));
    const started = text.indexOf(': proxy-status started');
    assert.ok(started > 0, 'no "started" status');
    assert.ok(started < text.indexOf('Cze'), 'the status must come before the reply text');
    assert.equal(text.split('proxy-status').length - 1, 2, 'each status is sent once');
    assert.equal(streamedContent(parseSse(text)), REPLY);

    const plain = await (await ask(proxy)).text();
    assert.ok(!plain.includes('proxy-status'), 'other clients get no status lines');
  });

  it('leaves plain (non-streamed) replies to the quick retries', async () => {
    const { proxy, nim } = await setup({ failures: [{ status: 503 }, { status: 503 }] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(res.status, 503);
    assert.equal(nim.requests.length, 2);
  });
});

// ─── Keep-alive and client hang-ups ────────────────────────────────────────

describe('keep-alive and client hang-ups', () => {
  const started = [];
  after(async () => {
    for (const { proxy, nim } of started) {
      await proxy.stop();
      await nim.close();
    }
  });
  const setup = async (mockOptions, env = {}) => {
    const nim = await startMockNim(mockOptions);
    const proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true', KEEPALIVE_MS: '200', ...env });
    started.push({ proxy, nim });
    return { proxy, nim };
  };

  it('pings a streaming client while NVIDIA is still queueing, then streams the reply', async () => {
    const { proxy } = await setup({ headerDelayMs: 1200 });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true });
    assert.equal(res.status, 200);
    const text = await res.text();

    const pings = text.split('\n\n').filter(f => f === ': keep-alive').length;
    assert.ok(pings >= 3, `expected several pings, got ${pings}`);
    assert.ok(text.startsWith(': keep-alive'), 'the first thing sent should be a ping');
    assert.equal(streamedContent(parseSse(text)), answerFor('z-ai/glm-5.3-flash'));
  });

  it('keeps a plain (non-streaming) request alive with newlines that still parse as JSON', async () => {
    const { proxy } = await setup({ headerDelayMs: 1200 });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    const text = await res.text();

    const leading = text.match(/^\n*/)[0].length;
    assert.ok(leading >= 3, `expected several keep-alive newlines, got ${leading}`);
    const body = JSON.parse(text);
    assert.equal(body.choices[0].message.content, answerFor('z-ai/glm-5.3-flash'));
    assert.equal(body.object, 'chat.completion');
  });

  it('answers a quick plain request normally, with no filler', async () => {
    const { proxy } = await setup({});
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    const text = await res.text();
    assert.ok(text.startsWith('{'), JSON.stringify(text.slice(0, 20)));
  });

  it('reports an NVIDIA error in the JSON body once a plain reply has started', async () => {
    const { proxy } = await setup({ headerDelayMs: 700, failures: [GONE] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES });
    assert.equal(res.status, 200, 'the 200 was already sent by keep-alive');
    const body = JSON.parse(await res.text());
    assert.equal(body.error.code, 410);
    assert.equal(body.error.message, GONE_MESSAGE);
    assert.equal(body.choices, undefined);
  });

  it('reports an NVIDIA error inside the stream once pings have started', async () => {
    const { proxy } = await setup({ headerDelayMs: 700, failures: [GONE] });
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true });
    assert.equal(res.status, 200);
    const chunks = parseSse(await res.text());
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].error.code, 410);
    assert.equal(chunks[0].error.message, GONE_MESSAGE);
  });

  it('cancels the NVIDIA request when the client hangs up while waiting', async () => {
    const { proxy, nim } = await setup({ headerDelayMs: 3000 });
    const controller = new AbortController();
    const pending = chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 400);
    await assert.rejects(pending.then(r => r.text()));

    await proxy.waitForLog('Client disconnected before NVIDIA answered; request cancelled', 2000);
    await waitFor(() => nim.disconnects() === 1, 'NVIDIA connection was not closed');
  });

  it('stops reading from NVIDIA when the client hangs up mid-reply', async () => {
    const { proxy, nim } = await setup({ midStreamSilenceMs: 3000 });
    const controller = new AbortController();
    const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, stream: true }, { signal: controller.signal });
    assert.equal(res.status, 200);
    controller.abort();

    await proxy.waitForLog('Client disconnected before the reply finished', 2000);
    await waitFor(() => nim.disconnects() === 1, 'NVIDIA connection was not closed');
    await new Promise(r => setTimeout(r, 100));
    // A hang-up is the client's doing; it must not read as an NVIDIA failure
    assert.ok(!proxy.logs().includes('[STREAM] Upstream error'), proxy.logs());
    assert.equal(proxy.logs().split('Client disconnected before the reply finished').length - 1, 1, proxy.logs());
  });
});

// ─── Odd replies ───────────────────────────────────────────────────────────

describe('a reply that mentions [DONE]', () => {
  let nim;
  let proxy;
  const answer = 'The sign on the door said [DONE] in red paint, and the story went on.';

  before(async () => {
    // One chunk, so a single line carries the whole word
    nim = await startMockNim({ answer, chunkSize: 1000 });
    proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true' });
  });
  after(async () => {
    await proxy?.stop();
    await nim?.close();
  });

  it('streams the whole reply instead of stopping at the word', async () => {
    const res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES, stream: true });
    assert.equal(streamedContent(parseSse(await res.text())), answer);
  });
});

// ─── Instructions and lorebooks ────────────────────────────────────────────

describe('instructions and lorebook files', () => {
  let nim;
  let proxy;
  let dir;

  const LOREBOOK = {
    name: 'Vel Arun',
    entries: [
      { name: 'Harbor', keys: ['harbor'], content: 'LORE: the harbor freezes never.', insertion_order: 10 },
      { name: 'Bells', keys: ['bells'], content: 'LORE: the bells ring underwater.', insertion_order: 20 },
      { name: 'Magic', keys: [], constant: true, content: 'LORE: magic is rare.', insertion_order: 5, position: 'before_char' }
    ]
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-prompts-'));
    fs.writeFileSync(path.join(dir, 'instructions.md'), 'Stay in character. Never speak for the user.\n');
    fs.writeFileSync(path.join(dir, 'lorebook.json'), JSON.stringify(LOREBOOK));
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
    nim = await startMockNim();
    proxy = await startProxy(nim.url, {
      SKIP_VALIDATION: 'true',
      INSTRUCTIONS_PATH: path.join(dir, 'instructions.md'),
      LOREBOOK_PATH: dir
    });
  });
  after(async () => {
    await proxy?.stop();
    await nim?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('logs what it loaded and skips a broken file without crashing', () => {
    const logs = proxy.logs();
    assert.ok(logs.includes('[PROMPTS] Instructions: 44 chars'), logs);
    assert.ok(logs.includes('[LORE] Loaded "Vel Arun" (3 entries)'), logs);
    assert.match(logs, /\[LORE\] Skipped .*broken\.json/);
  });

  it('adds matching lore to the system prompt and the instructions at the end', async () => {
    const res = await chat(proxy, {
      model: 'glm-5.3-flash',
      messages: [
        { role: 'system', content: 'You are Mira.' },
        { role: 'user', content: 'We walk down to the Harbor.' }
      ]
    });
    assert.equal(res.status, 200);

    const sent = nim.lastRequest().messages;
    assert.equal(sent.length, 3);
    assert.equal(sent[0].content, 'LORE: magic is rare.\n\nYou are Mira.\n\nLORE: the harbor freezes never.');
    assert.deepEqual(sent[1], { role: 'user', content: 'We walk down to the Harbor.' });
    assert.deepEqual(sent[2], { role: 'system', content: 'Stay in character. Never speak for the user.' });
    assert.ok(proxy.logs().includes('[LORE] Added 2: Magic, Harbor'), proxy.logs());
  });

  it('leaves out entries whose keywords are not in the recent messages', async () => {
    await chat(proxy, { model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'Hello there.' }] });
    const sent = nim.lastRequest().messages;
    assert.equal(sent[0].role, 'system');
    assert.equal(sent[0].content, 'LORE: magic is rare.');
    assert.ok(!JSON.stringify(sent).includes('harbor freezes'));
  });
});

// ─── Small helpers for the tests above ─────────────────────────────────────

async function waitFor(check, message, timeoutMs = 2000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) assert.fail(message);
    await new Promise(r => setTimeout(r, 20));
  }
}

// ─── Messages pass through ─────────────────────────────────────────────────

describe('messages reach NVIDIA exactly as the client sent them', () => {
  let nim;
  let proxy;

  before(async () => {
    nim = await startMockNim();
    proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true' });
  });
  after(async () => {
    await proxy?.stop();
    await nim?.close();
  });

  // Several system messages, an empty bot message and a chat that ends with a
  // bot message: all accepted by the current models, so nothing is rewritten
  const messages = [
    { role: 'system', content: 'You are Mira.' },
    { role: 'assistant', content: '' },
    { role: 'system', content: 'Memory: the bells rang last night.' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Mira opened the door and' }
  ];

  for (const model of ['glm-5.3-flash', 'qwen4-35b-a3b', 'inkling-2-small']) {
    it(model, async () => {
      const res = await chat(proxy, { model, messages, stream: true });
      assert.equal(res.status, 200);
      await res.text();
      assert.deepEqual(nim.lastRequest().messages, messages);
      assert.equal(nim.lastRequest().continue_final_message, undefined);
    });
  }
});

// ─── Settings for the new models ───────────────────────────────────────────

describe('settings for Super VL, Kimi, MiniMax, Qwen and Inkling', () => {
  const started = [];
  after(async () => {
    for (const { proxy, nim } of started) {
      await proxy.stop();
      await nim.close();
    }
  });
  const setup = async env => {
    const nim = await startMockNim();
    const proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true', ...env });
    started.push({ proxy, nim });
    return { proxy, nim };
  };

  it('honours MINIMAX_, QWEN_ and INKLING_REASONING_EFFORT and SUPER_VL_THINKING_BUDGET=0', async () => {
    const { proxy, nim } = await setup({
      MINIMAX_REASONING_EFFORT: 'max', QWEN_REASONING_EFFORT: 'xhigh', INKLING_REASONING_EFFORT: 'low', SUPER_VL_THINKING_BUDGET: '0'
    });
    assert.ok(proxy.logs().includes('Nemotron-3.5-Super-VL thinking: OFF'), proxy.logs());
    assert.ok(proxy.logs().includes('Qwen-4-35B-A3B reasoning effort: xhigh'), proxy.logs());
    assert.ok(proxy.logs().includes('Inkling-2-Small / 2-Mini reasoning effort: low'), proxy.logs());

    await chat(proxy, { model: 'minimax-m3.1-flash', messages: MESSAGES, max_tokens: 500 });
    assert.deepEqual(nim.lastRequest().chat_template_kwargs, { reasoning_effort: 'max' });
    assert.equal(nim.lastRequest().max_tokens, 500 + 16384);

    let res = await chat(proxy, { model: 'qwen4-35b-a3b', messages: MESSAGES, max_tokens: 500 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().reasoning_effort, 'xhigh');
    assert.equal(nim.lastRequest().max_tokens, 500 + 16384);

    for (const model of ['inkling-2-small', 'inkling-2-mini']) {
      res = await chat(proxy, { model, messages: MESSAGES, max_tokens: 500 });
      assert.equal(res.status, 200);
      assert.equal(nim.lastRequest().reasoning_effort, 'low', model);
      assert.equal(nim.lastRequest().max_tokens, 500 + 4096, model);
    }

    res = await chat(proxy, { model: 'nemotron-3.5-super-vl', messages: MESSAGES, max_tokens: 500 });
    assert.equal(res.status, 200);
    assert.deepEqual(nim.lastRequest().chat_template_kwargs, { enable_thinking: false });
    assert.equal(nim.lastRequest().max_tokens, 500);
    assert.equal(nim.lastRequest().top_p, 0.95);
  });

  it('QWEN_REASONING_EFFORT=none turns Qwen thinking off, with no extra room', async () => {
    const { proxy, nim } = await setup({ QWEN_REASONING_EFFORT: 'none', SHOW_REASONING: 'true' });
    const res = await chat(proxy, { model: 'qwen4-35b-a3b', messages: MESSAGES, max_tokens: 900 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().reasoning_effort, 'none');
    assert.equal(nim.lastRequest().max_tokens, 900);
    assert.equal((await res.json()).choices[0].message.content, answerFor('qwen/qwen4-35b-a3b'), 'no thinking to show');
  });

  it('KIMI_REASONING_EFFORT=none turns Kimi thinking off, with no extra room', async () => {
    const { proxy, nim } = await setup({ KIMI_REASONING_EFFORT: 'none' });
    assert.ok(proxy.logs().includes('Kimi-K3.1-Pro reasoning effort: none'), proxy.logs());
    const res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES, max_tokens: 900 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().reasoning_effort, 'none');
    assert.equal(nim.lastRequest().max_tokens, 900);
  });

  it("lowers a temperature over 1 to Kimi's maximum of 1, and only for Kimi", async () => {
    const { proxy, nim } = await setup({});
    let res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES, temperature: 1.5, stream: true });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(nim.lastRequest().temperature, 1);

    res = await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES, temperature: 0.85 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().temperature, 0.85);
    assert.equal(nim.lastRequest().top_p, undefined, 'NIM fixes top_p for Kimi');

    res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, temperature: 1.5 });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().temperature, 1.5);
  });

  it('lowers Qwen to 1 and Inkling to 2, keeping lower temperatures as they are', async () => {
    const { proxy, nim } = await setup({});
    for (const [model, asked, sent] of [
      ['qwen4-35b-a3b', 1.5, 1], ['qwen4-35b-a3b', 0.6, 0.6],
      ['inkling-2-small', 1.5, 1.5], ['inkling-2-small', 2.5, 2], ['inkling-2-mini', 3, 2]
    ]) {
      const res = await chat(proxy, { model, messages: MESSAGES, temperature: asked });
      assert.equal(res.status, 200, `${model} at ${asked}`);
      assert.equal(nim.lastRequest().temperature, sent, `${model} at ${asked}`);
    }
  });

  it('says settings for retired models can be deleted', async () => {
    const { proxy } = await setup({ ENABLE_THINKING_MODE: 'true', DEEPSEEK_REASONING_EFFORT: 'max', MISTRAL_REASONING_EFFORT: 'low' });
    for (const line of [
      'Unused setting: ENABLE_THINKING_MODE — it was for DeepSeek V4.1 Flash, which NVIDIA retired',
      'Unused setting: DEEPSEEK_REASONING_EFFORT — it was for DeepSeek V4.1 Flash, which NVIDIA retired',
      'Unused setting: MISTRAL_REASONING_EFFORT — it was for Mistral Large 4, which NVIDIA retired'
    ]) {
      assert.ok(proxy.logs().includes(line), `${line}\n${proxy.logs()}`);
    }
  });

  it('caps Super VL thinking when SUPER_VL_THINKING_BUDGET is a number', async () => {
    const { proxy, nim } = await setup({ SUPER_VL_THINKING_BUDGET: '8192' });
    assert.ok(proxy.logs().includes('Nemotron-3.5-Super-VL thinking: up to 8192 tokens'), proxy.logs());
    await chat(proxy, { model: 'nemotron-3.5-super-vl', messages: MESSAGES, max_tokens: 700 });
    assert.deepEqual(nim.lastRequest().chat_template_kwargs, { enable_thinking: true, reasoning_budget: 8192 });
    assert.equal(nim.lastRequest().max_tokens, 700 + 8192);
  });

  it('falls back to safe defaults for values the models would reject', async () => {
    // "medium" is a 400 on hosted Qwen 4, Inkling still thinks on "none", and a
    // budget must be a whole token count
    const { proxy, nim } = await setup({
      QWEN_REASONING_EFFORT: 'medium', INKLING_REASONING_EFFORT: 'none', MINIMAX_REASONING_EFFORT: 'ultra', SUPER_VL_THINKING_BUDGET: 'lots'
    });
    assert.ok(proxy.logs().includes('Ignoring SUPER_VL_THINKING_BUDGET=lots'), proxy.logs());
    assert.ok(proxy.logs().includes('Nemotron-3.5-Super-VL thinking: full (no cap)'), proxy.logs());

    let res = await chat(proxy, { model: 'qwen4-35b-a3b', messages: MESSAGES });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().reasoning_effort, 'high');

    res = await chat(proxy, { model: 'inkling-2-mini', messages: MESSAGES });
    assert.equal(res.status, 200);
    assert.equal(nim.lastRequest().reasoning_effort, 'high');

    await chat(proxy, { model: 'minimax-m3.1-flash', messages: MESSAGES });
    assert.deepEqual(nim.lastRequest().chat_template_kwargs, { reasoning_effort: 'low' });
  });
});

// ─── "Max new tokens: 0" ───────────────────────────────────────────────────

describe('a client that sets no max tokens', () => {
  const started = [];
  after(async () => {
    for (const { proxy, nim } of started) {
      await proxy.stop();
      await nim.close();
    }
  });
  const setup = async env => {
    const nim = await startMockNim();
    const proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true', ...env });
    started.push({ proxy, nim });
    return { proxy, nim };
  };

  it('treats 0, null, nothing or junk as "no limit": an 8192-token reply ceiling plus thinking room', async () => {
    const { proxy, nim } = await setup({});
    assert.ok(proxy.logs().includes('Reply ceiling when the client sets no max tokens: 8192'), proxy.logs());
    for (const max_tokens of [0, null, undefined, -5, 'lots']) {
      const res = await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, max_tokens });
      assert.equal(res.status, 200);
      assert.equal(nim.lastRequest().max_tokens, 8192 + 4096, `max_tokens=${max_tokens}`);
    }
    await chat(proxy, { model: 'nemotron-3-ultra', messages: MESSAGES, max_tokens: 0 });
    assert.equal(nim.lastRequest().max_tokens, 8192 + 16384, 'never a literal 0 to NVIDIA');
  });

  it('reads a number sent as text', async () => {
    const { proxy, nim } = await setup({});
    await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, max_tokens: '600' });
    assert.equal(nim.lastRequest().max_tokens, 600 + 4096);
  });

  it('uses DEFAULT_MAX_TOKENS when set, and ignores a 0 there', async () => {
    const custom = await setup({ DEFAULT_MAX_TOKENS: '3000' });
    await chat(custom.proxy, { model: 'nemotron-3-ultra', messages: MESSAGES, max_tokens: 0 });
    assert.equal(custom.nim.lastRequest().max_tokens, 3000 + 16384);

    const zero = await setup({ DEFAULT_MAX_TOKENS: '0' });
    assert.ok(zero.proxy.logs().includes('Ignoring DEFAULT_MAX_TOKENS=0'), zero.proxy.logs());
    await chat(zero.proxy, { model: 'nemotron-3-ultra', messages: MESSAGES });
    assert.equal(zero.nim.lastRequest().max_tokens, 8192 + 16384);
  });
});

// ─── Nemotron thinking ─────────────────────────────────────────────────────

describe('Nemotron 3 Ultra and 3.5 Lightning thinking', () => {
  const started = [];
  after(async () => {
    for (const { proxy, nim } of started) {
      await proxy.stop();
      await nim.close();
    }
  });
  const setup = async env => {
    const nim = await startMockNim();
    const proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true', ...env });
    started.push({ proxy, nim });
    return { proxy, nim };
  };

  it("keeps requests under the models' 32768-token output limit", async () => {
    const { proxy, nim } = await setup({});
    assert.ok(proxy.logs().includes('Nemotron-3-Ultra / 3.5-Lightning thinking: full'), proxy.logs());
    for (const model of ['nemotron-3-ultra', 'nemotron-3.5-lightning']) {
      await chat(proxy, { model, messages: MESSAGES, max_tokens: 30000 });
      assert.equal(nim.lastRequest().max_tokens, 32768, model);
    }
    // Other models keep their bigger limit
    await chat(proxy, { model: 'glm-5.3-flash', messages: MESSAGES, max_tokens: 30000 });
    assert.equal(nim.lastRequest().max_tokens, 30000 + 4096);
  });

  it('NEMOTRON_THINKING=off turns it off, with no extra room', async () => {
    const { proxy, nim } = await setup({ NEMOTRON_THINKING: 'off' });
    assert.ok(proxy.logs().includes('Nemotron-3-Ultra / 3.5-Lightning thinking: OFF'), proxy.logs());
    const res = await chat(proxy, { model: 'nemotron-3-ultra', messages: MESSAGES, max_tokens: 700 });
    assert.equal(res.status, 200);
    assert.deepEqual(nim.lastRequest().chat_template_kwargs, { enable_thinking: false });
    assert.equal(nim.lastRequest().max_tokens, 700);
    assert.equal(nim.lastRequest().top_p, 0.95);
  });
});

// ─── How much each reply thought ───────────────────────────────────────────

describe('thinking report in the log', () => {
  let nim;
  let proxy;
  before(async () => {
    nim = await startMockNim();
    proxy = await startProxy(nim.url, { SKIP_VALIDATION: 'true', KIMI_REASONING_EFFORT: 'none' });
  });
  after(async () => {
    await proxy?.stop();
    await nim?.close();
  });

  it('logs how long a streamed reply thought before writing', async () => {
    const res = await chat(proxy, { model: 'nemotron-3-ultra', messages: MESSAGES, stream: true });
    await res.text();
    const thought = Math.round(reasoningFor('nvidia/nemotron-3-ultra-550b-a55b', 'on').length / 4);
    const reply = Math.round(answerFor('nvidia/nemotron-3-ultra-550b-a55b').length / 4);
    await proxy.waitForLog(`[PROXY] nvidia/nemotron-3-ultra-550b-a55b done in`, 2000);
    assert.match(proxy.logs(), new RegExp(`nemotron-3-ultra-550b-a55b done in [\\d.]+s: thought ~${thought} tokens, reply ~${reply} tokens, reply text began after [\\d.]+s`));
  });

  it('logs a plain reply with NVIDIA\'s token count, and says when there was no thinking', async () => {
    await chat(proxy, { model: 'kimi-k3.1-pro', messages: MESSAGES });
    await proxy.waitForLog('[PROXY] moonshotai/kimi-k3.1-pro done in', 2000);
    assert.match(proxy.logs(), /kimi-k3\.1-pro done in [\d.]+s: no thinking, reply ~\d+ tokens, NVIDIA counted 22 output tokens/);
  });
});
