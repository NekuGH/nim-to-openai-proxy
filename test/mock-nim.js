// test/mock-nim.js — Stand-in for integrate.api.nvidia.com used by the tests.
//
// It mimics how NIM serves the models the proxy tunes per-model options for,
// following each model's published chat template, so a wrong request shape
// fails loudly instead of silently "working" against a lenient fake:
//
// - z-ai/glm-5.3, z-ai/glm-5.3-flash: always think. reasoning_effort other
//   than low/high falls back to max. enable_thinking: false is ignored by the
//   template, so the thinking leaks into the reply (as on real NIM).
// - moonshotai/kimi-k3.1-pro: a top-level reasoning_effort of none (no
//   thinking), low, medium, high or max (default high; anything else, xhigh
//   included, is a 400); top_p other than 0.95, non-zero penalties and a
//   temperature over 1 are 400s.
// - nvidia/nemotron-3-ultra-550b-a55b, nvidia/nemotron-3.5-lightning-30b-a3b,
//   nvidia/nemotron-3.5-super-vl-120b-a12b: think unless enable_thinking is
//   false.
// - minimaxai/minimax-m3.1-flash: always thinks (adaptively).
// - qwen/qwen4-35b-a3b: a top-level reasoning_effort of none (no thinking),
//   low, high or xhigh (default high); medium, max and reasoning_budget are
//   400s, and so is a temperature over 2.
// - thinkingmachines/inkling-2-small, thinkingmachines/inkling-2-mini: always
//   think, even with reasoning_effort none; low up to max are accepted, other
//   values and a temperature over 2 are 400s.
// - Retired models (DeepSeek V4.1 Flash, Mistral Large 4) answer 410 Gone.
//
// GLM-5.3-Flash streams its thinking as "reasoning", the others as
// "reasoning_content", so both field names the proxy handles get exercised.
//
// startMockNim({ headerDelayMs, midStreamSilenceMs }) imitates an overloaded
// NIM: a long wait before it answers at all, or a stream that goes quiet
// after its first bytes. `failures` is a list of { status, body } answered,
// in order, to the first chat requests instead of a reply ({ cutOff: true }
// instead sends 200 and half a body, then drops the connection, and `raw`
// sends that exact body text, e.g. '' for an empty error, and `inBand`
// answers 200 and then sends that error object as a stream frame; `hang`
// never answers at all, `hangAfterHeaders` answers 200 and then stays silent,
// `thinkThenError` streams some thinking and then that error object,
// `thinkThenHang` streams some thinking and then stays silent, `slowThink`
// ({ chunks, gapMs }) thinks slowly but steadily and then answers, `textThenError`
// streams some reply text and then that error object; `headers` adds
// response headers to a status failure, e.g. Retry-After); `answer` replaces
// the reply text and `chunkSize` sets how many characters each streamed piece
// of it carries.

const http = require('http');

const NIM_KEY = 'test-nim-key';

const CATALOG = [
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3-super-120b-a12b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'moonshotai/kimi-k3.1-pro',
  'z-ai/glm-5.3',
  'z-ai/glm-5.3-flash',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'minimaxai/minimax-m3.1-flash',
  'qwen/qwen4-35b-a3b',
  'thinkingmachines/inkling-2-small',
  'thinkingmachines/inkling-2-mini'
];

const GLM_MODELS = ['z-ai/glm-5.3', 'z-ai/glm-5.3-flash'];
const KIMI = 'moonshotai/kimi-k3.1-pro';
const KIMI_EFFORTS = ['none', 'low', 'medium', 'high', 'max'];
// NVIDIA answers 410 Gone once a model reaches its end of life
const RETIRED = {
  'deepseek-ai/deepseek-v4.1-flash': '2026-11-16T08:00:00Z',
  'mistralai/mistral-large-4-1t-a52b': '2026-12-15T09:00:00Z'
};
const SUPER_VL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const MINIMAX = 'minimaxai/minimax-m3.1-flash';
const QWEN = 'qwen/qwen4-35b-a3b';
const QWEN_EFFORTS = ['none', 'low', 'high', 'xhigh'];
const INKLINGS = ['thinkingmachines/inkling-2-small', 'thinkingmachines/inkling-2-mini'];
const INKLING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// Polish diacritics are multi-byte in UTF-8; the stream writer splits one of
// them across two writes to check the proxy reassembles it correctly.
function answerFor(model, override) {
  return override ?? `Cześć! Zażółć gęślą jaźń — reply from ${model}.`;
}

function reasoningFor(model, effort) {
  return `REASONING[${model}|effort=${effort}]\nstep 1\nstep 2`;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Works out what the model would produce for this request, or throws the
// error NIM would answer with.
function plan(body) {
  const model = body.model;
  const kwargs = body.chat_template_kwargs;

  if (RETIRED[model]) {
    throw new HttpError(410, `The model '${model}' has reached its end of life on ${RETIRED[model]}`);
  }
  if (!CATALOG.includes(model)) {
    throw new HttpError(404, `Function for model '${model}' Not found`);
  }

  if (GLM_MODELS.includes(model)) {
    const effort = ['low', 'high'].includes(kwargs?.reasoning_effort)
      ? kwargs.reasoning_effort
      : 'max';
    return {
      thinking: true,
      // No reasoning parser split happens when the request fights the template
      leakReasoning: kwargs?.enable_thinking === false,
      effort,
      reasoningField: model === 'z-ai/glm-5.3-flash' ? 'reasoning' : 'reasoning_content'
    };
  }

  if (model === KIMI) {
    const effort = body.reasoning_effort ?? 'high';
    if (!KIMI_EFFORTS.includes(effort)) throw new HttpError(400, `Invalid reasoning_effort: ${effort}`);
    if (body.top_p !== undefined && body.top_p !== 0.95) throw new HttpError(400, 'top_p is fixed at 0.95 for this model');
    for (const k of ['presence_penalty', 'frequency_penalty']) {
      if (body[k] !== undefined && body[k] !== 0) throw new HttpError(400, `${k} is fixed at 0 for this model`);
    }
    if (typeof body.temperature === 'number' && body.temperature > 1) throw new HttpError(400, 'temperature must be at most 1');
    const thinking = effort !== 'none';
    return { thinking, leakReasoning: false, effort: thinking ? effort : null, reasoningField: 'reasoning_content' };
  }

  if (model === 'nvidia/nemotron-3-ultra-550b-a55b' || model === 'nvidia/nemotron-3.5-lightning-30b-a3b') {
    // Their chat templates think unless enable_thinking is false
    const thinking = kwargs?.enable_thinking !== false;
    return { thinking, leakReasoning: false, effort: thinking ? 'on' : null, reasoningField: 'reasoning_content' };
  }

  if (model === SUPER_VL) {
    const thinking = kwargs?.enable_thinking !== false;
    return { thinking, leakReasoning: false, effort: thinking ? `budget=${kwargs?.reasoning_budget ?? 'none'}` : null, reasoningField: 'reasoning_content' };
  }

  if (model === MINIMAX) {
    return { thinking: true, leakReasoning: false, effort: kwargs?.reasoning_effort ?? 'unset', reasoningField: 'reasoning_content' };
  }

  if (model === QWEN) {
    const effort = body.reasoning_effort ?? 'high';
    if (!QWEN_EFFORTS.includes(effort)) throw new HttpError(400, 'Invalid request');
    if (kwargs?.reasoning_budget !== undefined) throw new HttpError(400, 'Invalid request');
    if (typeof body.temperature === 'number' && body.temperature > 2) throw new HttpError(400, 'temperature must be at most 2');
    const thinking = effort !== 'none';
    return { thinking, leakReasoning: false, effort: thinking ? effort : null, reasoningField: 'reasoning_content' };
  }

  if (INKLINGS.includes(model)) {
    const effort = body.reasoning_effort ?? 'medium';
    if (!INKLING_EFFORTS.includes(effort)) throw new HttpError(400, `Invalid reasoning_effort: ${effort}`);
    if (typeof body.temperature === 'number' && body.temperature > 2) throw new HttpError(400, 'temperature must be at most 2');
    if (body.top_p !== undefined && !(body.top_p > 0 && body.top_p <= 1)) throw new HttpError(400, 'top_p must be in (0, 1]');
    // Thinks whatever it is told
    return { thinking: true, leakReasoning: false, effort, reasoningField: 'reasoning_content' };
  }

  // Other catalog models: plain replies, no thinking
  return { thinking: false, leakReasoning: false, effort: null, reasoningField: 'reasoning_content' };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function completion(body, p, answerOverride) {
  const answer = answerFor(body.model, answerOverride);
  const reasoning = p.thinking ? reasoningFor(body.model, p.effort) : null;
  const message = { role: 'assistant', content: answer };

  if (p.leakReasoning) {
    message.content = `${reasoning}</think>${answer}`;
  } else if (reasoning) {
    message[p.reasoningField] = reasoning;
  }

  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 1,
    model: body.model,
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 }
  };
}

function chunk(model, delta, finishReason = null) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Writes SSE frames over several TCP writes, deliberately splitting a frame
// mid-line and a multi-byte character mid-sequence.
async function streamCompletion(res, body, p, { silenceMs, answerOverride, chunkSize = 5 }) {
  const answer = answerFor(body.model, answerOverride);
  const frames = [chunk(body.model, { role: 'assistant', content: '' })];

  if (p.thinking) {
    const reasoning = reasoningFor(body.model, p.effort);
    for (const piece of reasoning.match(/[\s\S]{1,7}/g)) {
      frames.push(chunk(body.model, p.leakReasoning
        ? { content: piece }
        : { content: null, [p.reasoningField]: piece }));
    }
    if (p.leakReasoning) frames.push(chunk(body.model, { content: '</think>' }));
  }

  for (const piece of answer.match(new RegExp(`[\\s\\S]{1,${chunkSize}}`, 'g'))) {
    frames.push(chunk(body.model, { content: piece }));
  }
  frames.push(chunk(body.model, {}, 'stop'));

  const wire = Buffer.from(
    frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n',
    'utf8'
  );

  // Cut points: inside the first multi-byte character, and at odd offsets
  const multiByteAt = wire.indexOf(Buffer.from('ś', 'utf8'));
  const cuts = [...new Set([multiByteAt + 1, 37, 101, Math.floor(wire.length / 2) + 3])]
    .filter(c => c > 0 && c < wire.length)
    .sort((a, b) => a - b);

  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let start = 0;
  for (const cut of [...cuts, wire.length]) {
    if (res.destroyed) return;
    res.write(wire.subarray(start, cut));
    if (start === 0 && silenceMs) await sleep(silenceMs);
    start = cut;
    await new Promise(r => setImmediate(r));
  }
  res.end();
}

function startMockNim({ headerDelayMs = 0, midStreamSilenceMs = 0, failures = [], answer, chunkSize } = {}) {
  const requests = [];
  const pendingFailures = [...failures];
  let disconnects = 0;

  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', d => { raw += d; });
    req.on('end', async () => {
      if (req.headers.authorization !== `Bearer ${NIM_KEY}`) {
        return sendJson(res, 401, { status: 401, title: 'Unauthorized' });
      }

      if (req.method === 'GET' && req.url === '/v1/models') {
        return sendJson(res, 200, {
          object: 'list',
          data: CATALOG.map(id => ({ id, object: 'model', owned_by: id.split('/')[0] }))
        });
      }

      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { error: { message: 'Invalid JSON' } });
        }
        requests.push(body);

        let p;
        try {
          p = plan(body);
        } catch (err) {
          return sendJson(res, err.status || 500, { error: { message: err.message } });
        }

        res.on('close', () => { if (!res.writableFinished) disconnects++; });
        if (headerDelayMs) await sleep(headerDelayMs);
        if (res.destroyed) return;

        const failure = pendingFailures.shift();
        // Queued at NVIDIA and never served: only the client giving up ends it
        if (failure?.hang) return;
        if (failure?.hangAfterHeaders) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          return res.write('');
        }
        if (failure?.thinkThenError || failure?.thinkThenHang) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify(chunk(body.model, { role: 'assistant', content: '' }))}\n\n`);
          for (const piece of ['Let me ', 'think about ', 'this.']) {
            res.write(`data: ${JSON.stringify(chunk(body.model, { content: null, reasoning_content: piece }))}\n\n`);
          }
          if (failure.thinkThenHang) return;
          return res.end(`data: ${JSON.stringify({ error: failure.thinkThenError })}\n\ndata: [DONE]\n\n`);
        }
        if (failure?.slowThink) {
          // Thinks steadily but slowly, then answers normally
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (let i = 0; i < failure.slowThink.chunks; i++) {
            if (res.destroyed) return;
            res.write(`data: ${JSON.stringify(chunk(body.model, { content: null, reasoning_content: `step ${i}. ` }))}\n\n`);
            await sleep(failure.slowThink.gapMs);
          }
          if (res.destroyed) return;
          res.write(`data: ${JSON.stringify(chunk(body.model, { content: answerFor(body.model, answer) }))}\n\n`);
          res.write(`data: ${JSON.stringify(chunk(body.model, {}, 'stop'))}\n\n`);
          return res.end('data: [DONE]\n\n');
        }
        if (failure?.textThenError) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify(chunk(body.model, { content: 'Partial reply' }))}\n\n`);
          return res.end(`data: ${JSON.stringify({ error: failure.textThenError })}\n\ndata: [DONE]\n\n`);
        }
        if (failure?.cutOff) {
          res.writeHead(200, { 'Content-Type': body.stream ? 'text/event-stream' : 'application/json' });
          res.write(body.stream ? 'data: {"choices":[{"delta":{"content":"Hal' : '{"id":"x","choices":[{"message":{"content":"Hal');
          return setTimeout(() => res.destroy(), 50);
        }
        if (failure?.inBand) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          return res.end(`data: ${JSON.stringify({ error: failure.inBand })}\n\ndata: [DONE]\n\n`);
        }
        if (failure?.raw !== undefined) {
          res.writeHead(failure.status, { 'Content-Type': 'application/json', ...failure.headers });
          return res.end(failure.raw);
        }
        if (failure) {
          res.writeHead(failure.status, { 'Content-Type': 'application/json', ...failure.headers });
          return res.end(JSON.stringify(failure.body ?? { error: { message: `mock failure ${failure.status}` } }));
        }

        if (body.stream) return streamCompletion(res, body, p, { silenceMs: midStreamSilenceMs, answerOverride: answer, chunkSize });
        return sendJson(res, 200, completion(body, p, answer));
      }

      sendJson(res, 404, { error: { message: `No route ${req.method} ${req.url}` } });
    });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/v1`,
        requests,
        lastRequest: () => requests[requests.length - 1],
        disconnects: () => disconnects,
        close: () => new Promise(r => server.close(r))
      });
    });
  });
}

module.exports = { startMockNim, answerFor, reasoningFor, NIM_KEY, CATALOG };
