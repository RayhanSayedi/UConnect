import * as vscode from 'vscode';

/**
 * StatusHub — the single aggregation point for everything the user needs to
 * know at a glance. The bottom-left status bar item, its tooltip, and the
 * click QuickPick are all rendered from this hub.
 *
 * Three kinds of entries:
 *  - derived : rebuilt from ViewState on every refresh (project, clangd,
 *              compdb, indexes, UHT, build, issues). Replaced wholesale via
 *              setDerived() — never call upsert() for these.
 *  - pinned  : persistent entries pushed by subsystems that own their own
 *              state (e.g. a future 'uclangd.preamble' entry). upsert()/remove().
 *  - events  : transient runtime occurrences (build finished, clangd
 *              restarted, indexer messages) with timestamps. event().
 *
 * Future systems (UClangd preamble status, UHT pipeline detail, indexer
 * progress, requirement checks) integrate by calling upsert()/event() — no
 * UI changes needed.
 */

export type HubSeverity = 'ok' | 'info' | 'busy' | 'warn' | 'error';

export interface HubEntry {
  /** Stable id — derived/pinned entries are keyed by it; events get unique ids. */
  id: string;
  /** Originating system: 'project' | 'clangd' | 'compdb' | 'index' | 'engine-index' | 'uht' | 'build' | 'requirements' | … */
  source: string;
  severity: HubSeverity;
  /** One-line summary. */
  text: string;
  /** Longer markdown detail shown in tooltip / quick pick. */
  detail?: string;
  /** Command executed when the entry is picked in the quick pick. */
  command?: string;
  /** Epoch ms. */
  at?: number;
  /** Events only: drop from the active list after this many ms. */
  ttlMs?: number;
}

export interface HubEventOptions {
  severity?: HubSeverity;
  detail?: string;
  command?: string;
  /** Auto-expire the event after this many ms (default: kept until ring buffer wraps). */
  ttlMs?: number;
}

const SEV_RANK: Record<HubSeverity, number> = { ok: 0, info: 1, busy: 2, warn: 3, error: 4 };
const SEV_ICON: Record<HubSeverity, string> = {
  ok: 'check', info: 'info', busy: 'sync~spin', warn: 'warning', error: 'error',
};
const MAX_EVENTS = 40;

export class StatusHub {
  private derived = new Map<string, HubEntry>();
  private pinned = new Map<string, HubEntry>();
  private events: HubEntry[] = [];
  private eventSeq = 0;

  // ── Writers ─────────────────────────────────────────────────────

  /** Replace all state-derived entries. Called on every ViewState refresh. */
  setDerived(entries: HubEntry[]): void {
    this.derived.clear();
    for (const e of entries) this.derived.set(e.id, e);
  }

  /** Upsert a persistent subsystem entry (keyed by entry.id). */
  upsert(entry: HubEntry): void {
    this.pinned.set(entry.id, { ...entry, at: entry.at ?? Date.now() });
  }

  remove(id: string): void {
    this.pinned.delete(id);
    this.derived.delete(id);
  }

  clearSource(source: string): void {
    for (const m of [this.derived, this.pinned]) {
      for (const [k, v] of m) if (v.source === source) m.delete(k);
    }
    this.events = this.events.filter((e) => e.source !== source);
  }

  /** Record a transient runtime event (newest first). */
  event(source: string, text: string, opts: HubEventOptions = {}): void {
    this.events.unshift({
      id: `ev-${++this.eventSeq}`,
      source,
      severity: opts.severity ?? 'info',
      text,
      detail: opts.detail,
      command: opts.command,
      at: Date.now(),
      ttlMs: opts.ttlMs,
    });
    if (this.events.length > MAX_EVENTS) this.events.length = MAX_EVENTS;
  }

  // ── Readers ─────────────────────────────────────────────────────

  /** All live entries: derived + pinned + non-expired events. */
  all(): HubEntry[] {
    const now = Date.now();
    const evs = this.events.filter((e) => !e.ttlMs || now - (e.at ?? 0) < e.ttlMs);
    return [...this.derived.values(), ...this.pinned.values(), ...evs];
  }

  worst(): HubSeverity {
    let w: HubSeverity = 'ok';
    for (const e of this.all()) if (SEV_RANK[e.severity] > SEV_RANK[w]) w = e.severity;
    return w;
  }

  problems(): HubEntry[] {
    return this.all().filter((e) => e.severity === 'error' || e.severity === 'warn');
  }

  busyEntries(): HubEntry[] {
    return this.all().filter((e) => e.severity === 'busy');
  }

  /** Markdown tooltip: problems first, then busy, then the rest, then recent events. */
  tooltipMarkdown(): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true);
    md.isTrusted = true;
    const entries = this.all();
    // Hover tooltip = instant-attention view only: problems, active work,
    // and notable info. Nominal 'ok' state lives in the dashboard — repeating
    // it here is noise.
    const groups: Array<[HubSeverity, string]> = [
      ['error', 'Needs attention'],
      ['warn', 'Warnings'],
      ['busy', 'Active'],
      ['info', 'Info'],
    ];
    const lines: string[] = [];
    const nProblems = this.problems().length;
    lines.push(`**UConnect** — ${nProblems ? `${nProblems} item${nProblems === 1 ? '' : 's'} need attention` : 'all clear'}`);
    for (const [sev, title] of groups) {
      const group = entries.filter((e) => e.severity === sev && !e.id.startsWith('ev-'));
      if (!group.length) continue;
      lines.push('', `**${title}**`);
      for (const e of group) {
        let line = `$(${SEV_ICON[sev]}) **${e.text}**`;
        if (e.detail) line += ` — ${e.detail}`;
        lines.push(`- ${line}  \`${e.source}\``);
      }
    }
    const evs = entries.filter((e) => e.id.startsWith('ev-')).slice(0, 6);
    if (evs.length) {
      lines.push('', '**Recent**');
      for (const e of evs) {
        const t = e.at ? new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        lines.push(`- $(${SEV_ICON[e.severity]}) ${e.text} — \`${e.source}\` ${t}`);
      }
    }
    md.value = lines.join('\n');
    return md;
  }

  /**
   * QuickPick overview: attention items → active → status → recent events →
   * caller-supplied actions. Picking an entry with a command runs it.
   */
  async show(actions: Array<{ label: string; command: string; description?: string }>): Promise<void> {
    interface Item extends vscode.QuickPickItem { command?: string }
    const items: Item[] = [];
    const sep = (label: string) => items.push({ label, kind: vscode.QuickPickItemKind.Separator } as Item);
    const entryItem = (e: HubEntry): Item => ({
      label: `$(${SEV_ICON[e.severity]}) ${e.text}`,
      description: e.source,
      detail: e.detail,
      command: e.command,
    });

    const entries = this.all().filter((e) => !e.id.startsWith('ev-'));
    const bySev = (s: HubSeverity) => entries.filter((e) => e.severity === s);
    const attention = [...bySev('error'), ...bySev('warn')];
    const active = bySev('busy');
    const rest = [...bySev('info'), ...bySev('ok')];

    if (attention.length) {
      sep('Needs attention');
      for (const e of attention) items.push(entryItem(e));
    }
    if (active.length) {
      sep('Active');
      for (const e of active) items.push(entryItem(e));
    }
    if (rest.length) {
      sep('Status');
      for (const e of rest) items.push(entryItem(e));
    }

    const evs = this.events.filter((e) => !e.ttlMs || Date.now() - (e.at ?? 0) < e.ttlMs).slice(0, 8);
    if (evs.length) {
      sep('Recent events');
      for (const e of evs) {
        const t = e.at ? new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        items.push({
          label: `$(${SEV_ICON[e.severity]}) ${e.text}`,
          description: `${e.source} · ${t}`,
          detail: e.detail,
          command: e.command,
        });
      }
    }

    if (actions.length) {
      sep('Actions');
      for (const a of actions) items.push({ label: a.label, description: a.description, command: a.command });
    }

    if (!items.length) {
      vscode.window.showInformationMessage('UConnect: nothing to report — all systems nominal.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `UConnect — ${this.worst() === 'ok' ? 'all clear' : `${this.problems().length} item(s) need attention`}`,
    });
    if (picked?.command) void vscode.commands.executeCommand(picked.command);
  }
}
