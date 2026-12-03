import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import axios from 'axios';
import express from 'express';
import { CompletionController } from 'controllers/CompletionController';
import { cleanInlineSuggestion } from 'utils/codeCompletion';

// End-to-end tests for the codepad's two completion endpoints, with
// Ollama and the LLM endpoint both stubbed (Ollama is not installed
// on this VM). The controller is mounted on a bare express app —
// no database, no hierarchy — so these run in seconds.
//
//   NODE_PATH=src TS_NODE_TRANSPILE_ONLY=true \
//     node --test --require ts-node/register tests/codeCompletion.test.ts

const GEMINI_CONTENT = 'x = torch.gemini()';

let ollamaBehavior: 'ok' | 'empty' | 'bad' | 'hang' = 'ok';
let ollamaLastBody: any = null;
let ollamaRequests = 0;

const ollamaServer = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    ollamaRequests += 1;
    try { ollamaLastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { ollamaLastBody = null; }
    if (ollamaBehavior === 'hang') return; // never answers
    if (ollamaBehavior === 'bad') { res.writeHead(500); res.end('boom'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ response: ollamaBehavior === 'empty' ? '' : '.ollama()' }));
  });
});

let llmRequests = 0;
const llmServer = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    llmRequests += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: GEMINI_CONTENT } }] }));
  });
});

const app = express();
app.use(express.json({ limit: '10mb' }));
const apiRouter = express.Router();
new CompletionController({} as any).route(apiRouter);
app.use('/api', apiRouter);

let baseUrl = '';
let ollamaUrl = '';
let llmUrl = '';
let appServer: http.Server | null = null;

test.before(async () => {
  await new Promise<void>((resolve) => ollamaServer.listen(0, '127.0.0.1', () => resolve()));
  await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', () => resolve()));
  await new Promise<void>((resolve) => {
    appServer = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${((appServer as http.Server).address() as any).port}`;
      resolve();
    });
  });
  ollamaUrl = `http://127.0.0.1:${(ollamaServer.address() as any).port}`;
  llmUrl = `http://127.0.0.1:${(llmServer.address() as any).port}`;
  process.env.LLM_BASE_URL = llmUrl;
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_MODEL = 'test-model';
  delete process.env.LLM_MODEL_FALLBACK;
});

test.after(async () => {
  await new Promise<void>((resolve) => ollamaServer.close(() => resolve()));
  await new Promise<void>((resolve) => llmServer.close(() => resolve()));
  if (appServer) await new Promise<void>((resolve) => (appServer as http.Server).close(() => resolve()));
});

test.beforeEach(() => {
  // Known-good defaults; individual tests override what they need.
  ollamaBehavior = 'ok';
  ollamaLastBody = null;
  ollamaRequests = 0;
  llmRequests = 0;
  process.env.OLLAMA_HOST = ollamaUrl;
  process.env.OLLAMA_MODEL = 'qwen2.5-coder:1.5b-base';
  process.env.LLM_BASE_URL = llmUrl;
  delete process.env.INLINE_SUGGEST_OLLAMA_TIMEOUT_MS;
  delete process.env.PYTHON_BIN;
});

async function post(path: string, body: any) {
  return axios.post(`${baseUrl}${path}`, body, { validateStatus: () => true });
}

test('complete: validation rejects a non-python language, empty code, and out-of-range positions', async () => {
  assert.equal((await post('/api/complete', { language: 'java', code: 'x', line: 1, column: 1 })).status, 400);
  assert.equal((await post('/api/complete', { language: 'python', code: '   ', line: 1, column: 0 })).status, 400);
  assert.equal((await post('/api/complete', { language: 'python', code: 'x = 1', line: 2, column: 0 })).status, 400);
  assert.equal((await post('/api/complete', { language: 'python', code: 'x = 1', line: 1, column: 99 })).status, 400);
});

test('complete: real Jedi completions for stdlib names', async () => {
  const res = await post('/api/complete', { language: 'python', code: 'import json\nx = json.', line: 2, column: 9 });
  assert.equal(res.status, 200);
  const names = (res.data.completions as any[]).map((c: any) => c.name);
  assert.ok(names.indexOf('dumps') !== -1, `dumps missing from ${names.join(',')}`);
  assert.ok(names.indexOf('loads') !== -1);
  const res2 = await post('/api/complete', { language: 'python', code: 'import os\nos.pa', line: 2, column: 5 });
  const names2 = (res2.data.completions as any[]).map((c: any) => c.name);
  assert.ok(names2.indexOf('path') !== -1, `path missing from ${names2.join(',')}`);
});

test('complete: the tracer library resolves via PYTHONPATH', async () => {
  const res = await post('/api/complete', { language: 'python', code: 'from algorithm_visualizer import Arr', line: 1, column: 36 });
  assert.equal(res.status, 200);
  const names = (res.data.completions as any[]).map((c: any) => c.name);
  assert.ok(names.indexOf('Array1DTracer') !== -1, `Array1DTracer missing from ${names.join(',')}`);
});

test('complete: a broken runner degrades to an empty list, not an error', async () => {
  process.env.PYTHON_BIN = '/bin/false';
  const res = await post('/api/complete', { language: 'python', code: 'import json\nx = json.', line: 2, column: 9 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.completions, []);
});

test('inline-suggest: validation rejects other languages and empty code', async () => {
  assert.equal((await post('/api/inline-suggest', { language: 'javascript', code: 'x', line: 1, column: 1 })).status, 400);
  assert.equal((await post('/api/inline-suggest', { language: 'python', code: '', line: 1, column: 0 })).status, 400);
});

test('inline-suggest: Ollama wins, with the exact FIM prompt', async () => {
  const code = 'import torch\nx = torch\ny = 2';
  const res = await post('/api/inline-suggest', { language: 'python', code, line: 2, column: 9 });
  assert.equal(res.status, 200);
  assert.equal(res.data.suggestion, '.ollama()');
  assert.equal(ollamaRequests, 1);
  assert.equal(llmRequests, 0, 'Gemini must not be called when Ollama answers');
  assert.equal(ollamaLastBody.model, 'qwen2.5-coder:1.5b-base');
  assert.equal(ollamaLastBody.stream, false);
  assert.equal(ollamaLastBody.raw, true);
  assert.equal(ollamaLastBody.prompt, '<|fim_prefix|>import torch\nx = torch<|fim_suffix|>\ny = 2<|fim_middle|>');
});

test('inline-suggest: Ollama down falls back to Gemini', async () => {
  process.env.OLLAMA_HOST = 'http://127.0.0.1:1';
  const res = await post('/api/inline-suggest', { language: 'python', code: 'import torch\nx = torch', line: 2, column: 9 });
  assert.equal(res.status, 200);
  assert.equal(res.data.suggestion, '.gemini()');
  assert.equal(llmRequests, 1);
});

test('inline-suggest: empty or failed Ollama falls back to Gemini', async () => {
  ollamaBehavior = 'empty';
  const res = await post('/api/inline-suggest', { language: 'python', code: 'import torch\nx = torch', line: 2, column: 9 });
  assert.equal(res.data.suggestion, '.gemini()');
  ollamaBehavior = 'bad';
  const res2 = await post('/api/inline-suggest', { language: 'python', code: 'import torch\nx = torch', line: 2, column: 9 });
  assert.equal(res2.data.suggestion, '.gemini()');
});

test('inline-suggest: a hanging Ollama times out and falls back to Gemini', async () => {
  ollamaBehavior = 'hang';
  process.env.INLINE_SUGGEST_OLLAMA_TIMEOUT_MS = '50';
  const res = await post('/api/inline-suggest', { language: 'python', code: 'import torch\nx = torch', line: 2, column: 9 });
  assert.equal(res.status, 200);
  assert.equal(res.data.suggestion, '.gemini()');
});

test('inline-suggest: both engines down degrades to an empty suggestion, not an error', async () => {
  process.env.OLLAMA_HOST = 'http://127.0.0.1:1';
  process.env.LLM_BASE_URL = 'http://127.0.0.1:1';
  const res = await post('/api/inline-suggest', { language: 'python', code: 'import torch\nx = torch', line: 2, column: 9 });
  assert.equal(res.status, 200);
  assert.equal(res.data.suggestion, '');
});

test('inline-suggest: Java is served by the ghost path too', async () => {
  const res = await post('/api/inline-suggest', { language: 'java', code: 'public class Main {\n  void f() {\n    System.out.', line: 3, column: 15 });
  assert.equal(res.status, 200);
  assert.equal(res.data.suggestion, '.ollama()');
});

test('cleanInlineSuggestion: fences stripped, echoed prefix removed', () => {
  assert.equal(cleanInlineSuggestion('```python\n.zeros(3, 4)\n```', 'x = torch'), '.zeros(3, 4)');
  assert.equal(cleanInlineSuggestion('x = torch.zeros(3, 4)', 'x = torch'), '.zeros(3, 4)');
  assert.equal(cleanInlineSuggestion('', 'x'), '');
  assert.equal(cleanInlineSuggestion('   \n', 'x'), '');
});
