import {
  Ref,
  ListOptions,
  DeleteOptions,
  HistoryOptions,
  SearchHistoryOptions,
} from '../../interfaces';
import {
  Collection,
  CollectionInput,
  DocumentInput,
  Event,
} from '../../schema';
import { DbDocument } from './db-document.interface';
import { DbEvent } from './db-event.interface';

export interface CollectionSummary {
  id: string;
  systems: { id: string; records: number }[];
}

export interface DbConnection {
  initialize(collection: CollectionInput): Promise<Collection>;

  getCollections(): Promise<CollectionSummary[]>;

  list(
    collection: string,
    globalId?: string,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]>;

  load(ref: Ref, deleted?: boolean, forUpdate?: boolean): Promise<DbDocument>;

  loadHistory(
    ref: Ref,
    options?: HistoryOptions,
  ): Promise<[DbEvent[], string?]>;

  searchHistory(
    collection: string,
    globalId?: string,
    options?: SearchHistoryOptions & { updatedAfter?: string },
  ): Promise<[DbEvent[], string?]>;

  listRelated(
    ref: Ref,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]>;

  create(collection: string, document: DocumentInput): Promise<DbDocument>;

  update(ref: Ref, document: DocumentInput): Promise<DbDocument>;

  createEvent(ref: Ref, event: Event | DbEvent): Promise<DbEvent>;

  delete(ref: Ref, options?: DeleteOptions): Promise<DbDocument>;
}
