import { execFile } from 'child_process';
import express from 'express';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { Controller } from 'controllers/Controller';
import { callLlm } from 'controllers/AiController';
import Server from 'Server';
import { PY_LIBRARY_DIR } from 'utils/dryRun';
import {
  cleanInlineSuggestion,
  splitAtCursor,
  suggestFromOllama,
  validateCompletionBody,
} from 'utils/codeCompletion';

// The codepad's two completion features, mirroring Note Mate:
//   POST /api/complete — the popup (Jedi static analysis, Python only)
//   POST /api/inline-suggest — the inline grey ghost (Ollama first,
//     Gemini fallback; Python and Java — the ghost is LLM text, so
//     Java costs nothing extra here)
//
// A suggestion must never break typing: any runner failure, a missing
// LLM config, a timeout or any other failure degrades to an empty
// list / {suggestion: ''} (logged) instead of an error status — and
// these keystroke-level calls are NOT written to the AI calls log
// (callLlm is called directly, without the assistant's logCall).

const COMPLETE_RUNNER = path.resolve(__dirname, '..', 'completeRunner.py');
const COMPLETE_TIMEOUT_MS = 10000;
const INLINE_SUGGEST_TIMEOUT_MS = 8000;

export interface JediCompletion {
  name: string;
  type: string;
  description: string;
}

// One Jedi run in a scratch temp dir. The runner always exits 0 and
// writes output.json; anything else (spawn failure, timeout, a bad
// output file) is an empty list. The tracer library rides on
// PYTHONPATH so `from algorithm_visualizer import ...` completes.
async function runJedi(code: string, line: number, column: number): Promise<JediCompletion[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'av-complete-'));
  try {
    await fs.writeFile(path.join(dir, 'input.json'), JSON.stringify({ code, line, column }), 'utf8');
    await new Promise<void>((resolve) => {
      execFile(process.env.PYTHON_BIN || 'python3',
        [COMPLETE_RUNNER, path.join(dir, 'input.json'), path.join(dir, 'output.json')],
        {
          timeout: COMPLETE_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          cwd: dir,
          env: { ...process.env, PYTHONPATH: PY_LIBRARY_DIR },
        },
        () => resolve());
    });
    const parsed = JSON.parse(await fs.readFile(path.join(dir, 'output.json'), 'utf8'));
    return Array.isArray(parsed.completions) ? parsed.completions : [];
  } catch (error) {
    console.error('complete runner failed:', String((error && (error as Error).message) || error).slice(0, 500));
    return [];
  } finally {
    await fs.remove(dir);
  }
}

export class CompletionController extends Controller {
  constructor(server: Server) {
    super(server);
    this.router.post('/complete', this.complete);
    this.router.post('/inline-suggest', this.inlineSuggest);
  }

  route = (router: express.Router): void => {
    router.use('/', this.router);
  };

  // POST /api/complete {language, code, line, column} →
  //   {completions: [{name, type, description}]} (Jedi's order, ≤50).
  // line is 1-based, column is 0-based chars-before-cursor on that line.
  complete = async (req: express.Request, res: express.Response) => {
    const validated = validateCompletionBody(req.body, ['python']);
    if ('error' in validated) {
      return res.status(400).json({ error: validated.error });
    }
    const completions = await runJedi(validated.code, validated.line, validated.column);
    return res.json({ completions });
  };

  // POST /api/inline-suggest {language, code, line, column} →
  //   {suggestion}: the rest of the current line after the cursor,
  //   for the editor's ghost text.
  inlineSuggest = async (req: express.Request, res: express.Response) => {
    const validated = validateCompletionBody(req.body, ['python', 'java']);
    if ('error' in validated) {
      return res.status(400).json({ error: validated.error });
    }
    const { code, line, column } = validated;
    const language = req.body.language as string;
    const { before, after, prefix } = splitAtCursor(code, line, column);

    // Local first: Ollama on the Mac host (fill-in-the-middle — the
    // ghost cursor has code on both sides). An empty cleaned
    // suggestion counts as no answer and falls through to Gemini too.
    const ollamaRaw = await suggestFromOllama(before, after);
    if (ollamaRaw !== null) {
      const suggestion = cleanInlineSuggestion(ollamaRaw, prefix);
      if (suggestion) return res.json({ suggestion });
    }

    const langName = language === 'java' ? 'Java' : 'Python';
    const prompt = `Complete the current line of ${langName} code. Return ONLY the text that continues the line after the cursor — no explanation, no markdown fences, no extra lines of code.\n\nCode before the cursor:\n\`\`\`${language}\n${before}\n\`\`\``;
    try {
      const { content } = await callLlm(
        [{ role: 'user', content: prompt }],
        null,
        { timeoutMs: INLINE_SUGGEST_TIMEOUT_MS, singleAttempt: true },
      );
      return res.json({ suggestion: cleanInlineSuggestion(content, prefix) });
    } catch (error) {
      console.error('inline-suggest failed:', String((error && (error as Error).message) || error).slice(0, 500));
      return res.json({ suggestion: '' });
    }
  };
}
