/** Dependency-free tracing facade. Only serve/worker installs an implementation. */
import type { SpanAttributes } from './attributes.js';
export type SpanKind = 'SERVER' | 'INTERNAL' | 'CLIENT' | 'CONSUMER';
export interface Span {
  setAttribute(key: string, value: string | number): void;
  recordErrorClass(name: string): void;
  /** The failure about to be thrown is the caller's (like an HTTP 4xx): not an ERROR span. */
  markClientError(): void;
}
export interface TraceLink {
  traceparent: string;
}
export interface SpanOptions {
  root?: boolean;
  links?: readonly TraceLink[];
}
export interface Tracing {
  withSpan<T>(
    name: string,
    kind: SpanKind,
    attributes: SpanAttributes,
    fn: (span: Span) => Promise<T>,
    options?: SpanOptions,
  ): Promise<T>;
  withSpanSync?<T>(name: string, kind: SpanKind, attributes: SpanAttributes, fn: () => T): T;
  activeTraceId(): string | undefined;
  injectTraceContext(): string | undefined;
}
const noopSpan: Span = { setAttribute() {}, recordErrorClass() {}, markClientError() {} };
let tracing: Tracing | undefined;
export function tracingEnabled(): boolean {
  return tracing !== undefined;
}
export function installTracing(next: Tracing): () => void {
  if (tracing) throw new Error('Tracing is already running');
  tracing = next;
  return () => {
    if (tracing === next) tracing = undefined;
  };
}
export function withSpan<T>(
  name: string,
  kind: SpanKind,
  attributes: SpanAttributes,
  fn: (span: Span) => Promise<T>,
  options?: SpanOptions,
): Promise<T> {
  return tracing ? tracing.withSpan(name, kind, attributes, fn, options) : fn(noopSpan);
}
/** Synchronous SDK module loading must retain its synchronous public contract. */
export function withSpanSync<T>(
  name: string,
  kind: SpanKind,
  attributes: SpanAttributes,
  fn: () => T,
): T {
  return tracing?.withSpanSync ? tracing.withSpanSync(name, kind, attributes, fn) : fn();
}
export function activeTraceId(): string | undefined {
  return tracing?.activeTraceId();
}
export function injectTraceContext(): string | undefined {
  return tracing?.injectTraceContext();
}
export function linkFrom(traceparent: unknown): TraceLink | undefined {
  return typeof traceparent === 'string' &&
    /^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-0[01]$/.test(traceparent)
    ? { traceparent }
    : undefined;
}
