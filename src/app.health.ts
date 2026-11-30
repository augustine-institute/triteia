import { Injectable } from '@nestjs/common';
import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';

@Injectable()
export class AppHealthIndicator {
  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {}

  /** Healthy as long as the app responds to requests. */
  async isHealthy(): Promise<HealthIndicatorResult> {
    return this.healthIndicatorService.check('app').up();
  }
}
