import {
  Ref,
  ListOptions,
  DeleteOptions,
  HistoryOptions,
  DbSearchHistoryOptions,
  DbSearchDocumentsOptions,
} from '../../interfaces';
import {
  Collection,
  CollectionInput,
  DocumentInput,
  Event,
} from '../../schema';
import { DbDocument } from './db-document.interface';
import { DbEvent, DbLastEvent } from './db-event.interface';
import { CollectionMigration } from '../indexes';

export interface CollectionSummary {
  id: string;
  systems: { id: string; records: number }[];
}

export interface DbConnection {
  /**
   * Create a collection's tables if they don't exist.
   *
   * This is cheap and safe to call often; it doesn't change existing tables.
   */
  initialize(collection: CollectionInput): Promise<Collection>;

  /**
   * Add any missing indexes to an existing collection, without blocking writes where possible.
   *
   * This may take a long time on large tables, and should be called outside of a transaction.
   */
  migrate(collection: string): Promise<CollectionMigration>;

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
    options?: DbSearchHistoryOptions,
  ): Promise<[DbEvent[], string?]>;

  /** Load the metadata (without content) of many records, including deleted. */
  loadMany(
    collection: string,
    refs: Array<Pick<Ref, 'system' | 'id'>>,
  ): Promise<DbDocument[]>;

  /** Page through records (with content, including deleted) by (updatedAt, system, id). */
  searchDocuments(
    collection: string,
    globalId?: string,
    options?: DbSearchDocumentsOptions,
  ): Promise<[DbDocument[], string?]>;

  /** Load the last event before some time for each of many records. */
  loadLastEvents(
    collection: string,
    refs: Array<Pick<Ref, 'system' | 'id'>>,
    before: string,
  ): Promise<DbLastEvent[]>;

  listRelated(
    ref: Ref,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]>;

  create(collection: string, document: DocumentInput): Promise<DbDocument>;

  update(ref: Ref, document: DocumentInput): Promise<DbDocument>;

  createEvent(ref: Ref, event: Event | DbEvent): Promise<DbEvent>;

  delete(ref: Ref, options?: DeleteOptions): Promise<DbDocument>;
}
