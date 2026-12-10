import type { ConfigService } from '@nestjs/config';
import { audit } from './audit';
import { toClaudeResponse, toOpenAiRequest } from './openai-compat';

/**
 * Four ways to reach the AI, picked with AI_ROUTE (read at call time, so a restart with a new value switches them):
 *   openai          OpenAI directly        https://api.openai.com/v1/chat/completions   OPENAI_API_KEY      OPENAI_MODEL
 *   claude          Anthropic directly     https://api.anthropic.com/v1/messages        ANTHROPIC_API_KEY   CLAUDE_MODEL
 *   gateway-openai  a gateway, OpenAI API  {GATEWAY_BASE_URL}/v1/chat/completions       GATEWAY_OPENAI_KEY  GATEWAY_OPENAI_MODEL
 *   gateway-claude  a gateway, Claude API  {GATEWAY_BASE_URL}/v1/messages               GATEWAY_CLAUDE_KEY  GATEWAY_CLAUDE_MODEL
 * Each route has its own key and model, so only AI_ROUTE changes. The direct routes always use the official addresses.
 * Without AI_ROUTE the older setup applies (the model name picks the API; ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN,
 * OPENAI_BASE_URL), so a server that hasn't set AI_ROUTE works as before.
 */
export const AI_ROUTES = ['openai', 'claude', 'gateway-openai', 'gateway-claude'] as const;
export type AiRoute = (typeof AI_ROUTES)[number];
export type AiProvider = 'anthropic' | 'openai';

/** Where one AI call goes. model: the route's model (it replaces the caller's); undefined in the older setup. */
interface Target { route: AiRoute | 'legacy'; format: AiProvider; url: string; key?: string; bearer: boolean; model?: string }

const env = (k: string) => (process.env[k] ?? '').trim();
const gatewayBase = () => (env('GATEWAY_BASE_URL') || 'https://gpt.teamsoclo.site').replace(/\/+$/, '').replace(/\/v1$/, '');

/** The route set in AI_ROUTE, or null when it's empty or not one of the four. */
export function aiRoute(): AiRoute | null {
  const r = env('AI_ROUTE').toLowerCase();
  return (AI_ROUTES as readonly string[]).includes(r) ? (r as AiRoute) : null;
}

function routeTarget(route: AiRoute): Target {
  const key = (k: string) => env(k) || undefined;
  switch (route) {
    case 'openai': return { route, format: 'openai', url: 'https://api.openai.com/v1/chat/completions', key: key('OPENAI_API_KEY'), bearer: true, model: env('OPENAI_MODEL') || 'gpt-4o-mini' };
    case 'claude': return { route, format: 'anthropic', url: 'https://api.anthropic.com/v1/messages', key: key('ANTHROPIC_API_KEY'), bearer: false, model: env('CLAUDE_MODEL') || 'claude-haiku-4-5' };
    case 'gateway-openai': return { route, format: 'openai', url: gatewayBase() + '/v1/chat/completions', key: key('GATEWAY_OPENAI_KEY'), bearer: true, model: env('GATEWAY_OPENAI_MODEL') || 'gpt-5.6-luna' };
    case 'gateway-claude': return { route, format: 'anthropic', url: gatewayBase() + '/v1/messages', key: key('GATEWAY_CLAUDE_KEY'), bearer: true, model: env('GATEWAY_CLAUDE_MODEL') || 'claude-haiku-4-5' };
  }
}

/* ---------- the older setup (no AI_ROUTE) ---------- */

/**
 * Which API a model runs on: OpenAI for gpt-… / chatgpt-… / o1, o3, o4-mini…, Claude for the rest.
 * AI_PROVIDER=openai|anthropic overrides it (for a gateway whose model names don't tell).
 */
export function aiProvider(model: string): AiProvider {
  const forced = env('AI_PROVIDER').toLowerCase();
  if (forced === 'openai' || forced === 'anthropic') return forced;
  return /^(gpt-|chatgpt-|o\d)/i.test(model.trim()) ? 'openai' : 'anthropic';
}

function legacyTarget(model: string): Target {
  if (aiProvider(model) === 'openai') {
    return { route: 'legacy', format: 'openai', url: (env('OPENAI_BASE_URL') || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions', key: env('OPENAI_API_KEY') || undefined, bearer: true };
  }
  // ANTHROPIC_AUTH_TOKEN (a gateway token, sent as Bearer) wins over ANTHROPIC_API_KEY (sent as x-api-key).
  const token = env('ANTHROPIC_AUTH_TOKEN');
  return { route: 'legacy', format: 'anthropic', url: (env('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com').replace(/\/+$/, '') + '/v1/messages', key: token || env('ANTHROPIC_API_KEY') || undefined, bearer: !!token };
}

/** The model most features use in the older setup (the same default they fall back to). */
const mainModel = () => env('ANTHROPIC_MODEL') || 'claude-haiku-4-5';

/** Where a call for this model goes. */
const targetFor = (model: string): Target => {
  const r = aiRoute();
  return r ? routeTarget(r) : legacyTarget(model);
};

/**
 * Called once at start-up, after .env is loaded. The features read their model as ANTHROPIC_MODEL: it's set to the
 * route's model (or to AI_MODEL in the older setup), so everything that reads it agrees. Logs the route in use.
 */
export function applyAiModel(): void {
  const r = aiRoute();
  if (r) process.env.ANTHROPIC_MODEL = routeTarget(r).model!;
  else if (env('AI_MODEL')) process.env.ANTHROPIC_MODEL = env('AI_MODEL');
  for (const line of describeAi()) console.log('[AI] ' + line);
}

/** What the AI setup is, for the start-up log: the route, address and model, and what's missing. */
export function describeAi(): string[] {
  const raw = env('AI_ROUTE');
  const r = aiRoute();
  const t = targetFor(mainModel());
  const out = [(r ? 'route ' + r : 'no AI_ROUTE (older setup)') + ' → ' + t.url + ', model ' + (t.model ?? mainModel())];
  if (raw && !r) out.push('WARNING: AI_ROUTE="' + raw + '" is not one of ' + AI_ROUTES.join(', ') + '; using the older setup.');
  if (!t.key) out.push('WARNING: no key for this route, so AI is off.');
  if (r && env('CHAT_MODEL')) out.push('CHAT_MODEL is ignored while AI_ROUTE is set (the chatbot uses the route model).');
  return out;
}

/** The key for the AI in use (AI_ROUTE's, or the older setup's). Empty when AI isn't set up. */
export function aiKey(_config?: ConfigService): string | undefined {
  return targetFor(mainModel()).key;
}

/** Sends a Claude-format request; an OpenAI route converts it to Chat Completions and the answer back to Claude's format. */
async function send(t: Target, key: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  const k = t.key ?? key;
  if (t.format === 'openai') {
    const res = await fetch(t.url, {
      method: 'POST',
      signal,
      headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
      body: JSON.stringify(toOpenAiRequest(body))
    });
    return toClaudeResponse(res, !!body.stream);
  }
  return fetch(t.url, {
    method: 'POST',
    signal,
    headers: { ...(t.bearer ? { authorization: `Bearer ${k}` } : { 'x-api-key': k }), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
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
 * Calls the AI like fetch() with a Claude Messages request (sent as it is to a Claude API, or converted to OpenAI's Chat
 * Completions and the answer converted back, by the route above) and writes an audit entry for the call: the action, model, status, time and tokens.
 * `body` is the request body (it's sent as JSON). For streamed calls the tokens are read from a copy of the stream,
 * so the caller reads the response exactly as before.
 */
export async function claudeFetch(
  action: string,
  key: string,
  body: Record<string, unknown>,
  opts: { signal?: AbortSignal; detail?: string; shared?: boolean } = {}
): Promise<Response> {
  const started = Date.now();
  const t = targetFor(typeof body.model === 'string' ? body.model : '');
  // With AI_ROUTE the route's model is used, whatever the feature asked for.
  const sent = t.model ? { ...body, model: t.model } : body;
  const model = typeof sent.model === 'string' ? sent.model : '';
  const detail = (opts.detail ?? '').slice(0, 120);
  // shared: content every learner reuses (e.g. translation sentences): the app pays, not the user's daily AI tokens.
  const base = { kind: 'ai', action, model, detail, ...(opts.shared ? { userId: '' } : {}) };
  let res: Response;
  try {
    res = await send(t, key, sent, aiSignal(opts.signal));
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
