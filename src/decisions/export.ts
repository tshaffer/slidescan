import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db.js';
import { allRows } from '../db.js';
import { toCsv } from '../reports.js';
import { DECISIONS, integrityProblems, type Decision } from './decisions.js';

/**
 * decisions.csv / decisions.json: one row per capture, undecided included
 * (approved decision 6: no decision never means Keep). Regenerated from the
 * database each time, like the other reports, and never read back.
 */

interface ExportRow {
  capture_id: string;
  batch: string;
  stem: string;
  sequence_number: number | null;
  raw_path: string | null;
  raw_sha256: string | null;
  jpeg_path: string | null;
  jpeg_sha256: string | null;
  decision: Decision;
  duplicate_of: string | null;
  duplicate_of_name: string | null;
  reason: string | null;
  note: string | null;
  updated_at: string | null;
}

export interface DecisionExport {
  csv: string;
  json: string;
  counts: Record<Decision, number>;
  problems: string[];
}

export function exportDecisions(db: Db, reportsDir: string): DecisionExport {
  const rows = allRows<ExportRow>(
    db,
    `SELECT c.capture_id, b.relative_path AS batch, c.stem_key AS stem, c.sequence_number,
            r.relative_path AS raw_path, r.content_hash AS raw_sha256, j.relative_path AS jpeg_path, j.content_hash AS jpeg_sha256,
            COALESCE(d.decision, 'undecided') AS decision, d.duplicate_of,
            CASE WHEN d.duplicate_of IS NULL THEN NULL ELSE kb.relative_path || '/' || k.stem_key END AS duplicate_of_name,
            d.reason, d.note, d.updated_at
       FROM captures c
       JOIN batches b ON b.batch_id = c.batch_id
       LEFT JOIN files r ON r.file_id = c.raw_file_id
       LEFT JOIN files j ON j.file_id = c.jpeg_file_id
       LEFT JOIN capture_decisions d ON d.capture_id = c.capture_id
       LEFT JOIN captures k ON k.capture_id = d.duplicate_of
       LEFT JOIN batches kb ON kb.batch_id = k.batch_id
      ORDER BY c.sequence_number IS NULL, c.sequence_number, b.relative_path, c.stem_key`
  );
  const counts = Object.fromEntries(DECISIONS.map((d) => [d, 0])) as Record<Decision, number>;
  for (const row of rows) counts[row.decision]++;
  const problems = integrityProblems(db);

  const outDir = path.join(reportsDir, 'decisions');
  fs.mkdirSync(outDir, { recursive: true });
  const write = (name: string, content: string) => {
    const target = path.join(outDir, name);
    fs.writeFileSync(`${target}.tmp`, content);
    fs.renameSync(`${target}.tmp`, target);
    return target;
  };
  const columns: Array<keyof ExportRow> = [
    'capture_id', 'batch', 'stem', 'sequence_number', 'decision', 'duplicate_of', 'duplicate_of_name', 'reason', 'note', 'updated_at',
    'raw_path', 'raw_sha256', 'jpeg_path', 'jpeg_sha256'
  ];
  const csv = write('decisions.csv', toCsv(columns, rows.map((r) => columns.map((c) => r[c]))));
  const json = write(
    'decisions.json',
    JSON.stringify({ generatedAt: new Date().toISOString(), counts, integrityProblems: problems, captures: rows }, null, 2) + '\n'
  );
  return { csv, json, counts, problems };
}
