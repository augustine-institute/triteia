import { Event } from '../../schema';
import { JsonPatch } from '../../interfaces';

export interface DbEvent extends Event {
  system: string;
  id: string;
  changes: JsonPatch;
}

/** The last event of a record. */
export interface DbLastEvent extends DbEvent {
  /** Whether it is also the record's first event. */
  isFirst: boolean;
}
