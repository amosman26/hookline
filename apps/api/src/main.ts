import "reflect-metadata";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NestFactory } from "@nestjs/core";
import { startTracing } from "@hookline/telemetry";
import { AppModule } from "./app.module";

async function bootstrap(): Promise<void> {
  // Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set. TelemetryModule flushes on shutdown.
  const tracing = startTracing({ serviceName: "hookline-api", serviceVersion: version() });
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  if (tracing.enabled) console.log("OpenTelemetry tracing is on");
}

/** This package's version, for the service.version resource attribute. */
function version(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as {
      version?: string;
    };
    return pkg.version;
  } catch {
    return undefined;
  }
}

void bootstrap();
