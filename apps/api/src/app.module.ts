import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module";
import { DatabaseModule } from "./database/database.module";
import { DeliveriesModule } from "./deliveries/deliveries.module";
import { EndpointsModule } from "./endpoints/endpoints.module";
import { EventsModule } from "./events/events.module";
import { HealthController } from "./health/health.controller";
import { MetricsModule } from "./metrics/metrics.module";
import { ProjectsController } from "./projects/projects.controller";
import { QueueModule } from "./queue/queue.module";
import { TelemetryModule } from "./telemetry/telemetry.module";

@Module({
  imports: [
    TelemetryModule,
    MetricsModule,
    DatabaseModule,
    QueueModule,
    AuthModule,
    EndpointsModule,
    EventsModule,
    DeliveriesModule,
  ],
  controllers: [HealthController, ProjectsController],
})
export class AppModule {}
