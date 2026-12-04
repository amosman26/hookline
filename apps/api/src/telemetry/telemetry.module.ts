import {
  Injectable,
  Module,
  type MiddlewareConsumer,
  type NestModule,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { shutdownTracing } from "@hookline/telemetry";
import { TraceRequestsMiddleware } from "./trace-requests.middleware";

/** Flushes buffered spans when the API shuts down. main.ts starts tracing. */
@Injectable()
class TracingShutdown implements OnApplicationShutdown {
  onApplicationShutdown(): Promise<void> {
    return shutdownTracing();
  }
}

@Module({ providers: [TracingShutdown] })
export class TelemetryModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(TraceRequestsMiddleware).forRoutes("{*path}");
  }
}
