import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import * as jsonpatch from 'fast-json-patch';
import {
  ListOptions,
  DeleteOptions,
  LoadOptions,
  HistoryOptions,
  SearchHistoryOptions,
  ReplayHistoryOptions,
  ReplaySearchHistoryOptions,
  DbSearchDocumentsOptions,
  Ref,
} from './interfaces';
import {
  Change,
  Collection,
  CollectionInput,
  Event,
  EventInput,
  Document,
  DocumentInput,
  HistoryResponse,
  ListResponse,
} from './schema';
import { DatabaseService } from './database/database.service';
import { CollectionMigration } from './database/indexes';
import { AppEvents } from './events/app.events';
import { CollectionSummary, DbDocument, DbEvent } from './database/interfaces';

type AnyRecord = Record<string | number | symbol, unknown>;

/** Number of events to load per query while replaying. */
const REPLAY_PAGE_SIZE = 1000;

interface ReplayRange {
  after?: Date;
  before: Date;
}

/** Progress of replaying one record. */
interface ReplayState {
  /** Current metadata (no content). */
  doc: DbDocument;
  /** Content as of the last event; released once no more are expected. */
  content?: AnyRecord;
  /** Time of the last event applied. */
  lastAt?: Date;
  /** Whether the deletion has been handled (emitted or skipped). */
  deleteDone?: boolean;
}

function replayKey({ system, id }: { system: string; id: string }): string {
  return JSON.stringify([system, id]);
}

/** Insert into an array which is already sorted by some date. */
function insertSorted<T>(items: T[], item: T, by: (item: T) => Date): void {
  const value = by(item);
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (by(items[mid]) <= value) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  items.splice(low, 0, item);
}

@Injectable()
export class AppService {
  private readonly logger = new Logger(AppService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly appEvents: AppEvents,
  ) {}

  async initialize(collection: CollectionInput): Promise<Collection> {
    return this.database.initialize(collection);
  }

  /** Add any missing indexes to an existing collection. */
  async migrate(collection: string): Promise<CollectionMigration> {
    return this.database.migrate(collection);
  }

  async getCollections(): Promise<CollectionSummary[]> {
    return this.database.getCollections();
  }

  async list(
    collection: string,
    globalId?: string,
    options?: ListOptions,
  ): Promise<ListResponse> {
    const [documents, nextPageToken] = await this.database.list(
      collection,
      globalId,
      options,
    );
    return {
      documents: documents.map((doc) => this.fromDbDocument(collection, doc)),
      nextPageToken,
    };
  }

  async load(ref: Ref, options?: LoadOptions): Promise<Document> {
    const document = await this.database.load(ref, options?.deleted);
    if (options?.at) {
      // note: this does not get metadata at that time (id, globalId, etc)
      const state = await this.loadContentAt(ref, options.at);
      return this.fromDbDocument(ref.collection, { ...document, ...state });
    }
    return this.fromDbDocument(ref.collection, document);
  }

  async save(
    ref: Ref,
    input: DocumentInput,
    options?: { merge?: boolean },
  ): Promise<Document> {
    return await this.database.withTransactionAndRetry(async (conn) => {
      let existing: DbDocument | null = null;
      try {
        existing = await conn.load(ref, true, true);
        this.checkDates(existing, input);

        if (options?.merge && input.content) {
          input.content = {
            ...existing.content,
            ...input.content,
          };
        }
      } catch (error) {
        if (error instanceof NotFoundException) {
          existing = null;
        } else {
          throw error;
        }
      }

      const { event: eventInput, ...docInput } = input;
      const dbDocument = existing
        ? await conn.update(ref, docInput)
        : await conn.create(ref.collection, docInput);

      // calculate diff and save the event if something happened
      let event = this.generateEvent(
        existing,
        dbDocument,
        eventInput || undefined,
      );
      const significant = event.changes.length || event.name;
      if (significant) {
        event = await conn.createEvent(ref, event);
      }

      const document = {
        ...this.fromDbDocument(ref.collection, dbDocument),
        event,
      };

      if (significant) {
        await this.appEvents.emit('document', {
          op: existing ? 'updated' : 'created',
          document,
        });
      } else {
        this.logger.debug(`Insignificant event on ${document.uri}`);
      }

      return document;
    });
  }

  /** Set the deletedAt of a record. */
  async delete(ref: Ref, options?: DeleteOptions): Promise<Document> {
    return await this.database.withTransactionAndRetry(async (conn) => {
      const document = this.fromDbDocument(
        ref.collection,
        await conn.delete(ref, options),
      );
      await this.appEvents.emit('document', {
        op: 'deleted',
        document,
      });
      return document;
    });
  }

  async loadHistory(
    ref: Ref,
    options?: HistoryOptions,
  ): Promise<HistoryResponse> {
    const [events, nextPageToken] = await this.database.loadHistory(
      ref,
      options,
    );
    return { events, nextPageToken };
  }

  async searchHistory(
    collection: string,
    globalId?: string,
    options?: SearchHistoryOptions,
  ): Promise<HistoryResponse> {
    const [events, nextPageToken] = await this.database.searchHistory(
      collection,
      globalId,
      options,
    );
    return { events, nextPageToken: nextPageToken?.toString() };
  }

  /**
   * Re-emit the past events of a record, with its content at each point in time.
   *
   * Events before `after` are still loaded to rebuild the content, but not emitted.
   * `before` defaults to now, so events saved during the replay aren't sent twice.
   */
  async replayHistory(
    ref: Ref,
    delay?: number,
    options?: ReplayHistoryOptions,
  ): Promise<{ replayed: number }> {
    const { after, before, latest } = options || {};
    if (latest) {
      return this.replayLatestDocument(ref, after, before, delay);
    }
    const range = this.replayRange(after, before);

    const state: ReplayState = {
      doc: await this.database.load(ref, true),
    };
    const pendingDeletes: ReplayState[] = state.doc.deletedAt ? [state] : [];
    let replayed = 0;

    let pageToken: string | undefined;
    do {
      const [events, nextPageToken] = await this.database.loadHistory(ref, {
        before: range.before.toISOString(),
        asc: true,
        pageSize: REPLAY_PAGE_SIZE,
        pageToken,
      });
      pageToken = nextPageToken;

      for (const event of events) {
        replayed += await this.replayDeletesBefore(
          ref.collection,
          pendingDeletes,
          event.at,
          range,
          delay,
        );
        replayed += await this.replayEvent(
          ref.collection,
          state,
          event,
          range,
          delay,
        );
      }
    } while (pageToken);

    replayed += await this.replayDeletesBefore(
      ref.collection,
      pendingDeletes,
      undefined,
      range,
      delay,
    );
    return { replayed };
  }

  /**
   * Re-emit the past events of many records, in chronological order.
   *
   * Only the full histories of records changed since `after` are loaded,
   * and only events since then are emitted.
   */
  async replaySearchHistory(
    collection: string,
    globalId?: string,
    options?: ReplaySearchHistoryOptions,
    delay?: number,
  ): Promise<{ replayed: number }> {
    const { after, before, latest, ...filters } = options || {};
    const { system, globalIdPrefix, name, namePrefix } = filters;
    if (latest) {
      return this.replayLatestDocuments(
        collection,
        globalId,
        { system, globalIdPrefix, name, namePrefix },
        after,
        before,
        delay,
      );
    }
    const range = this.replayRange(after, before);

    const states = new Map<string, ReplayState>();
    /** Records with a deletion yet to be emitted, ordered by deletedAt. */
    const pendingDeletes: ReplayState[] = [];
    let replayed = 0;

    let pageToken: string | undefined;
    do {
      const [events, nextPageToken] = await this.database.searchHistory(
        collection,
        globalId,
        {
          system,
          globalIdPrefix,
          name,
          namePrefix,
          updatedAfter: after,
          before: range.before.toISOString(),
          asc: true,
          pageSize: REPLAY_PAGE_SIZE,
          pageToken,
        },
      );
      pageToken = nextPageToken;

      await this.loadReplayStates(collection, events, states, pendingDeletes);

      for (const event of events) {
        const state = states.get(replayKey(event));
        if (!state) {
          throw new Error(`Replay state not loaded for ${replayKey(event)}`);
        }
        replayed += await this.replayDeletesBefore(
          collection,
          pendingDeletes,
          event.at,
          range,
          delay,
        );
        replayed += await this.replayEvent(
          collection,
          state,
          event,
          range,
          delay,
        );
      }
    } while (pageToken);

    replayed += await this.replayDeletesBefore(
      collection,
      pendingDeletes,
      undefined,
      range,
      delay,
    );
    return { replayed };
  }

  /** Re-emit the current state of a record, as its last event (or deletion). */
  private async replayLatestDocument(
    ref: Ref,
    after?: string,
    before?: string,
    delay?: number,
  ): Promise<{ replayed: number }> {
    const { after: afterDate, before: start } = this.latestReplayRange(
      after,
      before,
    );
    const doc = await this.database.load(ref, true);
    const changedAt = Math.max(
      doc.updatedAt?.getTime() ?? 0,
      doc.deletedAt?.getTime() ?? 0,
    );
    if (afterDate && changedAt < afterDate.getTime()) {
      return { replayed: 0 };
    }
    // no time bound on the record itself; it's emitted as it is now
    const replayed = await this.replayLatest(
      ref.collection,
      [doc],
      new Date(Math.max(start.getTime(), changedAt + 1)),
      delay,
    );
    return { replayed };
  }

  /**
   * Re-emit the current state of many records, ordered by when they last changed.
   *
   * Records changed during the replay are skipped, since their changes are
   * already being emitted as they happen.
   */
  private async replayLatestDocuments(
    collection: string,
    globalId: string | undefined,
    filters: Pick<
      DbSearchDocumentsOptions,
      'system' | 'globalIdPrefix' | 'name' | 'namePrefix'
    >,
    after?: string,
    before?: string,
    delay?: number,
  ): Promise<{ replayed: number }> {
    const { before: start } = this.latestReplayRange(after, before);
    let replayed = 0;
    let pageToken: string | undefined;
    do {
      const [docs, nextPageToken] = await this.database.searchDocuments(
        collection,
        globalId,
        {
          ...filters,
          changedAfter: after,
          updatedBefore: start.toISOString(),
          pageSize: REPLAY_PAGE_SIZE,
          pageToken,
        },
      );
      pageToken = nextPageToken;
      replayed += await this.replayLatest(collection, docs, start, delay);
    } while (pageToken);
    return { replayed };
  }

  private latestReplayRange(after?: string, before?: string): ReplayRange {
    if (before) {
      throw new BadRequestException(
        '`before` is not supported with `latest`, which replays the current state of each record',
      );
    }
    return this.replayRange(after);
  }

  /** Emit each record's current content, with its last event, or as deleted. */
  private async replayLatest(
    collection: string,
    docs: DbDocument[],
    start: Date,
    delay?: number,
  ): Promise<number> {
    const isDeleted = (doc: DbDocument) =>
      !!doc.deletedAt && doc.deletedAt < start;
    const lastEvents = await this.database.loadLastEvents(
      collection,
      docs
        .filter((doc) => !isDeleted(doc))
        .map(({ system, id }) => ({ system, id })),
      start.toISOString(),
    );
    const byKey = new Map(lastEvents.map((e) => [replayKey(e), e]));

    for (const doc of docs) {
      if (isDeleted(doc)) {
        const document = this.fromDbDocument(collection, {
          ...doc,
          updatedAt: doc.deletedAt,
        });
        await this.emitReplayed('deleted', document, delay);
        continue;
      }
      const lastEvent = byKey.get(replayKey(doc));
      const { isFirst, ...event } = lastEvent ?? { isFirst: true };
      const document = this.fromDbDocument(collection, {
        ...doc,
        // deleted after the replay started; that is emitted as it happens
        deletedAt: null,
        ...(lastEvent && { event }),
      });
      await this.emitReplayed(isFirst ? 'created' : 'updated', document, delay);
    }
    return docs.length;
  }

  private replayRange(after?: string, before?: string): ReplayRange {
    const range = {
      after: after ? new Date(after) : undefined,
      before: before ? new Date(before) : new Date(),
    };
    if (
      (range.after && isNaN(range.after.getTime())) ||
      isNaN(range.before.getTime())
    ) {
      throw new BadRequestException('Invalid after/before date');
    }
    return range;
  }

  /** Batch load the metadata of records seen for the first time in this page. */
  private async loadReplayStates(
    collection: string,
    events: DbEvent[],
    states: Map<string, ReplayState>,
    pendingDeletes: ReplayState[],
  ): Promise<void> {
    const missing = new Map<string, Pick<Ref, 'system' | 'id'>>();
    for (const { system, id } of events) {
      const key = replayKey({ system, id });
      if (!states.has(key)) {
        missing.set(key, { system, id });
      }
    }
    if (!missing.size) {
      return;
    }

    const docs = await this.database.loadMany(collection, [
      ...missing.values(),
    ]);
    const loaded = new Map(docs.map((doc) => [replayKey(doc), doc]));

    for (const [key, ref] of missing) {
      let doc = loaded.get(key);
      if (!doc) {
        // e.g. case-insensitive collation where the event's id differs in case
        this.logger.warn(
          `Loading record individually for replay: ${collection}/${ref.system}/${ref.id}`,
        );
        doc = await this.database.load({ collection, ...ref }, true);
      }
      const state: ReplayState = { doc };
      states.set(key, state);
      if (doc.deletedAt) {
        insertSorted(pendingDeletes, state, (s) => s.doc.deletedAt as Date);
      }
    }
  }

  /** Emit pending deletes which happened before some time (or all if undefined). */
  private async replayDeletesBefore(
    collection: string,
    pendingDeletes: ReplayState[],
    at: Date | undefined,
    range: ReplayRange,
    delay?: number,
  ): Promise<number> {
    let replayed = 0;
    while (
      pendingDeletes.length &&
      (!at || (pendingDeletes[0].doc.deletedAt as Date) < at)
    ) {
      const state = pendingDeletes.shift() as ReplayState;
      const deletedAt = state.doc.deletedAt as Date;
      if (
        (!range.after || deletedAt >= range.after) &&
        deletedAt < range.before
      ) {
        const document = this.fromDbDocument(collection, {
          ...state.doc,
          content: state.content || {},
          updatedAt: deletedAt,
        });
        await this.emitReplayed('deleted', document, delay);
        replayed++;
      }
      state.deleteDone = true;
      state.content = undefined;
    }
    return replayed;
  }

  /** Apply an event to a record's replay state, and emit it if in range. */
  private async replayEvent(
    collection: string,
    state: ReplayState,
    event: DbEvent,
    range: ReplayRange,
    delay?: number,
  ): Promise<number> {
    const { doc } = state;
    const isFirstEvent = !state.lastAt;

    let previous = state.content;
    if (!previous && state.lastAt) {
      // the content was released early; this shouldn't happen, but rebuild it to be safe
      this.logger.warn(
        `Rebuilding content during replay of ${collection}/${doc.system}/${doc.id}`,
      );
      previous = (
        await this.loadContentAt(
          { collection, system: doc.system, id: doc.id },
          state.lastAt.toISOString(),
        )
      ).content;
    }

    const content = jsonpatch.applyPatch(
      previous || {},
      jsonpatch.deepClone(event.changes) as jsonpatch.Operation[],
      true,
      false,
    ).newDocument;
    state.lastAt = event.at;

    // release the content once the record has no more events, to limit memory usage
    const lastEvent = doc.updatedAt && event.at >= doc.updatedAt;
    const deletePending = doc.deletedAt && !state.deleteDone;
    state.content = lastEvent && !deletePending ? undefined : content;

    if (range.after && event.at < range.after) {
      return 0;
    }

    // note: this does not get metadata at that time (id, globalId, etc)
    const document = this.fromDbDocument(collection, {
      ...doc,
      content,
      updatedAt: event.at,
      deletedAt:
        doc.deletedAt && doc.deletedAt < event.at ? doc.deletedAt : null,
      event,
    });
    await this.emitReplayed(
      isFirstEvent ? 'created' : 'updated',
      document,
      delay,
    );
    return 1;
  }

  /** Emit and wait for publishers, so a replay can't overwhelm the broker or memory. */
  private async emitReplayed(
    op: 'created' | 'updated' | 'deleted',
    document: Document,
    delay?: number,
  ): Promise<void> {
    await this.appEvents.emit('document', { op, document, replay: true });
    if (delay && delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  /** List records which share this record's global id. */
  async listRelated(ref: Ref, options?: ListOptions): Promise<ListResponse> {
    const { collection } = ref;
    const [documents, nextPageToken] = await this.database.listRelated(
      ref,
      options,
    );
    return {
      documents: documents.map((doc) => this.fromDbDocument(collection, doc)),
      nextPageToken,
    };
  }

  private fromDbDocument(collection: string, document): Document {
    const { system, id } = document;
    return {
      uri: `/${collection}/${system}/${id}`,
      collection,
      ...document,
    };
  }

  private checkDates(existing: DbDocument, input: DocumentInput) {
    if (input.createdAt) {
      throw new BadRequestException(
        'Cannot change createdAt on an existing record',
      );
    }
    if (input.updatedAt && new Date(input.updatedAt) <= existing.updatedAt) {
      throw new BadRequestException(
        `Document was already updated at ${existing.updatedAt.toISOString()}`,
      );
    }
  }

  /** Load history; then apply in order to determine the state at that time. */
  private async loadContentAt(
    ref: Ref,
    at: string,
  ): Promise<Pick<Document, 'content' | 'event'> & { updatedAt?: Date }> {
    const content: AnyRecord = {};
    let lastEvent: DbEvent | undefined;
    let pageToken: string | undefined;
    loadPages: do {
      const [events, nextPageToken] = await this.database.loadHistory(ref, {
        pageToken,
        asc: true,
      });
      pageToken = nextPageToken;
      for (const event of events) {
        if (event.at.toISOString() > at) {
          // stop loading pages; the remaining events are all later
          break loadPages;
        }
        jsonpatch.applyPatch(content, event.changes as jsonpatch.Operation[]);
        lastEvent = event;
      }
    } while (pageToken);
    return lastEvent
      ? { content, event: lastEvent, updatedAt: lastEvent.at }
      : { content };
  }

  /** Compare two documents and generate an event object. */
  private generateEvent(
    before: DbDocument | null,
    after: DbDocument,
    input?: EventInput,
  ): Event {
    const changes = jsonpatch.compare(
      before?.content || {},
      after.content || {},
      true,
    );

    return {
      name: input?.name,
      at:
        // the db doesn't change updatedAt when nothing changed (ex: saving the
        // same content with an event name), and the last event has that `at`
        before &&
        new Date(before.updatedAt).getTime() ===
          new Date(after.updatedAt).getTime()
          ? // use the current time for a unique `at`
            new Date()
          : after.updatedAt,
      changes: changes as Change[],
    };
  }
}
