import { Module, type MiddlewareConsumer, type NestModule } from "@nestjs/common";
import { MetricsController } from "./metrics.controller";
import { RecordRequestsMiddleware } from "./metrics.middleware";
import { MetricsService } from "./metrics.service";

@Module({
  controllers: [MetricsController],
  providers: [MetricsService],
})
export class MetricsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RecordRequestsMiddleware).forRoutes("{*path}");
  }
}
