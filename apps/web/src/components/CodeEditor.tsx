'use client';

import Editor, { type OnMount } from '@monaco-editor/react';
import type { EditorChange, Op, RGADoc } from '@dce/shared';

interface CodeEditorProps {
  doc: RGADoc;                                       // this tab's CRDT replica
  onLocalOps: (ops: Op[]) => void;                   // called with ops to broadcast
  onReady: (applyRemote: (changes: EditorChange[]) => void) => void;
  language?: string;
  readOnly?: boolean;
  compact?: boolean;                                 // prose layout: no line numbers, wrapped lines
}

/**
 * Binds Monaco to the CRDT incrementally. Local keystrokes become CRDT ops;
 * remote changes are applied at exact positions with model.applyEdits, so the
 * document is never replaced wholesale and the cursor stays put.
 *
 * Deliberately uncontrolled (no `value` prop): the CRDT, not React state, is
 * the source of truth for the text.
 */
export default function CodeEditor({ doc, onLocalOps, onReady, language = 'typescript', readOnly = false, compact = false }: CodeEditorProps) {
  const handleMount: OnMount = (editor, monaco) => {
    const model = editor.getModel()!;
    // Force \n line endings so offsets match the CRDT on every OS.
    model.setEOL(monaco.editor.EndOfLineSequence.LF);
    // Sync with any remote ops that arrived while Monaco was loading.
    model.setValue(doc.toString());

    // True while we apply remote changes, so they aren't re-broadcast.
    let applyingRemote = false;

    editor.onDidChangeModelContent((e) => {
      if (applyingRemote) return;
      // Offsets refer to the text before this event; applying from the end
      // backwards keeps earlier offsets valid.
      const changes = [...e.changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
      const ops: Op[] = [];
      for (const c of changes) {
        if (c.rangeLength > 0) ops.push(...doc.localDelete(c.rangeOffset, c.rangeLength));
        if (c.text) ops.push(...doc.localInsert(c.rangeOffset, c.text.replace(/\r\n?/g, '\n')));
      }
      if (ops.length) onLocalOps(ops);
    });

    onReady((changes) => {
      applyingRemote = true;
      try {
        // Each change's index is relative to the text after the previous one,
        // so apply them one at a time.
        for (const c of changes) {
          const start = model.getPositionAt(c.index);
          const end = c.kind === 'delete' ? model.getPositionAt(c.index + c.length) : start;
          model.applyEdits([{
            range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
            text: c.kind === 'insert' ? c.text : '',
          }]);
        }
      } finally {
        applyingRemote = false;
      }
    });
  };

  return (
    <Editor
      height="100%"
      language={language}
      theme="vs-dark"
      defaultValue={doc.toString()}
      onMount={handleMount}
      options={{
        fontSize: 14,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        tabSize: 2,
        readOnly,
        ...(compact && { lineNumbers: 'off' as const, wordWrap: 'on' as const, folding: false, glyphMargin: false, lineDecorationsWidth: 8 }),
      }}
    />
  );
}
