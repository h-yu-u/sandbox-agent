// A file's unified diff as rows to show, with line numbers.

export interface PatchRow {
  kind: 'hunk' | 'add' | 'del' | 'same' | 'note';
  before: number | null;
  after: number | null;
  text: string;
}

export function parsePatch(patch: string): PatchRow[] {
  const rows: PatchRow[] = [];
  let before = 0;
  let after = 0;
  let inHunk = false;
  const lines = patch.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
    if (hunk) {
      inHunk = true;
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      rows.push({ kind: 'hunk', before: null, after: null, text: hunk[3] });
    } else if (!inHunk) {
      // file headers: the page shows the names itself
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'add', before: null, after: after++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', before: before++, after: null, text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      rows.push({ kind: 'note', before: null, after: null, text: '文件末尾没有换行' });
    } else {
      rows.push({ kind: 'same', before: before++, after: after++, text: line.slice(1) });
    }
  }
  return rows;
}
