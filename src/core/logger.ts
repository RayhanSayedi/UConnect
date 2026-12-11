export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
};

export interface LoggerSink {
  append(level: LogLevel, message: string, data?: unknown): void;
}

/** Minimal console sink used by unit tests and non-VS Code contexts. */
export class ConsoleSink implements LoggerSink {
  constructor(private readonly minLevel: LogLevel = 'info') {}
  append(level: LogLevel, message: string, data?: unknown): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;
    const line = `[${level.toUpperCase()}] ${message}`;
    if (data !== undefined) {
      // eslint-disable-next-line no-console
      console.log(line, data);
    } else {
      // eslint-disable-next-line no-console
      console.log(line);
    }
  }
}

export class Logger {
  /** Sinks shared by every Logger instance (e.g. the VS Code output channel). */
  private static globalSinks: LoggerSink[] = [];

  static addGlobalSink(sink: LoggerSink): void {
    Logger.globalSinks.push(sink);
  }

  private sinks: LoggerSink[] = [];
  private level: LogLevel = 'info';

  constructor(private readonly name: string) {}

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  addSink(sink: LoggerSink): void {
    this.sinks.push(sink);
  }

  private emit(level: LogLevel, message: string, data?: unknown): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const prefixed = `[${this.name}] ${message}`;
    for (const sink of [...this.sinks, ...Logger.globalSinks]) {
      try {
        sink.append(level, prefixed, data);
      } catch {
        // A failing sink must never break the extension.
      }
    }
  }

  trace(msg: string, data?: unknown): void { this.emit('trace', msg, data); }
  debug(msg: string, data?: unknown): void { this.emit('debug', msg, data); }
  info(msg: string, data?: unknown): void { this.emit('info', msg, data); }
  warn(msg: string, data?: unknown): void { this.emit('warn', msg, data); }
  error(msg: string, data?: unknown): void { this.emit('error', msg, data); }
}

export function createLogger(name: string, level: LogLevel = 'info'): Logger {
  const logger = new Logger(name);
  logger.setLevel(level);
  logger.addSink(new ConsoleSink(level));
  return logger;
}
