// Minimal stub of the 'vscode' module for unit tests running in plain Node.
// Only what is touched at module load time or by the functions under test is needed.

export const workspace = {
  getConfiguration: () => ({ get: (_k: string, d?: unknown) => d }),
  workspaceFolders: undefined,
  onDidChangeConfiguration: () => ({ dispose() {} }),
  onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
};

export const window = {
  createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }),
  showWarningMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  showInformationMessage: async () => undefined,
  showQuickPick: async () => undefined,
  createStatusBarItem: () => ({ show() {}, dispose() {}, text: '', tooltip: '' }),
  RevealOutputChannelOn: { Never: 0 },
};

export const commands = {
  registerCommand: () => ({ dispose() {} }),
  executeCommand: async () => undefined,
};

export const extensions = {
  getExtension: () => undefined,
};

export class EventEmitter<T> {
  event = () => ({ dispose() {} });
  fire(_e: T) {}
  dispose() {}
}

export class Disposable {
  static from(..._args: unknown[]) { return new Disposable(); }
  dispose() {}
}

export class TreeItem {
  constructor(public label?: string, public collapsibleState?: number) {}
}

export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };
export const StatusBarAlignment = { Left: 1, Right: 2 };
export const ProgressLocation = { Notification: 15, Window: 10, SourceControl: 1 };
export const ThemeColor = class { constructor(public id: string) {} };
export const ThemeIcon = class { constructor(public id: string, public color?: unknown) {} };
export const MarkdownString = class { constructor(public value = '') {} };
export const Uri = { file: (p: string) => ({ fsPath: p, scheme: 'file' }) };
export const Version = class {};
