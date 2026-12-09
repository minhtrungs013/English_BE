import type { ConfigService } from '@nestjs/config';
import { audit } from './audit';

/**
 * OpenAI's API, used only for speech to text (the rest of the AI is Claude, see claude.ts).
 * OPENAI_BASE_URL points it at a gateway that serves OpenAI's format, e.g. https://gpt.teamsoclo.site/v1
 * (default: OpenAI's own API). Read at call time: ConfigModule loads .env into process.env at start-up.
 */
const baseUrl = () => (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');

/** The key for OpenAI (sent as "Authorization: Bearer"), or undefined when speech to text isn't set up. */
export function openaiKey(config: ConfigService): string | undefined {
  return config.get<string>('OPENAI_API_KEY') || undefined;
}

export function transcribeModel(config: ConfigService): string {
  return config.get<string>('OPENAI_TRANSCRIBE_MODEL') || 'gpt-4o-mini-transcribe';
}

export interface AudioFile { buffer: Buffer; mimetype: string; originalname: string }

/** whisper-1 bills by duration; the gpt-4o transcribe models also return tokens. */
interface TranscribeBody { text?: string; usage?: { input_tokens?: number; output_tokens?: number; seconds?: number }; error?: { message?: string } }

/**
 * Sends a recording to /audio/transcriptions and returns the text (English). Writes an audit entry for the call.
 * Throws on a network error or when the provider answers with an error.
 */
export async function openaiTranscribe(
  key: string,
  model: string,
  file: AudioFile,
  opts: { signal?: AbortSignal; detail?: string; prompt?: string } = {}
): Promise<string> {
  const started = Date.now();
  const base = { kind: 'ai', action: 'speech', model, detail: (opts.detail ?? '').slice(0, 120) };
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(file.buffer)], { type: file.mimetype || 'audio/webm' }), file.originalname || 'speech.webm');
  form.append('model', model);
  form.append('language', 'en');
  form.append('response_format', 'json');
  if (opts.prompt) form.append('prompt', opts.prompt.slice(0, 500));

  let res: Response;
  try {
    res = await fetch(baseUrl() + '/audio/transcriptions', { method: 'POST', signal: opts.signal, headers: { authorization: `Bearer ${key}` }, body: form });
  } catch (e) {
    const aborted = e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
    audit({ ...base, ok: false, status: 0, ms: Date.now() - started, inTokens: 0, outTokens: 0, error: aborted ? e.name : String(e).slice(0, 300) });
    throw e;
  }
  const raw = await res.text();
  let body: TranscribeBody = {};
  try { body = JSON.parse(raw) as TranscribeBody; } catch { /* not JSON: an error page */ }
  const error = res.ok ? '' : (body.error?.message ?? raw).slice(0, 300) || 'HTTP ' + res.status;
  audit({
    ...base, ok: res.ok, status: res.status, ms: Date.now() - started,
    inTokens: body.usage?.input_tokens ?? 0, outTokens: body.usage?.output_tokens ?? 0, error
  });
  if (!res.ok) throw new Error('status ' + res.status + (error ? ': ' + error : ''));
  return (body.text ?? '').trim();
}
