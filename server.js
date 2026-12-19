// server.js — Robust Hybrid OpenAI ↔ NIM Proxy
// Express 5 Compatible
// Fixes: auth bypass, startup DDoS, silent stream failures, memory leaks, Express 5 deprecations

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { StringDecoder } = require('string_decoder');
const { timingSafeEqual } = require('crypto');
const { loadPromptAdditions, applyPromptAdditions } = require('./prompts');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Configuration ───────────────────────────────────────────────────────────

const NIM_API_BASE = process.env.NIM_API_BASE || 'https://integrate.api.nvidia.com/v1';
const NIM_API_KEY = process.env.NIM_API_KEY;
const CLIENT_AUTH_KEY = process.env.CLIENT_AUTH_KEY;

const SHOW_REASONING = process.env.SHOW_REASONING === 'true';
const SKIP_VALIDATION = process.env.SKIP_VALIDATION === 'true';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const GLM_REASONING_EFFORT = ['low', 'high', 'max'].includes(process.env.GLM_REASONING_EFFORT)
  ? process.env.GLM_REASONING_EFFORT
  : 'low';
// Kimi K3.1 Pro on hosted NIM: none (no thinking) up to max; xhigh is a 400
const KIMI_REASONING_EFFORT = ['none', 'low', 'medium', 'high', 'max'].includes(process.env.KIMI_REASONING_EFFORT)
  ? process.env.KIMI_REASONING_EFFORT
  : 'high';
// Nemotron 3 Ultra and 3.5 Lightning: thinking fully on (default) or off
const NEMOTRON_THINKING = process.env.NEMOTRON_THINKING !== 'off';
const MINIMAX_REASONING_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'].includes(process.env.MINIMAX_REASONING_EFFORT)
  ? process.env.MINIMAX_REASONING_EFFORT
  : 'low';
// Qwen 4 35B A3B on hosted NIM: none (no thinking), low, high or xhigh;
// medium and max are 400s
const QWEN_REASONING_EFFORT = ['none', 'low', 'high', 'xhigh'].includes(process.env.QWEN_REASONING_EFFORT)
  ? process.env.QWEN_REASONING_EFFORT
  : 'high';
// Inkling 2 Small and Mini always think; low up to max sets how long
const INKLING_REASONING_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'].includes(process.env.INKLING_REASONING_EFFORT)
  ? process.env.INKLING_REASONING_EFFORT
  : 'high';

const MAX_TOKENS_LIMIT = 65536;
// Render sets RENDER_GIT_COMMIT on every deploy, so the log and /health show
// which version is running
const DEPLOYED_COMMIT = (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'unknown';

// Milliseconds from an env var, or the fallback when it isn't a whole number in
// range. Node timers can't hold more than 2^31-1 ms; beyond that they fire at once.
const MAX_TIMER_MS = 2147483647;
function envMs(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n <= MAX_TIMER_MS && (n > 0 || (allowZero && n === 0))) return n;
  console.warn(`[CONFIG] Ignoring ${name}=${raw}: expected whole milliseconds${allowZero ? ' (0 to turn off)' : ''} up to ${MAX_TIMER_MS}`);
  return fallback;
}

// A token count from an env var: a whole number from `min` up to the
// max_tokens cap, or the fallback (with a warning) when it isn't one
function envTokens(name, fallback, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= min && n <= MAX_TOKENS_LIMIT) return n;
  console.warn(`[CONFIG] Ignoring ${name}=${raw}: expected a whole number of tokens from ${min} to ${MAX_TOKENS_LIMIT}`);
  return fallback;
}

// How long to wait on NIM, for every model: both for it to start answering and
// for the longest silence mid-stream (a stream that keeps sending has no cap).
// NVIDIA's free tier is often overloaded and can queue a request for minutes.
const REQUEST_TIMEOUT_MS = envMs('REQUEST_TIMEOUT_MS', 480000);
// How long Nemotron 3.5 Super VL may think: unset (or "unlimited") lets it
// think fully, a number of tokens caps it, 0 turns thinking off
const SUPER_VL_THINKING_BUDGET = ['', undefined, 'unlimited'].includes(process.env.SUPER_VL_THINKING_BUDGET)
  ? null
  : envTokens('SUPER_VL_THINKING_BUDGET', null);
// The reply's own token ceiling when the client sets none (or 0, which
// JanitorAI uses for "no limit"). The model still stops when it's done; this
// only stops a runaway reply.
const DEFAULT_MAX_TOKENS = envTokens('DEFAULT_MAX_TOKENS', 8192, { min: 1 });
const VALIDATION_TIMEOUT_MS = 15000;
const MAX_BUFFER_SIZE = 1024 * 1024; // 1MB
// While NVIDIA queues a request the client hears nothing, and whatever sits in
// between gives up: Render's Cloudflare edge drops a request that hasn't
// started answering within ~100 s, and the browser then only reports a vague
// "NetworkError". So after this much silence the reply is started early and
// kept alive with filler clients ignore: an SSE comment line when streaming
// (OpenRouter does the same), a newline before the JSON otherwise (JSON
// allows leading whitespace). 0 turns it off.
const KEEPALIVE_MS = envMs('KEEPALIVE_MS', 15000, { allowZero: true });
// Patient mode for streamed replies (see "Patient streaming" below): how long
// to keep trying in total (0 turns it off), and how long a try may produce no
// token at all before it counts as stuck and is sent again
const PATIENT_MS = envMs('PATIENT_MS', 3600000, { allowZero: true });
const STUCK_MS = envMs('STUCK_MS', 600000);
// Pauses between tries: the base pause after NVIDIA fails (it grows with each
// failure in a row), and the first pause after a 429 (it doubles, up to 4x)
const RETRY_PAUSE_MS = envMs('RETRY_PAUSE_MS', 5000);
const RATE_LIMIT_PAUSE_MS = envMs('RATE_LIMIT_PAUSE_MS', 60000);

console.log(`[CONFIG] Upstream timeout: ${REQUEST_TIMEOUT_MS / 1000}s`);
console.log(KEEPALIVE_MS > 0
  ? `[CONFIG] Keep-alive: every ${KEEPALIVE_MS / 1000}s of silence`
  : '[CONFIG] Keep-alive: OFF');
console.log(PATIENT_MS > 0
  ? `[CONFIG] Patient streaming: keeps trying for up to ${PATIENT_MS / 60000} min, resends a try that is silent for ${STUCK_MS / 1000}s`
  : '[CONFIG] Patient streaming: OFF');
if (SHOW_REASONING) console.log('[CONFIG] Reasoning display: ENABLED');
// Settings for models NVIDIA has retired: they do nothing any more
const RETIRED_SETTINGS = {
  ENABLE_THINKING_MODE: 'DeepSeek V4.1 Flash',
  DEEPSEEK_REASONING_EFFORT: 'DeepSeek V4.1 Flash',
  MISTRAL_REASONING_EFFORT: 'Mistral Large 4'
};
for (const [name, model] of Object.entries(RETIRED_SETTINGS)) {
  if (process.env[name]) {
    console.warn(`[CONFIG] Unused setting: ${name} — it was for ${model}, which NVIDIA retired, and can be deleted`);
  }
}
console.log(`[CONFIG] GLM-5.3-Flash reasoning effort: ${GLM_REASONING_EFFORT}`);
console.log(`[CONFIG] Kimi-K3.1-Pro reasoning effort: ${KIMI_REASONING_EFFORT}`);
console.log(`[CONFIG] Nemotron-3-Ultra / 3.5-Lightning thinking: ${NEMOTRON_THINKING ? 'full' : 'OFF'}`);
console.log(`[CONFIG] MiniMax-M3.1-Flash reasoning effort: ${MINIMAX_REASONING_EFFORT}`);
console.log(`[CONFIG] Qwen-4-35B-A3B reasoning effort: ${QWEN_REASONING_EFFORT}`);
console.log(`[CONFIG] Inkling-2-Small / 2-Mini reasoning effort: ${INKLING_REASONING_EFFORT}`);
console.log(SUPER_VL_THINKING_BUDGET === null
  ? '[CONFIG] Nemotron-3.5-Super-VL thinking: full (no cap)'
  : SUPER_VL_THINKING_BUDGET > 0
    ? `[CONFIG] Nemotron-3.5-Super-VL thinking: up to ${SUPER_VL_THINKING_BUDGET} tokens`
    : '[CONFIG] Nemotron-3.5-Super-VL thinking: OFF');
console.log(`[CONFIG] Reply ceiling when the client sets no max tokens: ${DEFAULT_MAX_TOKENS}`);

// ─── Config validation ──────────────────────────────────────────────────────

function validateConfig() {
  const fatal = (msg) => { console.error(`[FATAL] ${msg}`); process.exit(1); };
  
  if (!NIM_API_KEY) fatal('NIM_API_KEY is required. Get one at https://build.nvidia.com/');
  
  if (!CLIENT_AUTH_KEY) {
    console.warn('[WARN] CLIENT_AUTH_KEY not set. All requests will be rejected with 403.');
  }
}

validateConfig();

// Fixed instructions and lorebooks, read once from files (see prompts.js)
const PROMPT_ADDITIONS = loadPromptAdditions();

// ─── Model Mapping ─────────────────────────────────────────────────────────

const MODEL_MAPPING = {
  'nemotron-3-ultra': 'nvidia/nemotron-3-ultra-550b-a55b',
  'nemotron-3.5-lightning': 'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nemotron-3.5-super-vl': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'glm-5.3-flash': 'z-ai/glm-5.3-flash',
  'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro',
  'minimax-m3.1-flash': 'minimaxai/minimax-m3.1-flash',
  'qwen4-35b-a3b': 'qwen/qwen4-35b-a3b',
  'inkling-2-small': 'thinkingmachines/inkling-2-small',
  'inkling-2-mini': 'thinkingmachines/inkling-2-mini'
};

// Names this proxy used to accept. A client still sending one is told what to
// switch to instead of getting a bare "Unknown model".
const OLD_MODEL_NAMES = {
  'gpt-4': { now: 'nemotron-3-ultra' },
  // NVIDIA retired Nemotron 3 Super on 2026-10-19, GLM-5.3 on 2026-10-27,
  // DeepSeek V4.1 Flash on 2026-11-16 and Mistral Large 4 on 2026-12-15
  'nemotron-3-super': { retired: 'nvidia/nemotron-3-super-120b-a12b', try: 'nemotron-3-ultra' },
  'gpt-3.5-turbo': { retired: 'nvidia/nemotron-3-super-120b-a12b', try: 'nemotron-3-ultra' },
  'glm-5.3': { retired: 'z-ai/glm-5.3', try: 'glm-5.3-flash' },
  'glm-5.2': { retired: 'z-ai/glm-5.3', try: 'glm-5.3-flash' },
  'deepseek-v4.1-flash': { retired: 'deepseek-ai/deepseek-v4.1-flash', try: 'glm-5.3-flash' },
  'mistral-large-4': { retired: 'mistralai/mistral-large-4-1t-a52b', try: 'kimi-k3.1-pro' },
  'gpt-4o': { retired: 'deepseek-ai/deepseek-v4-pro-0813', try: 'glm-5.3-flash' },
  'gpt-4-flash': { retired: 'deepseek-ai/deepseek-v4-flash', try: 'glm-5.3-flash' },
  'gemini-pro': { retired: 'nvidia/llama-3.3-nemotron-super-49b-v1.5', try: 'nemotron-3.5-lightning' },
  'gpt-3.5o': { retired: 'nvidia/nemotron-mini-4b-instruct', try: 'nemotron-3.5-lightning' }
};

// ─── Per-model request options ─────────────────────────────────────────────

// Thinking counts against max_tokens, so extra room is added for it.
const REASONING_TOKENS = { low: 4096, medium: 8192, high: 8192, xhigh: 16384, max: 16384 };

// GLM-5.3 and GLM-5.3-Flash share a chat template that always thinks before
// answering; it has no off switch. Never send enable_thinking: false to them —
// the template ignores it and the reasoning then leaks into the reply.
// reasoning_effort (low/high/max, default max) controls how long they think;
// clear_thinking is Z.ai's advice for chat.
const GLM_OPTIONS = {
  chat_template_kwargs: {
    reasoning_effort: GLM_REASONING_EFFORT,
    clear_thinking: true
  },
  reasoningTokens: REASONING_TOKENS[GLM_REASONING_EFFORT]
};

// Kimi K3.1 Pro (NVIDIA added it on 2026-11-18). On hosted NIM a top-level
// reasoning_effort sets how long it thinks: none turns thinking off, then
// low/medium/high/max (xhigh is a 400); high is Moonshot's default. NIM fixes
// its top_p and penalties (the proxy never forwards those from the client)
// and caps temperature at 1, so a higher one is lowered to 1. Up to 65536
// output tokens.
const KIMI_OPTIONS = {
  requestFields: { reasoning_effort: KIMI_REASONING_EFFORT },
  reasoningTokens: REASONING_TOKENS[KIMI_REASONING_EFFORT],
  maxOutput: 65536,
  maxTemperature: 1
};

// Qwen 4 35B A3B (NVIDIA added it on 2026-12-17). A top-level
// reasoning_effort sets how long it thinks: none turns thinking off, then
// low/high/xhigh (medium and max are 400s, reasoning_budget too). NVIDIA's
// page allows a temperature of at most 1, so a higher one is lowered to 1.
const QWEN_OPTIONS = {
  requestFields: { reasoning_effort: QWEN_REASONING_EFFORT },
  reasoningTokens: REASONING_TOKENS[QWEN_REASONING_EFFORT],
  maxTemperature: 1
};

// Inkling 2 Small and Mini, from Thinking Machines (added 2026-12-04 and
// 2026-12-11). They always think: a top-level reasoning_effort of low up to
// max sets how long, "none" is accepted but they still think, and
// chat_template_kwargs switches are ignored. Temperature goes up to 2.
const INKLING_OPTIONS = {
  requestFields: { reasoning_effort: INKLING_REASONING_EFFORT },
  reasoningTokens: REASONING_TOKENS[INKLING_REASONING_EFFORT],
  maxTemperature: 2
};

// Nemotron 3.5 Super VL thinks by default, and long (11-16K tokens on a test
// task on hosted NIM). Full thinking is its most accurate mode, so that is
// the default here, with 32K tokens of room for it so the reply is never
// squeezed out (NVIDIA's own examples allow 16K for thinking plus answer).
// SUPER_VL_THINKING_BUDGET can cap it instead: NIM ignores this model's effort
// switches, only reasoning_budget cuts the thinking off. top_p 0.95 is
// NVIDIA's recommended sampling for text (temperature 1.0 comes from the
// client).
const SUPER_VL_FULL_THINKING_ROOM = 32768;
const SUPER_VL_OPTIONS = {
  requestFields: { top_p: 0.95 },
  ...(SUPER_VL_THINKING_BUDGET === null
    ? { chat_template_kwargs: { enable_thinking: true }, reasoningTokens: SUPER_VL_FULL_THINKING_ROOM }
    : SUPER_VL_THINKING_BUDGET > 0
      ? {
        chat_template_kwargs: { enable_thinking: true, reasoning_budget: SUPER_VL_THINKING_BUDGET },
        reasoningTokens: SUPER_VL_THINKING_BUDGET
      }
      : { chat_template_kwargs: { enable_thinking: false } })
};

// MiniMax M3.1 Flash always thinks adaptively (it may skip easy turns), and
// NIM keeps the thinking out of the reply. Effort goes in chat_template_kwargs.
const MINIMAX_OPTIONS = {
  chat_template_kwargs: { reasoning_effort: MINIMAX_REASONING_EFFORT },
  reasoningTokens: REASONING_TOKENS[MINIMAX_REASONING_EFFORT]
};

// Nemotron 3 Ultra and 3.5 Lightning default to thinking in their chat
// templates, but nothing guaranteed NVIDIA did, so it is now asked for
// explicitly: full thinking (not medium_effort), extra room for it, and the
// family's recommended top_p. On hosted NIM their output is documented to top
// out at 32768 tokens, so requests stay under that. NEMOTRON_THINKING=off
// turns thinking off for the quickest replies.
const NEMOTRON_MAX_OUTPUT = 32768;
const NEMOTRON_OPTIONS = {
  requestFields: { top_p: 0.95 },
  maxOutput: NEMOTRON_MAX_OUTPUT,
  ...(NEMOTRON_THINKING
    ? { chat_template_kwargs: { enable_thinking: true }, reasoningTokens: 16384 }
    : { chat_template_kwargs: { enable_thinking: false } })
};

const MODEL_OPTIONS = {
  'nvidia/nemotron-3-ultra-550b-a55b': NEMOTRON_OPTIONS,
  'nvidia/nemotron-3.5-lightning-30b-a3b': NEMOTRON_OPTIONS,
  'nvidia/nemotron-3.5-super-vl-120b-a12b': SUPER_VL_OPTIONS,
  'minimaxai/minimax-m3.1-flash': MINIMAX_OPTIONS,
  'z-ai/glm-5.3-flash': GLM_OPTIONS,
  'moonshotai/kimi-k3.1-pro': KIMI_OPTIONS,
  'qwen/qwen4-35b-a3b': QWEN_OPTIONS,
  'thinkingmachines/inkling-2-small': INKLING_OPTIONS,
  'thinkingmachines/inkling-2-mini': INKLING_OPTIONS
};

// ─── Middleware ─────────────────────────────────────────────────────────────

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// FIX: Extract token AFTER "Bearer " prefix, compare only the token
// Prevents bypass when CLIENT_AUTH_KEY is empty (expected would be "Bearer " which is 7 chars)
function extractBearerToken(authHeader) {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const parts = authHeader.trim().split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return null;
  return parts[1];
}

function safeTimingEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  if (req.path === '/health' || req.path === '/v1/models') {
    return next();
  }

  const token = extractBearerToken(req.headers.authorization);
  
  if (!token || !CLIENT_AUTH_KEY) {
    return res.status(403).json({
      error: {
        message: 'Forbidden: Invalid or missing authentication',
        type: 'authentication_error',
        code: 403
      }
    });
  }

  if (!safeTimingEqual(token, CLIENT_AUTH_KEY)) {
    return res.status(403).json({
      error: {
        message: 'Forbidden: Invalid authentication credentials',
        type: 'authentication_error',
        code: 403
      }
    });
  }

  next();
});

// ─── Validation ─────────────────────────────────────────────────────────────

// FIX: Use lightweight model listing instead of burning inference quota
// If NIM doesn't support /models, skip validation entirely rather than DDoS-ing yourself
async function validateModels() {
  if (SKIP_VALIDATION) {
    console.log('[VALIDATION] Skipped (SKIP_VALIDATION=true)');
    return;
  }

  console.log('[VALIDATION] Checking model availability via /v1/models...');

  try {
    const response = await axios.get(`${NIM_API_BASE}/models`, {
      headers: {
        Authorization: `Bearer ${NIM_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: VALIDATION_TIMEOUT_MS
    });

    const availableModels = new Set(
      (response.data.data || []).map(m => m.id)
    );

    const invalid = [];
    
    for (const [alias, nimId] of Object.entries(MODEL_MAPPING)) {
      if (availableModels.has(nimId)) {
        console.log(`[VALIDATION] ✓ ${alias} → ${nimId}`);
      } else {
        console.warn(`[VALIDATION] ✗ ${alias} → ${nimId} (not in catalog)`);
        invalid.push({ alias, nimId, error: 'Model not found in NIM catalog' });
      }
    }

    if (invalid.length > 0) {
      await sendDiscordAlert(invalid);
    } else {
      console.log('[VALIDATION] All models valid.');
    }

  } catch (err) {
    console.warn(`[VALIDATION] /v1/models endpoint failed: ${err.message}. Skipping validation.`);
    console.warn('[VALIDATION] Consider setting SKIP_VALIDATION=true if your NIM provider lacks a model listing endpoint.');
  }
}

async function sendDiscordAlert(invalidModels) {
  if (!DISCORD_WEBHOOK_URL) return;

  const embed = {
    title: '⚠️ NIM Proxy: Model Validation Failed',
    description: `${invalidModels.length} model(s) failed validation. Check NIM catalog for deprecations.`,
    color: 0xff4444,
    timestamp: new Date().toISOString(),
    fields: invalidModels.map(m => ({
      name: `\`${m.alias}\``,
      value: `Backend: \`${m.nimId}\`\nError: \`${m.error}\``,
      inline: true
    }))
  };

  try {
    await axios.post(DISCORD_WEBHOOK_URL, {
      embeds: [embed],
      username: 'NIM Proxy Monitor'
    }, { timeout: 5000 });
    console.log('[DISCORD] Alert sent.');
  } catch (err) {
    console.error('[DISCORD] Failed to send alert:', err.message);
  }
}

// ─── Helper: Safe Stream Writing ───────────────────────────────────────────

// FIX: Wrap res.write in try/catch to prevent crashes on closed sockets
function safeWrite(res, data) {
  try {
    if (!res.writableEnded && !res.destroyed && res.writable) {
      res.write(data);
      return true;
    }
  } catch (err) {
    console.warn('[STREAM] Write failed:', err.message);
  }
  return false;
}

// ─── Helper: Upstream Call ──────────────────────────────────────────────────

const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

// On streamed requests NIM's error body arrives as a stream; read a little of
// it so the client and the log get NVIDIA's actual message.
async function readStreamText(stream, maxBytes = 65536, timeoutMs = 5000) {
  return new Promise(resolve => {
    let text = '';
    const finish = () => {
      clearTimeout(timer);
      stream.removeAllListeners('data');
      resolve(text);
    };
    const timer = setTimeout(() => { stream.destroy(); finish(); }, timeoutMs);
    stream.setEncoding?.('utf8');
    stream.on('data', part => {
      text += part;
      if (text.length >= maxBytes) { stream.destroy(); finish(); }
    });
    stream.on('end', finish);
    stream.on('error', finish);
  });
}

async function describeUpstreamError(err) {
  let body = err.response?.data;
  err.nimBodyBytes = 0;
  if (body === undefined || body === null) return err.message;
  if (typeof body.on === 'function') {
    body = await readStreamText(body);
    err.nimBodyBytes = Buffer.byteLength(body);
    try { body = JSON.parse(body); } catch { /* plain text */ }
  } else {
    err.nimBodyBytes = Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body));
  }
  if (typeof body === 'string') return body.trim().slice(0, 500) || err.message;
  // NIM answers in a few shapes: OpenAI-style, NVCF problem+json, or vLLM's
  const message = body?.error?.message || body?.detail || body?.message || body?.title;
  let text = typeof message === 'string' ? message : JSON.stringify(body).slice(0, 500);
  // NVIDIA's newer structured errors keep the useful part in "details", e.g.
  // { message: "Invalid request", details: { type: "context_length", limit, actual } }
  const details = body?.details ?? body?.error?.details;
  if (details && typeof details === 'object') {
    if (details.type === 'context_length' && details.limit) {
      text += `: the chat plus the reply budget is ${details.actual ?? 'more'} tokens, over this model's limit of ${details.limit}. Lower "Context Size" or "Max new tokens" in your client, or start a new chat`;
    } else {
      text += ` ${JSON.stringify(details).slice(0, 300)}`;
    }
  }
  return text;
}

// Facts about a failed NVIDIA answer, for the log: enough to tell an empty
// error body from a lost one, and NVIDIA's request id to quote to their
// support. Never includes the API key or any chat text.
function failureFacts(err, requestBytes, messageCount) {
  const raw = err.response?.headers;
  const headers = typeof raw?.toJSON === 'function' ? raw.toJSON() : (raw || {});
  const facts = [];
  for (const name of ['content-type', 'content-length', 'content-encoding', 'location']) {
    if (headers[name]) facts.push(`${name}=${headers[name]}`);
  }
  for (const [name, value] of Object.entries(headers)) {
    if (/req-?id|request-id/i.test(name)) facts.push(`${name}=${value}`);
  }
  if (err.response) facts.push(`body=${err.nimBodyBytes ?? 0} B`);
  facts.push(`sent=${(requestBytes / 1024).toFixed(1)} KB in ${messageCount} messages`);
  return `[${facts.join(', ')}]`;
}

// NVIDIA is busy: wait a moment and ask the same model again
const RATE_LIMIT_STATUSES = [429, 529];
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_DELAY_MS = 4000;
// A hiccup between us and the model (a model briefly not served, a backend
// fault, bad gateway, briefly unavailable, dropped connection): one more try,
// but only when it failed quickly — a gateway timeout after minutes in
// NVIDIA's queue is not worth waiting through twice
const HICCUP_STATUSES = [404, 500, 502, 503, 504];
const HICCUP_CODES = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN'];
const HICCUP_RETRIES = 1;
const HICCUP_DELAY_MS = 2000;
// "Quickly" means within 30 s, or a quarter of the timeout if that is shorter
const FAST_FAILURE_MS = Math.min(30000, Math.floor(REQUEST_TIMEOUT_MS / 4));

// NVIDIA sent a success status, then the body broke off (connection reset, or
// silence until our timeout). axios reports it as an error that still carries
// the 2xx response, which must not be mistaken for an NVIDIA error status.
const cutOffAfterHeaders = err => Boolean(err.response) && err.response.status < 400;

// One try at NVIDIA for exactly one model. Rejected errors carry `nimModel`,
// `nimMessage` (NVIDIA's own explanation) and `nimElapsed`, and the failure
// is logged — except when `signal` cancelled the try, which the caller explains.
async function callModelOnce(baseRequest, model, signal, attempt, timeoutMs = REQUEST_TIMEOUT_MS) {
  const started = Date.now();
  try {
    return await axios.post(
      `${NIM_API_BASE}/chat/completions`,
      { ...baseRequest, model },
      {
        headers: {
          Authorization: `Bearer ${NIM_API_KEY}`,
          'Content-Type': 'application/json'
        },
        responseType: baseRequest.stream ? 'stream' : 'json',
        timeout: timeoutMs,
        signal
      }
    );
  } catch (err) {
    err.nimModel = model;
    err.nimElapsed = Date.now() - started;
    if (signal?.aborted) throw err;

    err.nimMessage = await describeUpstreamError(err);
    const requestBytes = Buffer.byteLength(JSON.stringify({ ...baseRequest, model }));
    const messageCount = Array.isArray(baseRequest.messages) ? baseRequest.messages.length : 0;
    console.warn(
      `[PROXY] ${model} failed (attempt ${attempt}) after ${(err.nimElapsed / 1000).toFixed(1)}s:`,
      err.response?.status || err.code || '',
      err.nimMessage,
      failureFacts(err, requestBytes, messageCount)
    );
    throw err;
  }
}

// Calls exactly one model and never switches to a different one, with a few
// quick retries. Stops early when `signal` fires (the client hung up). Used
// for plain replies, and for streams when patient mode is off.
async function callModel(baseRequest, model, signal) {
  let rateLimitRetries = 0;
  let hiccupRetries = 0;

  for (let attempt = 1; ; attempt++) {
    try {
      return await callModelOnce(baseRequest, model, signal, attempt);
    } catch (err) {
      if (signal?.aborted) throw err;

      const status = err.response?.status;
      let delay = null;
      if (RATE_LIMIT_STATUSES.includes(status) && rateLimitRetries < RATE_LIMIT_RETRIES) {
        rateLimitRetries++;
        delay = RATE_LIMIT_DELAY_MS;
      } else if (
        (HICCUP_STATUSES.includes(status) || (!err.response && HICCUP_CODES.includes(err.code)) || cutOffAfterHeaders(err)) &&
        err.nimElapsed < FAST_FAILURE_MS &&
        hiccupRetries < HICCUP_RETRIES
      ) {
        hiccupRetries++;
        delay = HICCUP_DELAY_MS;
      }

      if (delay === null) throw err;
      await sleep(delay, signal);
      if (signal?.aborted) throw err;
    }
  }
}

// ─── Patient streaming ─────────────────────────────────────────────────────
//
// NVIDIA's free tier either serves a request within seconds or leaves it
// queued until its own ~10-minute limit kills it with a 500 or 504. So for a
// streamed reply, a try that has produced no token at all for STUCK_MS before
// the reply text started is cancelled and sent again, and so is a try NVIDIA
// fails before the reply text started, until a reply completes or PATIENT_MS
// runs out. Until reply text flows, the client gets nothing but keep-alives,
// so the retries are invisible to it.

// What to do after a failed try: 'rate' (rate-limited: wait longer), 'retry'
// (NVIDIA's side failed: try again) or 'fatal' (trying again cannot help)
function patientVerdict(err) {
  const status = err.response?.status;
  if (RATE_LIMIT_STATUSES.includes(status)) return 'rate';
  if (status === 404 && /not found for account/i.test(err.nimMessage || '')) return 'fatal';
  if (status >= 400 && status < 500 && status !== 404 && status !== 408) return 'fatal';
  return 'retry';
}

// NVIDIA's Retry-After header, in ms (capped at 10 minutes), if it sent one
function retryAfterMs(err) {
  const raw = err.response?.headers?.['retry-after'];
  if (raw === undefined || raw === null || raw === '') return null;
  const seconds = Number(raw);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 600000) : null;
}

// A random spread, so chats that got stuck together don't all retry at once
const spread = (min, max) => min + Math.floor(Math.random() * Math.max(0, max - min));

// An error NVIDIA sent inside a stream that had already started with 200,
// shaped like an HTTP error so the same handling applies
function inBandError(error, model) {
  const message = error?.message || JSON.stringify(error).slice(0, 300);
  const code = Number(error?.code ?? error?.status);
  return Object.assign(new Error(message), {
    nimModel: model,
    nimMessage: message,
    response: { status: Number.isInteger(code) && code >= 400 ? code : 500, headers: {} }
  });
}

// What NVIDIA's bare status codes usually mean, for errors that come without
// a useful message of their own
const STATUS_HINTS = {
  401: 'NIM_API_KEY is wrong or expired — make a new key at build.nvidia.com.',
  404: "NVIDIA had nothing to serve this model with right now. That is usually a short outage on NVIDIA's side (their own playground shows the same error): try again in a minute, or switch models for a while.",
  410: 'NVIDIA has retired this model for good, so it will not come back. Pick another model in your client.',
  500: "NVIDIA's server failed while writing the reply. This is usually temporary: try again, or pick another model.",
  502: 'NVIDIA could not reach the model. Usually temporary: try again.',
  503: 'NVIDIA has no capacity for this model right now. Try again later or pick another model.',
  504: 'NVIDIA gave up waiting for the model; it is overloaded. Try again later or pick another model.'
};

// One log line per finished reply saying how much the model thought, so it
// can be checked whether a model really thinks. Lengths are estimated from
// characters (about 4 per token) unless NVIDIA reported exact counts.
function thinkingReport({ model, startedAt, thinkChars, replyChars, replyStartedAt, usage, tries = 1 }) {
  const secs = ms => `${(ms / 1000).toFixed(1)}s`;
  const thought = usage?.completion_tokens_details?.reasoning_tokens ?? Math.round(thinkChars / 4);
  const parts = [
    thinkChars > 0 || thought > 0 ? `thought ~${thought} tokens` : 'no thinking',
    `reply ~${Math.round(replyChars / 4)} tokens`
  ];
  if (replyStartedAt) parts.push(`reply text began after ${secs(replyStartedAt - startedAt)}`);
  if (usage?.completion_tokens) parts.push(`NVIDIA counted ${usage.completion_tokens} output tokens`);
  if (tries > 1) parts.push(`on try ${tries}`);
  return `[PROXY] ${model} done in ${secs(Date.now() - startedAt)}: ${parts.join(', ')}`;
}

// What the client is told when the upstream call fails
function upstreamFailure(err) {
  if (err.code === 'ECONNABORTED' && !err.response && /timeout/i.test(err.message)) {
    return {
      status: 504,
      message: `NVIDIA did not start answering within ${REQUEST_TIMEOUT_MS / 1000}s — it is probably overloaded. Try again, or pick another model.`
    };
  }
  if (cutOffAfterHeaders(err)) {
    return { status: 502, message: `NVIDIA's reply was cut off before it finished: ${err.message}. Try again.` };
  }
  if (err.response) {
    const status = err.response.status;
    // axios's own "Request failed with status code N" adds nothing to the status
    const detail = err.nimMessage && !/^Request failed with status code \d+$/.test(err.nimMessage) ? err.nimMessage : '';
    let hint = STATUS_HINTS[status] || '';
    if (/ResourceExhausted|request limit reached/i.test(detail)) {
      hint = "NVIDIA's servers for this model are full right now (too many users). That usually clears within seconds: try again.";
    }
    if (status === 404 && /not found for account/i.test(detail)) {
      hint = 'Your NVIDIA account is not allowed to use this model: newer models can need the "Public API Endpoints" permission on your build.nvidia.com account.';
    }
    const text = [detail, hint].filter(Boolean).join(' — ') || err.message;
    return { status, message: `NVIDIA NIM error ${status} (${err.nimModel}): ${text}` };
  }
  return { status: 502, message: `Could not reach NVIDIA NIM: ${err.nimMessage || err.message}` };
}

// ─── Routes ────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({ status: 'ok', commit: DEPLOYED_COMMIT });
});

app.get('/v1/models', (req, res) => {
  res.json({
    object: 'list',
    data: Object.keys(MODEL_MAPPING).map(id => ({
      id,
      object: 'model',
      created: Date.now(),
      owned_by: 'nim-proxy'
    }))
  });
});

app.post('/v1/chat/completions', async (req, res) => {
  const startedAt = Date.now();
  let streamEndedCleanly = false;
  let upstreamStream = null;
  let keepAliveTimer = null;
  let lastWriteAt = Date.now();
  let isStream = false;

  // 'close' on the response before it finished means the client hung up.
  // (req's own 'close' fires as soon as the body is read, so it can't tell.)
  const clientGone = new AbortController();
  res.on('close', () => {
    clearInterval(keepAliveTimer);
    if (!res.writableFinished) clientGone.abort();
  });

  const startSse = () => {
    if (res.headersSent) return;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
  };
  const startJson = () => {
    if (res.headersSent) return;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
  };
  // A plain JSON reply, whether or not keep-alive already sent the headers
  const finishJson = (status, payload) => {
    clearInterval(keepAliveTimer);
    if (!res.headersSent) return res.status(status).json(payload);
    if (!res.writableEnded) res.end(JSON.stringify(payload));
  };
  const writeToClient = data => {
    lastWriteAt = Date.now();
    return safeWrite(res, data);
  };

  // Streams one reply, trying NVIDIA again until it completes (see "Patient
  // streaming" above). Writes the reply or the final error itself.
  const streamPatiently = async (baseRequest, nimModel) => {
    const deadline = startedAt + PATIENT_MS;
    // A client can ask for "waiting" / "started" status lines (SSE comments,
    // ignored by everyone else) by sending X-Proxy-Status: 1
    const wantsStatus = /^(1|true|yes)$/i.test(String(req.get('x-proxy-status') || ''));
    let visibleSent = false; // reply text (or shown thinking) already reached the client
    let lastStatus = null;
    const sendStatus = state => {
      if (!wantsStatus || visibleSent || lastStatus === state) return;
      startSse();
      writeToClient(`: proxy-status ${state}\n\n`);
      lastStatus = state;
    };
    const secs = ms => `${(ms / 1000).toFixed(1)}s`;
    const endWithError = failure => {
      clearInterval(keepAliveTimer);
      console.error(`[PROXY] Request failed (${failure.status}): ${failure.message}`);
      const errorBody = { error: { message: failure.message, type: 'upstream_error', code: failure.status } };
      if (!res.headersSent) return finishJson(failure.status, errorBody);
      if (!res.writableEnded) {
        safeWrite(res, `data: ${JSON.stringify(errorBody)}\n\n`);
        safeWrite(res, 'data: [DONE]\n\n');
        res.end();
      }
    };

    // Relays one try's stream to the client. Resolves { ok: true } once the
    // reply is finished (or failed after its text started, which cannot be
    // retried), or { ok: false, err } when the try should be retried.
    const relayStream = (upstream, { tryCtrl, armStuck, disarmStuck, attempt, tryStarted }) => new Promise(resolve => {
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let reasoningOpen = false;
      let firstTokenAt = null;
      let settled = false;
      const measured = { thinkChars: 0, replyChars: 0, replyStartedAt: null, usage: null };

      const finish = outcome => {
        if (settled) return;
        settled = true;
        tryCtrl.signal.removeEventListener('abort', onAbort);
        upstream.removeAllListeners();
        // An error after this must not crash the process
        upstream.on('error', () => {});
        if (!outcome.ok && !upstream.destroyed) upstream.destroy();
        resolve(outcome);
      };
      const onAbort = () => finish({ ok: false, err: Object.assign(new Error('try cancelled'), { code: 'ERR_CANCELED', nimModel }) });
      if (tryCtrl.signal.aborted) return onAbort();
      tryCtrl.signal.addEventListener('abort', onAbort, { once: true });

      const handleLine = line => {
        if (settled || !line.startsWith('data: ')) return;
        const payload = line.slice(6).trim();
        // [DONE] is written once the whole reply has arrived
        if (payload === '[DONE]') return;

        let data;
        try {
          data = JSON.parse(payload);
        } catch {
          console.warn('[STREAM] Invalid JSON line:', line.slice(0, 100));
          writeToClient(`data: ${JSON.stringify({
            error: { message: 'Upstream sent malformed chunk', type: 'stream_parse_error', details: line.slice(0, 100) }
          })}\n\n`);
          return;
        }

        // NVIDIA can also fail inside a stream that already started with 200
        if (data.error && !data.choices) {
          console.warn(`[PROXY] ${nimModel} stream error:`, data.error.message || JSON.stringify(data.error).slice(0, 300));
          if (!visibleSent) return finish({ ok: false, err: inBandError(data.error, nimModel) });
          writeToClient(`data: ${JSON.stringify(data)}\n\n`);
          return;
        }

        if (data.usage) measured.usage = data.usage;
        const delta = data.choices?.[0]?.delta;
        if (delta) {
          let content = delta.content || '';
          // Some NIM backends name the field "reasoning" instead of "reasoning_content"
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (reasoning) measured.thinkChars += reasoning.length;
          if (delta.content) {
            measured.replyChars += delta.content.length;
            measured.replyStartedAt ??= Date.now();
          }
          if (reasoning || delta.content) {
            if (firstTokenAt === null) {
              firstTokenAt = Date.now();
              console.log(`[PROXY] ${nimModel} try ${attempt}: first token after ${secs(firstTokenAt - tryStarted)}`);
              sendStatus('started');
            }
            // Still thinking: the model is alive, so the stuck clock starts over
            if (!visibleSent) armStuck();
          }

          if (SHOW_REASONING) {
            if (reasoning && !reasoningOpen) {
              content = `<thinking>\n${reasoning.replace(/\n/g, '\\n')}`;
              reasoningOpen = true;
            } else if (reasoning) {
              content = reasoning.replace(/\n/g, '\\n');
            }
            if (delta.content && reasoningOpen) {
              // Without reasoning in this chunk, content already holds delta.content
              content = `${reasoning ? content : ''}\n</thinking>\n\n${delta.content}`;
              reasoningOpen = false;
            }
          }

          delta.content = content;
          delete delta.reasoning_content;
          delete delta.reasoning;
          if (content && !visibleSent) {
            visibleSent = true;
            disarmStuck();
          }
        }

        writeToClient(`data: ${JSON.stringify(data)}\n\n`);
      };

      upstream.on('data', chunk => {
        if (settled) return;
        buffer += decoder.write(chunk);
        if (buffer.length > MAX_BUFFER_SIZE) {
          console.error('[STREAM] Buffer overflow, destroying connection');
          writeToClient(`data: ${JSON.stringify({ error: { message: 'Stream buffer overflow', type: 'stream_error' } })}\n\n`);
          writeToClient('data: [DONE]\n\n');
          clearInterval(keepAliveTimer);
          res.end();
          return finish({ ok: true, failed: true });
        }
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) handleLine(line);
      });

      upstream.on('end', () => {
        if (settled) return;
        buffer += decoder.end();
        if (buffer.trim()) {
          for (const line of buffer.split('\n')) handleLine(line);
        }
        if (settled) return;
        // Nothing at all came back: NVIDIA dropped the try, so it is tried again
        if (!visibleSent && measured.thinkChars === 0 && measured.replyChars === 0) {
          return finish({
            ok: false,
            err: Object.assign(new Error('NVIDIA ended the reply without sending anything'), {
              nimModel, nimMessage: 'NVIDIA ended the reply without sending anything', response: { status: 502, headers: {} }
            })
          });
        }
        writeToClient('data: [DONE]\n\n');
        console.log(thinkingReport({ model: nimModel, startedAt, ...measured, tries: attempt }));
        streamEndedCleanly = true;
        clearInterval(keepAliveTimer);
        if (!res.writableEnded) res.end();
        finish({ ok: true });
      });

      upstream.on('error', err => {
        if (settled) return;
        if (tryCtrl.signal.aborted || axios.isCancel(err)) return onAbort();
        console.error('[STREAM] Upstream error:', err.message);
        if (visibleSent) {
          writeToClient(`data: ${JSON.stringify({ error: { message: 'Stream interrupted by upstream error', type: 'stream_error' } })}\n\n`);
          writeToClient('data: [DONE]\n\n');
          clearInterval(keepAliveTimer);
          if (!res.writableEnded) res.end();
          return finish({ ok: true, failed: true });
        }
        err.nimModel = nimModel;
        err.nimMessage ??= err.message;
        finish({ ok: false, err });
      });
    });

    sendStatus('waiting');
    let failuresInARow = 0;
    let rateLimits = 0;
    for (let attempt = 1; ; attempt++) {
      const tryStarted = Date.now();
      const tryCtrl = new AbortController();
      const stopTry = reason => { if (!tryCtrl.signal.aborted) tryCtrl.abort(reason); };
      const onClientGone = () => stopTry('client');
      clientGone.signal.addEventListener('abort', onClientGone, { once: true });
      let stuckTimer = null;
      const armStuck = () => {
        clearTimeout(stuckTimer);
        stuckTimer = setTimeout(() => stopTry('stuck'), STUCK_MS);
      };
      const disarmStuck = () => clearTimeout(stuckTimer);
      armStuck();
      if (clientGone.signal.aborted) stopTry('client');

      let outcome;
      let gotStream = false;
      try {
        // The stuck timer decides when a try has waited long enough; NVIDIA's own
        // answer limit only backs it up, so it must not cut a try off sooner
        const response = await callModelOnce(baseRequest, nimModel, tryCtrl.signal, attempt, Math.max(REQUEST_TIMEOUT_MS, STUCK_MS + 30000));
        if (attempt === 1) console.log('[PROXY] Model used:', nimModel);
        gotStream = true;
        upstreamStream = response.data;
        startSse();
        outcome = await relayStream(response.data, { tryCtrl, armStuck, disarmStuck, attempt, tryStarted });
      } catch (err) {
        outcome = { ok: false, err };
      } finally {
        disarmStuck();
        clientGone.signal.removeEventListener('abort', onClientGone);
      }

      if (outcome.ok) return;
      if (clientGone.signal.aborted) {
        clearInterval(keepAliveTimer);
        console.warn(gotStream
          ? '[STREAM] Client disconnected before the reply finished'
          : '[PROXY] Client disconnected before NVIDIA answered; request cancelled');
        return;
      }

      const err = outcome.err;
      const stuck = tryCtrl.signal.reason === 'stuck';
      let delay;
      let why;
      if (stuck) {
        why = `nothing for ${secs(STUCK_MS)}, cancelled`;
        delay = spread(RETRY_PAUSE_MS * 0.4, RETRY_PAUSE_MS * 1.6);
      } else {
        const verdict = patientVerdict(err);
        if (verdict === 'fatal') return endWithError(upstreamFailure(err));
        if (verdict === 'rate') {
          rateLimits++;
          why = 'rate-limited (429)';
          delay = retryAfterMs(err) ?? RATE_LIMIT_PAUSE_MS * Math.min(2 ** (rateLimits - 1), 4);
        } else {
          failuresInARow++;
          why = `failed: ${err.response?.status || err.code || ''} ${err.nimMessage || err.message}`.replace(/\s+/g, ' ');
          delay = Math.min(RETRY_PAUSE_MS * 2 ** (failuresInARow - 1), RETRY_PAUSE_MS * 12) + spread(0, RETRY_PAUSE_MS * 0.6);
        }
      }

      const spent = Date.now() - startedAt;
      if (Date.now() + delay >= deadline) {
        const minutes = `${Math.max(1, Math.round(spent / 60000))} min`;
        if (stuck) {
          return endWithError({
            status: 504,
            message: `NVIDIA had no free slot for ${nimModel}: ${attempt} tries over ${minutes} got no reply started. It is overloaded right now; try again later.`
          });
        }
        const failure = upstreamFailure(err);
        failure.message += ` (gave up after ${attempt} tries in ${minutes})`;
        return endWithError(failure);
      }

      console.warn(`[PROXY] ${nimModel} try ${attempt} ${why} after ${secs(Date.now() - tryStarted)} — trying again in ${secs(delay)}`);
      sendStatus('waiting');
      await sleep(delay, clientGone.signal);
      if (clientGone.signal.aborted) {
        clearInterval(keepAliveTimer);
        console.warn('[PROXY] Client disconnected before NVIDIA answered; request cancelled');
        return;
      }
    }
  };

  try {
    const {
      model,
      messages,
      temperature,
      max_tokens,
      stream
    } = req.body || {};
    isStream = Boolean(stream);

    // No default model: an unknown alias is an error, never a silent swap
    const nimModel = MODEL_MAPPING[model];
    if (!nimModel) {
      const old = OLD_MODEL_NAMES[model];
      const available = `Available models: ${Object.keys(MODEL_MAPPING).join(', ')}`;
      let message = `Unknown model "${model}". ${available}`;
      if (old?.now) {
        message = `Model "${model}" has been renamed to "${old.now}" — change the model name in your client.`;
      } else if (old?.retired) {
        message = `Model "${model}" was removed because NVIDIA retired ${old.retired}. Try "${old.try}" instead. ${available}`;
      }
      return res.status(400).json({
        error: {
          message,
          type: 'invalid_request_error',
          code: 'model_not_found'
        }
      });
    }
    const modelOptions = MODEL_OPTIONS[nimModel] || {};

    const added = applyPromptAdditions(messages, PROMPT_ADDITIONS);
    if (added.lore.length > 0) console.log(`[LORE] Added ${added.lore.length}: ${added.lore.join(', ')}`);
    if (added.dropped.length > 0) console.log(`[LORE] Over the token budget, left out: ${added.dropped.join(', ')}`);

    // JanitorAI's "0" means no limit, and NVIDIA would read a 0 literally.
    // A number sent as text ("600") counts too.
    const askedTokens = Number(max_tokens);
    const replyTokens = Number.isFinite(askedTokens) && askedTokens >= 1 ? Math.floor(askedTokens) : DEFAULT_MAX_TOKENS;

    const requestedTemperature = temperature ?? 0.7;
    const baseRequest = {
      messages: added.messages,
      // Lowered to the model's maximum where NIM has one (Kimi, Qwen: 1; Inkling: 2)
      temperature: typeof requestedTemperature === 'number' && requestedTemperature > (modelOptions.maxTemperature ?? Infinity)
        ? modelOptions.maxTemperature
        : requestedTemperature,
      max_tokens: Math.min(replyTokens + (modelOptions.reasoningTokens || 0), MAX_TOKENS_LIMIT, modelOptions.maxOutput ?? Infinity),
      stream: stream || false,
      chat_template_kwargs: modelOptions.chat_template_kwargs,
      ...modelOptions.requestFields
    };

    if (KEEPALIVE_MS > 0) {
      keepAliveTimer = setInterval(() => {
        if (Date.now() - lastWriteAt < KEEPALIVE_MS) return;
        if (isStream) {
          startSse();
          writeToClient(': keep-alive\n\n');
        } else {
          startJson();
          writeToClient('\n');
        }
      }, Math.max(50, Math.floor(KEEPALIVE_MS / 2)));
    }

    if (isStream && PATIENT_MS > 0) {
      await streamPatiently(baseRequest, nimModel);
      return;
    }

    const response = await callModel(baseRequest, nimModel, clientGone.signal);
    upstreamStream = response.data;
    console.log('[PROXY] Model used:', nimModel);

    if (stream) {
      startSse();

      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let reasoningOpen = false;
      const measured = { thinkChars: 0, replyChars: 0, replyStartedAt: null, usage: null };
      let doneSent = false;
      let cleanedUp = false;

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearInterval(keepAliveTimer);
        if (upstreamStream) {
          upstreamStream.removeAllListeners();
          // An error after cleanup must not crash the process
          upstreamStream.on('error', () => {});
        }
      };

      const processLine = (line) => {
        if (!line.startsWith('data: ')) return;

        if (line.slice(6).trim() === '[DONE]') {
          if (!doneSent) {
            writeToClient('data: [DONE]\n\n');
            doneSent = true;
          }
          streamEndedCleanly = true;
          return;
        }

        try {
          const data = JSON.parse(line.slice(6));
          // NVIDIA can also fail inside a stream that already started with 200
          if (data.error && !data.choices) {
            console.warn(`[PROXY] ${nimModel} stream error:`, data.error.message || JSON.stringify(data.error).slice(0, 300));
          }
          if (data.usage) measured.usage = data.usage;
          const delta = data.choices?.[0]?.delta;

          if (delta) {
            let content = delta.content || '';
            // Some NIM backends name the field "reasoning" instead of "reasoning_content"
            const reasoning = delta.reasoning_content ?? delta.reasoning;
            if (reasoning) measured.thinkChars += reasoning.length;
            if (delta.content) {
              measured.replyChars += delta.content.length;
              measured.replyStartedAt ??= Date.now();
            }

            if (SHOW_REASONING) {
              if (reasoning && !reasoningOpen) {
                content = `<thinking>\n${reasoning.replace(/\n/g, '\\n')}`;
                reasoningOpen = true;
              } else if (reasoning) {
                content = reasoning.replace(/\n/g, '\\n');
              }

              if (delta.content && reasoningOpen) {
                // Without reasoning in this chunk, content already holds delta.content
                content = `${reasoning ? content : ''}\n</thinking>\n\n${delta.content}`;
                reasoningOpen = false;
              }
            }

            delta.content = content;
            delete delta.reasoning_content;
            delete delta.reasoning;
          }

          writeToClient(`data: ${JSON.stringify(data)}\n\n`);

        } catch (parseErr) {
          // FIX: Don't silently swallow—send error to client so they know data was lost
          console.warn('[STREAM] Invalid JSON line:', line.slice(0, 100));
          writeToClient(`data: ${JSON.stringify({ 
            error: { 
              message: 'Upstream sent malformed chunk', 
              type: 'stream_parse_error',
              details: line.slice(0, 100)
            } 
          })}\n\n`);
        }
      };

      upstreamStream.on('data', chunk => {
        buffer += decoder.write(chunk);

        if (buffer.length > MAX_BUFFER_SIZE) {
          console.error('[STREAM] Buffer overflow, destroying connection');
          writeToClient(`data: ${JSON.stringify({ 
            error: { 
              message: 'Stream buffer overflow', 
              type: 'stream_error' 
            } 
          })}\n\n`);
          writeToClient('data: [DONE]\n\n');
          res.end();
          upstreamStream.destroy();
          cleanup();
          return;
        }

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          processLine(line);
        }
      });

      upstreamStream.on('end', () => {
        buffer += decoder.end();

        if (buffer.trim()) {
          for (const line of buffer.split('\n')) {
            processLine(line);
          }
        }

        if (!doneSent) {
          writeToClient('data: [DONE]\n\n');
        }

        console.log(thinkingReport({ model: nimModel, startedAt, ...measured }));
        streamEndedCleanly = true;
        if (!res.writableEnded) {
          res.end();
        }
        cleanup();
      });

      // Client hung up mid-reply: stop pulling the rest from NVIDIA
      let hangUpHandled = false;
      const onClientGone = () => {
        if (hangUpHandled) return;
        hangUpHandled = true;
        if (!streamEndedCleanly) {
          console.warn('[STREAM] Client disconnected before the reply finished');
          if (upstreamStream && !upstreamStream.destroyed) upstreamStream.destroy();
        }
        cleanup();
      };

      upstreamStream.on('error', err => {
        // Our own cancel after a client hang-up surfaces here too; it is not NVIDIA's fault
        if (clientGone.signal.aborted || axios.isCancel(err)) return onClientGone();
        console.error('[STREAM] Upstream error:', err.message);
        
        if (!res.writableEnded) {
          writeToClient(`data: ${JSON.stringify({
            error: {
              message: 'Stream interrupted by upstream error',
              type: 'stream_error'
            }
          })}\n\n`);
          writeToClient('data: [DONE]\n\n');
          res.end();
        }
        cleanup();
      });

      if (clientGone.signal.aborted) onClientGone();
      else clientGone.signal.addEventListener('abort', onClientGone, { once: true });

    } else {
      // Non-streaming response
      const openaiResponse = {
        id: `chatcmpl-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: model,
        choices: (response.data.choices || []).map((choice, i) => {
          let content = choice.message?.content || '';
          const reasoning = choice.message?.reasoning_content ?? choice.message?.reasoning;

          if (SHOW_REASONING && reasoning) {
            const safeReasoning = reasoning.replace(/\n/g, '\\n');
            content = `<thinking>\n${safeReasoning}\n</thinking>\n\n${content}`;
          }

          return {
            index: i,
            message: {
              role: choice.message?.role || 'assistant',
              content,
              tool_calls: choice.message?.tool_calls
            },
            finish_reason: choice.finish_reason || 'stop'
          };
        }),
        usage: response.data.usage || {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0
        }
      };

      const first = response.data.choices?.[0]?.message;
      console.log(thinkingReport({
        model: nimModel,
        startedAt,
        thinkChars: (first?.reasoning_content ?? first?.reasoning ?? '').length,
        replyChars: (first?.content ?? '').length,
        replyStartedAt: null,
        usage: response.data.usage
      }));
      finishJson(200, openaiResponse);
    }

  } catch (error) {
    clearInterval(keepAliveTimer);

    if (clientGone.signal.aborted) {
      console.warn('[PROXY] Client disconnected before NVIDIA answered; request cancelled');
      return;
    }

    const failure = upstreamFailure(error);
    console.error(`[PROXY] Request failed (${failure.status}): ${failure.message}`);

    const errorBody = {
      error: {
        message: failure.message,
        type: 'upstream_error',
        code: failure.status
      }
    };
    if (!isStream || !res.headersSent) {
      // Once keep-alive has sent a 200, the error can only go in the body
      finishJson(failure.status, errorBody);
    } else if (!res.writableEnded) {
      safeWrite(res, `data: ${JSON.stringify(errorBody)}\n\n`);
      safeWrite(res, 'data: [DONE]\n\n');
      res.end();
    }

    // Clean up upstream stream if we have it (a plain request's body is an object)
    if (typeof upstreamStream?.destroy === 'function' && !upstreamStream.destroyed) {
      upstreamStream.destroy();
    }
  }
});

// FIX: Express 5 named wildcard — but use proper 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: {
      message: `Endpoint ${req.method} ${req.path} not found`,
      type: 'invalid_request_error',
      code: 404
    }
  });
});

// Body-parser failures (bad JSON, too large) as JSON, never Express's HTML
// error page, which includes a stack trace with server paths. Express only
// treats a handler with all four arguments as an error handler.
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error: {
      message: err.type === 'entity.parse.failed' ? 'Request body is not valid JSON' : (status < 500 ? err.message : 'Internal error'),
      type: 'invalid_request_error',
      code: status
    }
  });
});

// ─── Startup ───────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`[PROXY] Hybrid proxy running on port ${PORT} (commit ${DEPLOYED_COMMIT})`);
  console.log(`[PROXY] Max tokens limit: ${MAX_TOKENS_LIMIT}`);
  
  // Run validation after server starts, non-blocking
  validateModels().catch(err => {
    console.error('[VALIDATION] Startup check failed:', err.message);
  });
});
  
