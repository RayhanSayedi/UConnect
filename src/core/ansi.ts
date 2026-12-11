/** Strip ANSI escape sequences (colors, cursor moves) from text for output channels. */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]|\x1b[=>]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}
