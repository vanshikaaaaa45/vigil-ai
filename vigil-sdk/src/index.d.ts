export interface VigilOptions {
  /** Override the API base URL. Default: https://api.vigil.dev */
  baseUrl?: string;
  /** Default service name for all log() calls */
  service?: string;
  /** Suppress console.error on send failures */
  silent?: boolean;
  /** Request timeout in ms. Default: 5000 */
  timeout?: number;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogMeta {
  [key: string]: unknown;
}

export interface EventResult {
  eventId: string;
  deliveriesScheduled: number;
}

declare class Vigil {
  constructor(apiKey: string, opts?: VigilOptions);

  // Logs
  log(level: LogLevel, message: string, meta?: LogMeta, service?: string): Promise<void>;
  debug(message: string, meta?: LogMeta, service?: string): Promise<void>;
  info (message: string, meta?: LogMeta, service?: string): Promise<void>;
  warn (message: string, meta?: LogMeta, service?: string): Promise<void>;
  error(message: string, meta?: LogMeta, service?: string): Promise<void>;

  // Relay events
  event(channelSlug: string, eventType: string, payload?: Record<string, unknown>): Promise<EventResult>;
}

export default Vigil;
export = Vigil;
