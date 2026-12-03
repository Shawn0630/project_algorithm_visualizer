// Shared helpers for the codepad's two completion features (see
// controllers/CompletionController): the Jedi popup
// (POST /api/complete) and the inline ghost
// (POST /api/inline-suggest, Ollama first, Gemini fallback).
// Keystroke-level calls must never break typing, so every helper
// degrades to an empty answer instead of throwing.

import axios from 'axios';

export const MAX_CODE_BYTES = 200 * 1024;

// Ollama on the Mac host, reached from the container via
// host.docker.internal on Docker Desktop for Mac. Read at request
// time (not module load) so tests can override them.
export const OLLAMA_DEFAULT_HOST = 'http://host.docker.internal:11434';
export const OLLAMA_DEFAULT_MODEL = 'qwen2.5-coder:1.5b-base';
export const INLINE_SUGGEST_OLLAMA_TIMEOUT_MS_DEFAULT = 2000;

export function ollamaTimeoutMs(): number {
  const n = Number(process.env.INLINE_SUGGEST_OLLAMA_TIMEOUT_MS);
  return isFinite(n) && n > 0 ? n : INLINE_SUGGEST_OLLAMA_TIMEOUT_MS_DEFAULT;
}

// One Ollama fill-in-the-middle call: the middle text the base model
// generates, or null when anything fails (timeout, network error,
// non-200, malformed body). Never throws — the caller falls back to
// Gemini.
export async function suggestFromOllama(before: string, after: string): Promise<string | null> {
  const host = (process.env.OLLAMA_HOST || OLLAMA_DEFAULT_HOST).replace(/\/$/, '');
  const model = process.env.OLLAMA_MODEL || OLLAMA_DEFAULT_MODEL;
  const prompt = `<|fim_prefix|>${before}<|fim_suffix|>${after}<|fim_middle|>`;
  const cancel = axios.CancelToken.source();
  const timer = setTimeout(() => cancel.cancel('ollama timeout'), ollamaTimeoutMs());
  try {
    const res = await axios.post(`${host}/api/generate`, {
      model,
      prompt,
      stream: false,
      raw: true,
      options: { temperature: 0, num_predict: 40, stop: ['\n'] },
    }, {
      headers: { 'Content-Type': 'application/json' },
      timeout: ollamaTimeoutMs(),
      cancelToken: cancel.token,
    });
    const data = res && res.data;
    return data && typeof data.response === 'string' ? data.response : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// First line of the model's reply, fences stripped; the already-typed
// line prefix removed when the model echoed the whole line.
export function cleanInlineSuggestion(raw: any, prefix: string): string {
  const lines = String(raw === undefined || raw === null ? '' : raw).split('\n');
  const first = (lines.find((l: string) => l.trim() && !l.trim().startsWith('```')) || '').replace(/\s+$/, '');
  if (!first) return '';
  if (prefix && first.startsWith(prefix)) return first.slice(prefix.length).replace(/\s+$/, '');
  return first;
}

export type CompletionRequest = { code: string, line: number, column: number };

// Shared request validation for both endpoints. The popup is Python
// only (Jedi); the ghost is LLM text, so it also serves Java.
export function validateCompletionBody(body: any, languages: string[]): CompletionRequest | { error: string } {
  const language = body && body.language;
  const code = body && body.code;
  const line = body && body.line;
  const column = body && body.column;
  if (typeof language !== 'string' || languages.indexOf(language) === -1) {
    return { error: `language must be ${languages.join(' or ')}` };
  }
  if (typeof code !== 'string' || !code.trim()) {
    return { error: 'code must be a non-empty string' };
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    return { error: `code exceeds the ${MAX_CODE_BYTES / 1024}KB limit` };
  }
  const lines = code.split('\n');
  if (!Number.isInteger(line) || line < 1 || line > lines.length) {
    return { error: 'line must be a 1-based line in code' };
  }
  if (!Number.isInteger(column) || column < 0 || column > lines[line - 1].length) {
    return { error: 'column must be within its line' };
  }
  return { code, line, column };
}

// Split the code at the cursor: the FIM before/after for the ghost,
// plus the already-typed line prefix (for echo stripping). The
// suffix is the rest of the line + following lines, capped.
export function splitAtCursor(code: string, line: number, column: number): { before: string, after: string, prefix: string } {
  const lines = code.split('\n');
  const prefix = lines[line - 1].slice(0, column);
  const before = lines.slice(0, line - 1).join('\n') + (line > 1 ? '\n' : '') + prefix;
  const restOfLine = lines[line - 1].slice(column);
  const following = lines.slice(line).join('\n');
  const after = (restOfLine + (following ? `\n${following}` : '')).slice(0, 500);
  return { before, after, prefix };
}
