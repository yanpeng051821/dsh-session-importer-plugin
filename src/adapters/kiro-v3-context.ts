import type { CanonicalContextMessage } from '../ir/types.ts';
import { portableSnapshot, portableText } from './portable-context.ts';

export type KiroReplayRow =
  | { kind: 'user' | 'assistant' | 'summary' | 'inert'; id: string; text?: string; executionId?: string }
  | { kind: 'summarization'; id: string; target: string }
  | { kind: 'unsupported'; id: string };

// The transcript reader already applied checkpoint reverts. This projection
// applies summarization only; it excludes nested summaries and tool runs.
export function kiroV3Context(rows: KiroReplayRow[], rewound = false) {
  if (rows.some(r => r.kind === 'unsupported' || !r.id) || new Set(rows.map(r => r.id)).size !== rows.length) return;
  if (!rewound && !rows.some(r => r.kind === 'summarization')) return;
  if (rows.some((row, i) => {
    const next = rows[i + 1];
    return (row.kind === 'summarization' && (next?.kind !== 'summary' || next.executionId !== undefined)) ||
      (row.kind === 'summary' && rows[i - 1]?.kind !== 'summarization');
  })) return;
  const current: KiroReplayRow[] = [], positions = new Map<string, number>();
  for (const row of rows) {
    if (row.kind === 'summarization') {
      const cut = positions.get(row.target);
      if (cut === undefined) return;
      while (current.length > cut) positions.delete(current.pop()!.id);
    } else {
      positions.set(row.id, current.length);
      current.push(row);
    }
  }
  const messages: CanonicalContextMessage[] = [];
  for (const row of current) {
    if (row.kind === 'summary' && row.text) messages.push({ role: 'user', text: `[Imported Kiro context summary]\n\n${portableText(row.text)}` });
    if ((row.kind === 'user' || row.kind === 'assistant') && row.text) messages.push({ role: row.kind, text: portableText(row.text) });
  }
  return portableSnapshot(messages, 0, current.some(row => row.kind === 'summary') ? 'native-snapshot' : 'native-resume');
}
