import EventEmitter from 'promise-events';
import { Document } from '../schema';

export interface AppEventTypes {
  document: {
    op: 'created' | 'updated' | 'deleted';
    document: Document;
    /** Whether this re-sends a past change (from a replay), instead of a new change. */
    replay?: boolean;
  };
}
export type AnyAppEvent = AppEventTypes[keyof AppEventTypes];

/**
 * App events, which wait for (and reject with) their async listeners.
 *
 * A class so it can be injected, with strict event types.
 */
export class AppEvents extends EventEmitter {
  emit<K extends keyof AppEventTypes>(
    event: K,
    payload: AppEventTypes[K],
  ): Promise<unknown[]> {
    return super.emit(event, payload);
  }

  on<K extends keyof AppEventTypes>(
    event: K,
    listener: (payload: AppEventTypes[K]) => Promise<unknown>,
  ): Promise<unknown> {
    return super.on(event, listener);
  }
}
