import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

export { SpanKind, SpanStatusCode };
export type { Attributes, Context, Span };

/** Name of the tracer every Hookline span comes from. */
export const TRACER_NAME = "hookline";

/**
 * W3C trace context (`traceparent`, maybe `tracestate`) as plain strings, so it
 * can travel inside a queue job and continue the trace in another process.
 */
export type TraceCarrier = Record<string, string>;

export interface StartTracingOptions {
  /** `service.name` unless OTEL_SERVICE_NAME overrides it. */
  serviceName: string;
  serviceVersion?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Export here instead of OTLP, one span at a time, whatever the environment
   * says. Tests pass an in-memory exporter.
   */
  exporter?: SpanExporter;
}

export interface Tracing {
  /** False when nothing was registered and every span is a no-op. */
  enabled: boolean;
  /** Flushes spans still buffered and unregisters the SDK. */
  shutdown(): Promise<void>;
}

const nothing: Tracing = { enabled: false, shutdown: () => Promise.resolve() };
let current: Tracing | undefined;

const blank = (value: string | undefined) => !value || value.trim() === "";

/**
 * Tracing is opt-in: on when an OTLP endpoint is configured with the standard
 * variables, and OTEL_SDK_DISABLED doesn't say otherwise.
 */
export function tracingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return false;
  return !blank(env.OTEL_EXPORTER_OTLP_ENDPOINT) || !blank(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
}

/**
 * Registers the OpenTelemetry SDK for this process: an AsyncLocalStorage
 * context manager, the W3C trace context propagator and a tracer provider
 * that sends spans over OTLP/HTTP in batches. The exporter reads the usual
 * OTEL_EXPORTER_OTLP_* variables (endpoint, headers, timeout) itself.
 *
 * When tracing is off nothing is registered, so the OpenTelemetry API stays a
 * no-op: spans cost a function call and jobs carry no trace context.
 *
 * Call it once, before the process starts work. A second call while tracing
 * is running throws, since the first registration would silently win.
 */
export function startTracing(options: StartTracingOptions): Tracing {
  const env = options.env ?? process.env;
  if (current?.enabled) throw new Error("tracing is already started");
  if (!options.exporter && !tracingEnabled(env)) {
    current = nothing;
    return nothing;
  }

  const serviceName = blank(env.OTEL_SERVICE_NAME)
    ? options.serviceName
    : (env.OTEL_SERVICE_NAME as string).trim();
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      ...(options.serviceVersion ? { [ATTR_SERVICE_VERSION]: options.serviceVersion } : {}),
    }),
    spanProcessors: [
      options.exporter
        ? new SimpleSpanProcessor({ exporter: options.exporter })
        : new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
    ],
  });

  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);

  let stopped = false;
  const tracing: Tracing = {
    enabled: true,
    async shutdown() {
      if (stopped) return;
      stopped = true;
      if (current === tracing) current = undefined;
      try {
        await provider.shutdown();
      } finally {
        trace.disable();
        propagation.disable();
        context.disable();
      }
    },
  };
  current = tracing;
  return tracing;
}

/** Shuts down whatever startTracing() registered; a no-op if nothing was. */
export async function shutdownTracing(): Promise<void> {
  const tracing = current;
  current = undefined;
  await tracing?.shutdown();
}

export interface InSpanOptions {
  kind?: SpanKind;
  attributes?: Attributes;
  /** Parent context; defaults to the active one. */
  parent?: Context;
}

/**
 * Runs `fn` inside a new active span and ends the span when `fn` settles. A
 * throw is recorded on the span (exception event, status ERROR) and rethrown.
 */
export function inSpan<T>(
  name: string,
  options: InSpanOptions,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer(TRACER_NAME);
  const parent = options.parent ?? context.active();
  return tracer.startActiveSpan(
    name,
    { kind: options.kind ?? SpanKind.INTERNAL, attributes: options.attributes },
    parent,
    async (span) => {
      try {
        return await fn(span);
      } catch (error) {
        markFailed(span, error);
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

/**
 * Starts a span without making it active, for work whose end isn't a promise
 * (an HTTP response finishing, say). The caller ends the span, and runs the
 * work with runInContext(context, ...) so spans started inside are children.
 */
export function startSpan(name: string, options: InSpanOptions): { span: Span; context: Context } {
  const parent = options.parent ?? context.active();
  const span = trace
    .getTracer(TRACER_NAME)
    .startSpan(
      name,
      { kind: options.kind ?? SpanKind.INTERNAL, attributes: options.attributes },
      parent,
    );
  return { span, context: trace.setSpan(parent, span) };
}

/** Runs `fn` with `ctx` as the active context. */
export function runInContext<T>(ctx: Context, fn: () => T): T {
  return context.with(ctx, fn);
}

/** Records an error on a span without throwing, for code that handles it. */
export function markFailed(span: Span, error: unknown): void {
  if (error instanceof Error) {
    span.recordException(error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
  } else {
    span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
  }
}

/** The span active right now, if any (a no-op span when tracing is off). */
export function activeSpan(): Span | undefined {
  return trace.getActiveSpan();
}

/**
 * The active trace context as a carrier for a queue job, or undefined when
 * there is nothing to carry (tracing off, or no active span).
 */
export function traceCarrier(from: Context = context.active()): TraceCarrier | undefined {
  const carrier: TraceCarrier = {};
  propagation.inject(from, carrier);
  return Object.keys(carrier).length > 0 ? carrier : undefined;
}

/**
 * The context a carrier describes, to parent spans in the process that
 * received it. Without a carrier, or with one that doesn't parse, it is the
 * root context, so the receiver starts a fresh trace.
 */
export function contextFromCarrier(carrier: unknown): Context {
  if (typeof carrier !== "object" || carrier === null) return ROOT_CONTEXT;
  const strings: TraceCarrier = {};
  for (const [key, value] of Object.entries(carrier)) {
    if (typeof value === "string") strings[key] = value;
  }
  return propagation.extract(ROOT_CONTEXT, strings);
}
