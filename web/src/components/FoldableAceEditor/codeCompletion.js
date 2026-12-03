import 'brace';
import 'brace/ext/language_tools';

// Codepad completion for the Ace editor (react-ace + brace 0.11.1),
// mirroring Note Mate's two features:
//
//   1. Popup completion (Python only, Jedi on the server): '.' typed
//      after an identifier, or Ctrl+Space, opens Ace's own
//      autocomplete popup backed by POST /api/complete. Typing
//      filters the fetched list (Ace does this natively); a new '.'
//      re-requests; Tab/Enter accept, Esc closes.
//   2. Inline ghost completion (Python + Java — the ghost is LLM
//      text, so Java costs nothing extra): after 600ms idle at the
//      end of a line, POST /api/inline-suggest (Ollama first, Gemini
//      fallback) and the rest of the line renders as dim grey text
//      in an overlay div positioned at the cursor. Tab accepts it,
//      Esc dismisses it, any edit / caret move / blur drops it. The
//      ghost is view-only — nothing is written until Tab accepts.
//
// Ace has no built-in ghost text in this version, so the ghost is a
// plain overlay div; the popup is Ace's native completer, so its
// keyboard handling (Tab/Enter accept, arrows, Esc, click) comes
// free. Tab indentation is Ace's own soft-tab indent (useSoftTabs +
// tabSize 4) — the pad used to insert a hard tab.

const COMPLETE_DEBOUNCE_MS = 150;
const GHOST_DEBOUNCE_MS = 600;
const MAX_CODE_BYTES = 200 * 1024;
const GHOST_COLOR = '#9a9a9a';

const POPUP_LANGS = ['py'];
const GHOST_LANGS = ['py', 'java'];
// The server validates language as 'python' | 'java'; the pad's file
// extension is 'py', so the ghost request maps it (the popup sends the
// literal 'python' already).
const GHOST_LANGUAGE = { py: 'python', java: 'java' };

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });
}

// The Jedi completer behind Ace's popup: one request per popup open,
// Ace filters the list while the user types. Jedi's order is kept
// via descending scores.
const jediCompleter = {
  getCompletions(editor, session, pos, prefix, callback) {
    const code = session.getValue();
    if (!code || code.length > MAX_CODE_BYTES) {
      callback(null, []);
      return;
    }
    postJson('/api/complete', {
      language: 'python',
      code,
      line: pos.row + 1,
      column: pos.column,
    }).then((data) => {
      const items = Array.isArray(data && data.completions) ? data.completions : [];
      callback(null, items.map((item, i) => ({
        caption: item.name,
        value: item.name,
        meta: item.type || '',
        docHTML: item.description || undefined,
        score: 1000 - i,
      })));
    }).catch(() => callback(null, [])); // a suggestion never breaks typing
  },
};

export function setupCodeCompletion(editor, getExt) {
  // The startAutocomplete command (Ctrl+Space) only exists once basic
  // autocompletion is on; the global completer list also gains the
  // snippet/text/keyword completers, which we replace with Jedi only.
  editor.setOption('enableBasicAutocompletion', true);
  editor.setOption('enableLiveAutocompletion', false);
  editor.setOption('useSoftTabs', true);
  editor.setOption('tabSize', 4);
  editor.completers = [jediCompleter];

  let completeTimer = null;
  let ghostTimer = null;
  let ghostSeq = 0;
  let ghostSuppressNext = false;
  let ghost = null; // {text, row, column, before}
  let ghostEl = null;

  const popupOpen = () => !!(editor.completer && editor.completer.activated);
  const ext = () => getExt() || '';

  // ---------- ghost overlay ----------
  function ensureGhostEl() {
    if (ghostEl) return ghostEl;
    const el = document.createElement('div');
    el.className = 'av-ghost';
    el.style.position = 'absolute';
    el.style.pointerEvents = 'none';
    el.style.whiteSpace = 'pre';
    el.style.color = GHOST_COLOR;
    // Above Ace's scrollbars (z-index 6), which live on the editor's
    // bottom strip and would otherwise cover a ghost on the last visible
    // line; far below the autocomplete popup (200000).
    el.style.zIndex = '7';
    const cs = window.getComputedStyle(editor.container);
    el.style.fontFamily = cs.fontFamily;
    el.style.fontSize = cs.fontSize;
    el.style.lineHeight = `${editor.renderer.lineHeight}px`;
    editor.container.appendChild(el);
    ghostEl = el;
    return el;
  }

  function positionGhost() {
    if (!ghost || !ghostEl) return;
    const pos = editor.getCursorPosition();
    const coords = editor.renderer.textToScreenCoordinates(pos.row, pos.column);
    const rect = editor.container.getBoundingClientRect();
    ghostEl.style.left = `${coords.pageX - rect.left}px`;
    ghostEl.style.top = `${coords.pageY - rect.top}px`;
  }

  function showGhost(text, row, column, before) {
    ghost = { text, row, column, before };
    const el = ensureGhostEl();
    el.textContent = text;
    positionGhost();
  }

  function clearGhost() {
    if (ghostTimer) { clearTimeout(ghostTimer); ghostTimer = null; }
    ghostSeq += 1;
    ghost = null;
    if (ghostEl) ghostEl.textContent = '';
  }

  function ghostValid() {
    if (!ghost) return false;
    const pos = editor.getCursorPosition();
    if (pos.row !== ghost.row || pos.column !== ghost.column) { ghost = null; return false; }
    const session = editor.getSession();
    if (session.getValue().slice(0, session.getDocument().positionToIndex(pos)) !== ghost.before) {
      // Cheap exact check: the text before the cursor must be unchanged.
      ghost = null;
      return false;
    }
    return true;
  }

  function acceptGhost() {
    if (!ghostValid()) return false;
    const text = ghost.text;
    const row = ghost.row;
    const column = ghost.column;
    ghost = null;
    if (ghostEl) ghostEl.textContent = '';
    if (ghostTimer) { clearTimeout(ghostTimer); ghostTimer = null; }
    ghostSeq += 1; // cancel any in-flight request
    ghostSuppressNext = true; // the insert's change event must not re-request
    // Raw document insert, not editor.insert: the editor's behaviour
    // transforms (auto-closing brackets) must not rewrite the text.
    // The ghost is first-line only, so the cursor lands on the same row.
    const end = editor.getSession().insert({ row, column }, text);
    editor.moveCursorTo(end.row, end.column);
    return true;
  }

  function scheduleGhost() {
    if (ghostTimer) clearTimeout(ghostTimer);
    ghostTimer = setTimeout(() => { ghostTimer = null; requestGhost(); }, GHOST_DEBOUNCE_MS);
  }

  async function requestGhost() {
    const mySeq = ++ghostSeq;
    if (!editor.isFocused()) return;
    if (GHOST_LANGS.indexOf(ext()) === -1) return;
    const session = editor.getSession();
    const pos = editor.getCursorPosition();
    if (editor.getSelection().isEmpty() === false) return;
    const line = session.getLine(pos.row);
    if (pos.column !== line.length) return; // only at end of line
    if (popupOpen()) return;
    if (ghostValid()) return;
    const code = session.getValue();
    if (!code || code.length > MAX_CODE_BYTES) return;
    let data;
    try {
      data = await postJson('/api/inline-suggest', {
        language: GHOST_LANGUAGE[ext()],
        code,
        line: pos.row + 1,
        column: pos.column,
      });
    } catch {
      return; // a suggestion never breaks typing
    }
    if (mySeq !== ghostSeq) return; // superseded or cancelled meanwhile
    if (!editor.isFocused() || popupOpen()) return;
    const now = editor.getCursorPosition();
    if (now.row !== pos.row || now.column !== pos.column) return; // caret moved on
    const text = data && typeof data.suggestion === 'string' ? data.suggestion : '';
    if (!text) return;
    const before = code.slice(0, session.getDocument().positionToIndex(pos));
    showGhost(text, pos.row, pos.column, before);
  }

  // ---------- popup trigger ----------
  function scheduleComplete() {
    if (completeTimer) clearTimeout(completeTimer);
    completeTimer = setTimeout(() => {
      completeTimer = null;
      if (POPUP_LANGS.indexOf(ext()) !== -1 && editor.isFocused() && !popupOpen()) {
        editor.execCommand('startAutocomplete');
      }
    }, COMPLETE_DEBOUNCE_MS);
  }

  // ---------- editor events ----------
  function onChange(delta) {
    // A ghost is stale the moment the document changes.
    if (ghost) clearGhost();
    if (ghostTimer) { clearTimeout(ghostTimer); ghostTimer = null; }
    ghostSeq += 1;
    if (ghostSuppressNext) { ghostSuppressNext = false; return; }
    // Re-arm the ghost idle timer on every edit.
    scheduleGhost();
    // A '.' typed after an identifier / subscript / call opens the
    // popup (150ms debounce). Single-char inserts only: programmatic
    // setValue (file switch, AI proposal) replaces the whole document
    // and must not trigger anything.
    if (!editor.isFocused()) return;
    if (POPUP_LANGS.indexOf(ext()) === -1) return;
    if (!delta || delta.action !== 'insert' || !delta.lines || delta.lines.length !== 1
      || delta.lines[0] !== '.') return;
    const lineText = editor.getSession().getLine(delta.start.row);
    const beforeDot = lineText.charAt(delta.start.column - 1);
    if (!/[A-Za-z0-9_)\]]/.test(beforeDot)) return;
    scheduleComplete();
  }

  function onSelectionChange() {
    // A caret move with no edit leaves no change event — drop the
    // ghost so it never sits at a stale position.
    if (ghost) clearGhost();
  }

  function onBlur() {
    clearGhost();
  }

  function onAfterRender() {
    if (ghost) positionGhost();
  }

  function onKeyDown(e) {
    // Capture phase on the container: runs before Ace's own keydown
    // handling on the text input. When the popup is open, do nothing
    // and let Ace accept / navigate / close it.
    if ((e.ctrlKey || e.metaKey) && e.key === ' ') {
      clearGhost();
      return;
    }
    if (popupOpen()) return;
    if (e.key === 'Tab' && ghostValid()) {
      e.preventDefault();
      e.stopPropagation();
      acceptGhost();
      return;
    }
    if (e.key === 'Escape' && ghost) {
      e.preventDefault();
      e.stopPropagation();
      clearGhost();
    }
  }

  editor.getSession().on('change', onChange);
  editor.on('changeSelection', onSelectionChange);
  editor.on('blur', onBlur);
  editor.renderer.on('afterRender', onAfterRender);
  editor.container.addEventListener('keydown', onKeyDown, true);

  return function teardown() {
    if (completeTimer) clearTimeout(completeTimer);
    if (ghostTimer) clearTimeout(ghostTimer);
    editor.getSession().off('change', onChange);
    editor.off('changeSelection', onSelectionChange);
    editor.off('blur', onBlur);
    editor.renderer.off('afterRender', onAfterRender);
    editor.container.removeEventListener('keydown', onKeyDown, true);
    if (ghostEl && ghostEl.parentNode) ghostEl.parentNode.removeChild(ghostEl);
    ghostEl = null;
    ghost = null;
  };
}
