// Éditeur de code de l'interface (CodeMirror 6), regroupé en un seul fichier par scripts/build-editor.js
// → public/vendor/editor.js (livré tel quel dans l'APK : fonctionne sans Internet).
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, highlightSpecialChars, rectangularSelection, crosshairCursor, dropCursor } from '@codemirror/view';
import { EditorState, Compartment } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { indentOnInput, bracketMatching, foldGutter, foldKeymap, syntaxHighlighting, defaultHighlightStyle, StreamLanguage, indentUnit } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import { linter, lintGutter, lintKeymap, forceLinting } from '@codemirror/lint';
import { oneDarkHighlightStyle } from '@codemirror/theme-one-dark';
import { python } from '@codemirror/lang-python';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { sql } from '@codemirror/lang-sql';
import { rust } from '@codemirror/lang-rust';
import { go } from '@codemirror/lang-go';
import { php } from '@codemirror/lang-php';
import { java } from '@codemirror/lang-java';
import { cpp } from '@codemirror/lang-cpp';
import { yaml } from '@codemirror/lang-yaml';
import { markdown } from '@codemirror/lang-markdown';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { properties } from '@codemirror/legacy-modes/mode/properties';

const legacy = (m) => () => StreamLanguage.define(m);
const LANGS = [
  [/\.(py|pyw|pyi)$/i, 'Python', python],
  [/\.(m?js|cjs|jsx)$/i, 'JavaScript', () => javascript({ jsx: true })],
  [/\.(ts|mts|cts)$/i, 'TypeScript', () => javascript({ typescript: true })],
  [/\.tsx$/i, 'TypeScript', () => javascript({ typescript: true, jsx: true })],
  [/\.(json|jsonc|webmanifest)$|^\.?(babelrc|eslintrc|prettierrc)$/i, 'JSON', json],
  [/\.(html?|vue|svelte|ejs|hbs|jinja2?|j2)$/i, 'HTML', html],
  [/\.(css|scss|less)$/i, 'CSS', css],
  [/\.sql$/i, 'SQL', sql],
  [/\.rs$/i, 'Rust', rust],
  [/\.go$/i, 'Go', go],
  [/\.php$/i, 'PHP', () => php()],
  [/\.(java|kt|kts|gradle)$/i, 'Java', java],
  [/\.(c|h|cc|cpp|cxx|hpp|hh)$/i, 'C/C++', cpp],
  [/\.(ya?ml)$/i, 'YAML', yaml],
  [/\.(md|markdown)$/i, 'Markdown', markdown],
  [/\.(rb|rake|gemspec|ru)$|^(Gemfile|Rakefile)$/i, 'Ruby', legacy(ruby)],
  [/\.(sh|bash|zsh)$|^(\.bashrc|\.profile|Procfile)$/i, 'Shell', legacy(shell)],
  [/\.toml$|^(Pipfile|Cargo\.lock)$/i, 'TOML', legacy(toml)],
  [/^(Dockerfile|Containerfile)(\..*)?$|\.dockerfile$/i, 'Dockerfile', legacy(dockerFile)],
  [/\.(env|ini|cfg|conf|properties)$|^\.env(\..*)?$|^(requirements.*\.txt)$/i, 'Config', legacy(properties)],
];

/** Langage d'après le nom du fichier : { name, ext } (ext = extension CodeMirror) ou null. */
function languageFor(filename) {
  const base = String(filename || '').split('/').pop();
  for (const [re, name, make] of LANGS) if (re.test(base)) return { name, ext: make() };
  return null;
}

// textes de l'éditeur en français (recherche, repli, erreurs…)
const FR = {
  Find: 'Chercher', Replace: 'Remplacer', next: 'suivant', previous: 'précédent', all: 'tous',
  'match case': 'casse', regexp: 'regex', 'by word': 'mot entier', replace: 'remplacer', 'replace all': 'tout remplacer',
  close: 'fermer', 'current match': 'résultat actuel', 'on line': 'ligne', 'replaced match on line $': 'remplacé ligne $',
  'replaced $ matches': '$ remplacements', 'Go to line': 'Aller à la ligne', go: 'aller',
  'Folded lines': 'Lignes repliées', 'Unfolded lines': 'Lignes dépliées', 'unfold': 'déplier', 'Fold line': 'Replier', 'Unfold line': 'Déplier',
  Diagnostics: 'Problèmes', 'No diagnostics': 'Aucun problème', 'Selection deleted': 'Sélection supprimée',
  'Control character': 'Caractère de contrôle',
};

// couleurs reprises des variables de l'interface : suit le thème clair / sombre
const baseTheme = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px', backgroundColor: 'var(--bg)', color: 'var(--fg)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6', fontVariantLigatures: 'none' },
  '.cm-content': { caretColor: 'var(--fg)', padding: '8px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--fg)' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--faint)', borderRight: '1px solid var(--line)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--hover) 70%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--hover)', color: 'var(--mut)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'color-mix(in srgb, #3b82f6 28%, transparent) !important' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, #eab308 22%, transparent)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, #22c55e 25%, transparent)', outline: 'none' },
  '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--fg)', borderColor: 'var(--line)' },
  '.cm-panel input, .cm-panel button': { fontSize: '13px' },
  '.cm-panel button': { background: 'var(--surface)', backgroundImage: 'none', color: 'var(--fg)', border: '1px solid var(--line)', borderRadius: '7px', padding: '3px 10px' },
  '.cm-panel.cm-search': { padding: '6px 8px' },
  '.cm-tooltip': { backgroundColor: 'var(--surface)', color: 'var(--fg)', border: '1px solid var(--line)', borderRadius: '8px', overflow: 'hidden' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--hover)', color: 'var(--fg)' },
  '.cm-diagnostic': { fontFamily: 'var(--mono)', fontSize: '12px', padding: '4px 8px', whiteSpace: 'pre-wrap' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--hover)', border: '1px solid var(--line)', color: 'var(--mut)' },
});

/**
 * Crée un éditeur dans `parent`.
 * opts : { doc, filename, dark, wrap, onChange(text), onSave(), onCursor({line,col,lines}), lint(text) → Promise<[{line,col,endLine,endCol,message,severity,source}]> }
 */
function create(parent, opts = {}) {
  const langC = new Compartment(); const hlC = new Compartment(); const wrapC = new Compartment(); const lintC = new Compartment();
  const lang = languageFor(opts.filename);
  const lintExt = (fn) => (fn ? [lintGutter(), linter(async (view) => {
    const text = view.state.doc.toString();
    let found = [];
    try { found = (await fn(text)) || []; } catch (_) { return []; }
    if (view.state.doc.toString() !== text) return []; // modifié entre-temps : le prochain passage s'en charge
    const doc = view.state.doc;
    const pos = (line, col) => {
      const l = doc.line(Math.min(Math.max(1, line || 1), doc.lines));
      return Math.min(l.from + Math.max(0, (col || 1) - 1), l.to);
    };
    return found.map((d) => {
      const from = pos(d.line, d.col);
      let to = d.endLine ? pos(d.endLine, d.endCol) : from;
      if (to <= from) { const l = doc.lineAt(from); to = from < l.to ? Math.min(l.to, from + Math.max(1, (d.length || 0))) : from; if (to === from && l.from < l.to && !d.col) { return { from: l.from, to: l.to, severity: d.severity || 'error', message: d.message, source: d.source }; } }
      return { from, to, severity: d.severity || 'error', message: d.message, source: d.source };
    });
  }, { delay: 700 })] : []);

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: opts.doc || '',
      extensions: [
        lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), foldGutter(),
        drawSelection(), dropCursor(), EditorState.allowMultipleSelections.of(true), indentOnInput(),
        bracketMatching(), closeBrackets(), autocompletion(), rectangularSelection(), crosshairCursor(),
        highlightActiveLine(), highlightSelectionMatches(),
        indentUnit.of(lang && lang.name === 'Python' ? '    ' : '  '),
        EditorState.tabSize.of(lang && /Python|Go/.test(lang.name) ? 4 : 2),
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => { if (opts.onSave) opts.onSave(); return true; } },
          ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap, indentWithTab,
        ]),
        baseTheme,
        hlC.of(syntaxHighlighting(opts.dark ? oneDarkHighlightStyle : defaultHighlightStyle, { fallback: true })),
        langC.of(lang ? lang.ext : []),
        wrapC.of(opts.wrap ? EditorView.lineWrapping : []),
        lintC.of(lintExt(opts.lint)),
        EditorState.phrases.of(FR),
        EditorView.contentAttributes.of({ autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && opts.onChange) opts.onChange(u.state.doc.toString());
          if ((u.docChanged || u.selectionSet) && opts.onCursor) {
            const h = u.state.selection.main.head; const l = u.state.doc.lineAt(h);
            opts.onCursor({ line: l.number, col: h - l.from + 1, lines: u.state.doc.lines });
          }
        }),
      ],
    }),
  });
  if (opts.onCursor) opts.onCursor({ line: 1, col: 1, lines: view.state.doc.lines });

  return {
    view,
    language: lang ? lang.name : null,
    getValue: () => view.state.doc.toString(),
    setValue: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
    focus: () => view.focus(),
    gotoLine(line, col = 1) {
      const doc = view.state.doc; const l = doc.line(Math.min(Math.max(1, line), doc.lines));
      const at = Math.min(l.from + Math.max(0, col - 1), l.to);
      view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) });
      view.focus();
    },
    setWrap: (on) => view.dispatch({ effects: wrapC.reconfigure(on ? EditorView.lineWrapping : []) }),
    setDark: (on) => view.dispatch({ effects: hlC.reconfigure(syntaxHighlighting(on ? oneDarkHighlightStyle : defaultHighlightStyle, { fallback: true })) }),
    search: () => openSearchPanel(view),
    relint: () => forceLinting(view),
    destroy: () => view.destroy(),
  };
}

window.StackEditor = { create, languageFor: (f) => { const l = languageFor(f); return l ? l.name : null; } };
