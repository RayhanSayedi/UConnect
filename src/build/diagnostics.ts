import * as vscode from 'vscode';

/**
 * Parses UBT/compiler diagnostic lines from build output into VS Code
 * diagnostics shown in the Problems panel.
 *
 * Handles the formats UnrealBuildTool and clang emit, e.g.:
 *   /path/File.h(12): Error: message
 *   /path/File.cpp(34,5): error: message
 *   /path/File.cpp(34): fatal error: message
 */
const DIAG_RE = /^(.*)\((\d+)(?:,(\d+))?\):\s*(fatal\s+)?(error|warning)\s*:\s*(.*)$/i;

export interface ParsedDiagnostic {
  file: string;
  line: number;
  col: number;
  severity: 'error' | 'warning';
  fatal: boolean;
  message: string;
}

interface PendingDiag {
  file: string;
  line: number;
  col: number;
  severity: vscode.DiagnosticSeverity;
  message: string;
}

/** Pure parser — unit-testable without vscode. Returns null for non-diagnostic lines. */
export function parseDiagnosticLine(rawLine: string): ParsedDiagnostic | null {
  const m = DIAG_RE.exec(rawLine.trimEnd());
  if (!m) return null;
  const [, file, lineStr, colStr, fatal, sev, message] = m;
  if (!file || !lineStr || !sev || !message) return null;
  return {
    file,
    line: Math.max(0, parseInt(lineStr, 10) - 1),
    col: colStr ? Math.max(0, parseInt(colStr, 10) - 1) : 0,
    severity: sev.toLowerCase() === 'warning' ? 'warning' : 'error',
    fatal: !!fatal,
    message: message.trim(),
  };
}

export class BuildDiagnostics {
  private readonly collection: vscode.DiagnosticCollection;
  private pending: PendingDiag[] = [];

  constructor() {
    this.collection = vscode.languages.createDiagnosticCollection('uconnect-build');
  }

  clear(): void {
    this.pending = [];
    this.collection.clear();
  }

  /** Feed a chunk of build output; extracts diagnostic lines. */
  feed(text: string): void {
    for (const rawLine of text.split('\n')) {
      const p = parseDiagnosticLine(rawLine);
      if (!p) continue;
      this.pending.push({
        file: p.file,
        line: p.line,
        col: p.col,
        severity: p.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error,
        message: p.fatal ? `fatal ${p.message}` : p.message,
      });
    }
  }

  /** Flush parsed diagnostics to the Problems panel. */
  publish(): void {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const p of this.pending) {
      const uri = vscode.Uri.file(p.file);
      const range = new vscode.Range(p.line, p.col, p.line, p.col);
      const d = new vscode.Diagnostic(range, p.message, p.severity);
      d.source = 'UBT';
      const list = byFile.get(uri.toString()) ?? [];
      list.push(d);
      byFile.set(uri.toString(), list);
    }
    // Replace entire collection contents (files without diagnostics disappear).
    this.collection.clear();
    for (const [key, diags] of byFile) {
      this.collection.set(vscode.Uri.parse(key), diags);
    }
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  dispose(): void {
    this.collection.dispose();
  }
}
