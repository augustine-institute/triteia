import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { AppEvents, AppEventTypes } from './app.events';

/** Publishes significant events using the nest logger. */
@Injectable()
export class LogPublisher implements OnModuleInit {
  private readonly logger = new Logger(LogPublisher.name);

  private readonly level = process.env.LOG_EVENTS;

  constructor(private readonly appEvents: AppEvents) {}

  async onModuleInit(): Promise<void> {
    await Promise.all([
      this.appEvents.on('document', async (event) => this.emit(event)),
    ]);
  }

  async emit({ op, document, replay }: AppEventTypes['document']) {
    const { content, event, ...meta } = document;
    if (this.level === 'full') {
      this.logger.log(JSON.stringify({ op, replay, ...document }));
    } else if (this.level === 'event') {
      this.logger.log(JSON.stringify({ op, replay, event, ...meta }));
    } else if (this.level === 'meta') {
      this.logger.log(JSON.stringify({ op, replay, ...meta }));
    } else {
      this.logger.log(JSON.stringify({ op, replay, uri: meta.uri }));
    }
  }
}
