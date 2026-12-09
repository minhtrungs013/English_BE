/**
 * Lets the app's Claude-format AI calls run on OpenAI's Chat Completions API: the request (Claude Messages format) is
 * turned into a chat completion request, and the answer is turned back into Claude's format (JSON or the SSE stream).
 * So every feature keeps building Claude requests and reading Claude answers, whichever provider the model is on.
 */

type ClaudeBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: unknown };
interface ClaudeMessage { role: 'user' | 'assistant'; content: string | ClaudeBlock[] }
interface ClaudeTool { name: string; description?: string; input_schema: unknown }
type ToolChoice = { type: 'auto' | 'any' | 'none' } | { type: 'tool'; name: string };

interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

/** OpenAI's base URL; OPENAI_BASE_URL points it at a gateway with OpenAI's format (default: OpenAI's own API). */
export const openaiUrl = () => (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions';

/** Reasoning models (o1, o3, o4-mini, gpt-5…) take max_completion_tokens instead of max_tokens. */
const isReasoning = (model: string) => /^(o\d|gpt-5)/i.test(model);

const textOf = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text ?? '') : '')).join('') : '';

function toOpenAiMessages(system: unknown, messages: ClaudeMessage[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [];
  const sys = textOf(system);
  if (sys) out.push({ role: 'system', content: sys });
  for (const m of messages) {
    if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content }); continue; }
    const blocks = m.content ?? [];
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
      const calls = blocks.filter((b): b is Extract<ClaudeBlock, { type: 'tool_use' }> => b.type === 'tool_use')
        .map((b) => ({ id: b.id, type: 'function' as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      out.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // A user turn: tool results become "tool" messages (they must come right after the assistant's tool calls), text a user message.
    for (const b of blocks) if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: textOf(b.content) });
    const text = blocks.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('');
    if (text) out.push({ role: 'user', content: text });
  }
  return out;
}

function toOpenAiToolChoice(c: ToolChoice | undefined): unknown {
  if (!c) return undefined;
  if (c.type === 'tool') return { type: 'function', function: { name: c.name } };
  return c.type === 'any' ? 'required' : c.type;
}

/** A Claude Messages request body → a Chat Completions request body (same model name). */
export function toOpenAiRequest(body: Record<string, unknown>): Record<string, unknown> {
  const model = String(body.model ?? '');
  const tools = (body.tools as ClaudeTool[] | undefined)?.map((t) => ({ type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.input_schema } }));
  const req: Record<string, unknown> = { model, messages: toOpenAiMessages(body.system, (body.messages as ClaudeMessage[]) ?? []) };
  if (typeof body.max_tokens === 'number') req[isReasoning(model) ? 'max_completion_tokens' : 'max_tokens'] = body.max_tokens;
  if (typeof body.temperature === 'number' && !isReasoning(model)) req.temperature = body.temperature;
  if (tools?.length) { req.tools = tools; req.tool_choice = toOpenAiToolChoice(body.tool_choice as ToolChoice | undefined); }
  if (body.stream) { req.stream = true; req.stream_options = { include_usage: true }; }
  return req;
}

interface OpenAiUsage { prompt_tokens?: number; completion_tokens?: number }
interface OpenAiChoice {
  message?: { content?: string | null; refusal?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] };
  delta?: { content?: string | null };
  finish_reason?: string | null;
}

const STOP: Record<string, string> = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal' };
const usageOf = (u?: OpenAiUsage) => ({ input_tokens: u?.prompt_tokens ?? 0, output_tokens: u?.completion_tokens ?? 0 });

function parseArgs(s: string): unknown {
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

/** A Chat Completions answer (JSON) → Claude's message JSON. */
function toClaudeMessage(j: { id?: string; model?: string; choices?: OpenAiChoice[]; usage?: OpenAiUsage }): Record<string, unknown> {
  const c = j.choices?.[0];
  const content: ClaudeBlock[] = [];
  const text = c?.message?.content ?? '';
  if (text) content.push({ type: 'text', text });
  for (const t of c?.message?.tool_calls ?? []) content.push({ type: 'tool_use', id: t.id, name: t.function.name, input: parseArgs(t.function.arguments) });
  const refused = !!c?.message?.refusal && !text;
  return {
    id: j.id ?? '', type: 'message', role: 'assistant', model: j.model ?? '', content,
    stop_reason: refused ? 'refusal' : STOP[c?.finish_reason ?? ''] ?? 'end_turn', usage: usageOf(j.usage)
  };
}

const sse = (ev: Record<string, unknown>) => 'event: ' + String(ev.type) + '\ndata: ' + JSON.stringify(ev) + '\n\n';

/** A Chat Completions SSE stream → Claude's SSE stream (text only: the app streams answers, not tool calls). */
function toClaudeStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const reader = body.getReader();
  let buf = '';
  let stop = 'end_turn';
  let usage: OpenAiUsage | undefined;
  return new ReadableStream<Uint8Array>({
    start(ctl) {
      ctl.enqueue(enc.encode(sse({ type: 'message_start', message: { type: 'message', role: 'assistant', content: [], usage: { input_tokens: 0, output_tokens: 0 } } })));
      ctl.enqueue(enc.encode(sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })));
    },
    async pull(ctl) {
      const { value, done } = await reader.read();
      if (done) {
        ctl.enqueue(enc.encode(sse({ type: 'content_block_stop', index: 0 })));
        ctl.enqueue(enc.encode(sse({ type: 'message_delta', delta: { stop_reason: stop }, usage: usageOf(usage) })));
        ctl.enqueue(enc.encode(sse({ type: 'message_stop' })));
        ctl.close();
        return;
      }
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const data = line.startsWith('data:') ? line.slice(5).trim() : '';
        if (!data || data === '[DONE]') continue;
        let j: { choices?: OpenAiChoice[]; usage?: OpenAiUsage; error?: { message?: string } };
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) { ctl.enqueue(enc.encode(sse({ type: 'error', error: { type: 'api_error', message: j.error.message ?? 'stream error' } }))); continue; }
        if (j.usage) usage = j.usage;
        const c = j.choices?.[0];
        if (c?.finish_reason) stop = STOP[c.finish_reason] ?? 'end_turn';
        const t = c?.delta?.content;
        if (t) ctl.enqueue(enc.encode(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })));
      }
    },
    cancel(reason) { return reader.cancel(reason); }
  });
}

/** OpenAI's answer → a Response in Claude's format. Errors keep their status; OpenAI's error body ({error:{message,type}}) already reads like Claude's. */
export async function toClaudeResponse(res: Response, stream: boolean): Promise<Response> {
  if (!res.ok) return res;
  if (stream && res.body) {
    return new Response(toClaudeStream(res.body), { status: res.status, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  }
  const j = (await res.json()) as Parameters<typeof toClaudeMessage>[0];
  return new Response(JSON.stringify(toClaudeMessage(j)), { status: res.status, headers: { 'content-type': 'application/json' } });
}
