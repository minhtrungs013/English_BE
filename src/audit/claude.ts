import type { ConfigService } from '@nestjs/config';
import { audit } from './audit';
import { openaiUrl, toClaudeResponse, toOpenAiRequest } from './openai-compat';

/**
 * Claude's Messages API. ANTHROPIC_BASE_URL points it at a third-party Claude gateway (default: Anthropic's own API).
 * Read at call time: ConfigModule loads .env into process.env at start-up.
 */
const messagesUrl = () => (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '') + '/v1/messages';

/**
 * Which API a model runs on: OpenAI for gpt-… / chatgpt-… / o1, o3, o4-mini…, Claude for the rest.
 * AI_PROVIDER=openai|anthropic overrides it (for a gateway whose model names don't tell).
 */
export type AiProvider = 'anthropic' | 'openai';
export function aiProvider(model: string): AiProvider {
  const forced = (process.env.AI_PROVIDER ?? '').trim().toLowerCase();
  if (forced === 'openai' || forced === 'anthropic') return forced;
  return /^(gpt-|chatgpt-|o\d)/i.test(model.trim()) ? 'openai' : 'anthropic';
}

/**
 * AI_MODEL picks the model of every AI feature (CHAT_MODEL still overrides the chatbot's); the features read it as
 * ANTHROPIC_MODEL, the older name, which keeps working on its own. Called once at start-up, after .env is loaded.
 */
export function applyAiModel(): void {
  if (process.env.AI_MODEL?.trim()) process.env.ANTHROPIC_MODEL = process.env.AI_MODEL.trim();
}

/** The model most features use (the same default they fall back to). */
const mainModel = () => process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5';

/** The key for a provider: OPENAI_API_KEY; for Claude ANTHROPIC_AUTH_TOKEN (a gateway token) wins over ANTHROPIC_API_KEY. */
function keyFor(provider: AiProvider): string | undefined {
  if (provider === 'openai') return process.env.OPENAI_API_KEY || undefined;
  return process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || undefined;
}

/** The key for the provider of the AI model in use. Empty when AI isn't set up. */
export function aiKey(config: ConfigService): string | undefined {
  const model = config.get<string>('ANTHROPIC_MODEL') || mainModel();
  if (aiProvider(model) === 'openai') return config.get<string>('OPENAI_API_KEY') || undefined;
  return config.get<string>('ANTHROPIC_AUTH_TOKEN') || config.get<string>('ANTHROPIC_API_KEY') || undefined;
}

function authHeaders(key: string): Record<string, string> {
  return process.env.ANTHROPIC_AUTH_TOKEN ? { authorization: `Bearer ${key}` } : { 'x-api-key': key };
}

/** Sends a Claude-format request to the model's provider; an OpenAI answer comes back in Claude's format. */
async function send(model: string, key: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  if (aiProvider(model) === 'openai') {
    const res = await fetch(openaiUrl(), {
      method: 'POST',
      signal,
      headers: { authorization: `Bearer ${keyFor('openai') ?? key}`, 'content-type': 'application/json' },
      body: JSON.stringify(toOpenAiRequest(body))
    });
    return toClaudeResponse(res, !!body.stream);
  }
  return fetch(messagesUrl(), {
    method: 'POST',
    signal,
    headers: { ...authHeaders(keyFor('anthropic') ?? key), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

/**
 * The signal an AI call runs with: AI_TIMEOUT_MS (default 90 s) is the time limit for every feature, in place of the
 * shorter limits the features set themselves (AbortSignal.timeout), since a gateway can take longer. Any other abort
 * from the caller (the chat was closed, the request was cancelled) still stops the call at once.
 */
function aiSignal(caller?: AbortSignal): AbortSignal {
  const own = AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS) || 90_000);
  if (!caller) return own;
  const ctl = new AbortController();
  const onCaller = () => { if ((caller.reason as Error | undefined)?.name !== 'TimeoutError') ctl.abort(caller.reason); };
  if (caller.aborted) onCaller();
  else caller.addEventListener('abort', onCaller, { once: true });
  own.addEventListener('abort', () => ctl.abort(own.reason), { once: true });
  return ctl.signal;
}

interface Usage { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }

/**
 * Calls the AI like fetch() with a Claude Messages request (sent to Claude or, for an OpenAI model, converted to OpenAI's
 * Chat Completions and the answer converted back) and writes an audit entry for the call: the action, model, status, time and tokens.
 * `body` is the request body (it's sent as JSON). For streamed calls the tokens are read from a copy of the stream,
 * so the caller reads the response exactly as before.
 */
export async function claudeFetch(
  action: string,
  key: string,
  body: Record<string, unknown>,
  opts: { signal?: AbortSignal; detail?: string } = {}
): Promise<Response> {
  const started = Date.now();
  const model = typeof body.model === 'string' ? body.model : '';
  const detail = (opts.detail ?? '').slice(0, 120);
  const base = { kind: 'ai', action, model, detail };
  let res: Response;
  try {
    res = await send(model, key, body, aiSignal(opts.signal));
  } catch (e) {
    const aborted = e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
    audit({ ...base, ok: false, status: 0, ms: Date.now() - started, inTokens: 0, outTokens: 0, error: aborted ? e.name : String(e).slice(0, 300) });
    throw e;
  }
  const done = (usage: Usage, error = '') => audit({
    ...base, ok: res.ok && !error, status: res.status, ms: Date.now() - started,
    inTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    outTokens: usage.output_tokens ?? 0, error
  });

  const copy = res.clone();
  if (!res.ok) {
    void copy.text().then((t) => done({}, errorMessage(t)), () => done({}, 'HTTP ' + res.status));
  } else if (body.stream) {
    void readStreamUsage(copy).then((u) => done(u.usage, u.error), (e) => done({}, String(e).slice(0, 300)));
  } else {
    void copy.json().then((j: { usage?: Usage; stop_reason?: string }) => done(j.usage ?? {}, j.stop_reason === 'refusal' ? 'refusal' : ''), () => done({}));
  }
  return res;
}

/** Reads the usage out of a streamed answer: input tokens arrive in message_start, output tokens in message_delta. */
async function readStreamUsage(res: Response): Promise<{ usage: Usage; error: string }> {
  const usage: Usage = {};
  let error = '';
  if (!res.body) return { usage, error };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      let ev: { type?: string; message?: { usage?: Usage }; usage?: Usage; error?: { message?: string } };
      try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (ev.type === 'message_start' && ev.message?.usage) Object.assign(usage, ev.message.usage);
      else if (ev.type === 'message_delta' && ev.usage) Object.assign(usage, ev.usage);
      else if (ev.type === 'error') error = (ev.error?.message ?? 'stream error').slice(0, 300);
    }
  }
  return { usage, error };
}

/** Claude's error message from an error body ({"error":{"type","message"}}), or the start of the body. */
function errorMessage(text: string): string {
  try {
    const e = (JSON.parse(text) as { error?: { type?: string; message?: string } }).error;
    if (e?.message) return ((e.type ? e.type + ': ' : '') + e.message).slice(0, 300);
  } catch { /* not JSON */ }
  return text.slice(0, 300);
}
