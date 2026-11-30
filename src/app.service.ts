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
  ReplayOptions,
  RecordFilters,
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
import { MinHeap } from './min-heap';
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

/** Shared state of one replay request. */
interface ReplayContext {
  collection: string;
  range: ReplayRange;
  /** Milliseconds to wait after each emitted event. */
  delay: number;
  states: Map<string, ReplayState>;
  /** Records with a deletion yet to be emitted, by deletedAt. */
  pendingDeletes: MinHeap<ReplayState>;
  replayed: number;
}

function replayKey({ system, id }: { system: string; id: string }): string {
  return JSON.stringify([system, id]);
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
      if (existing && eventInput?.name && !docInput.updatedAt) {
        // the db leaves updatedAt alone when nothing else changed, but the event still needs
        // a new time; keep updatedAt as the time of the record's last event
        docInput.updatedAt = new Date(
          Math.max(Date.now(), existing.updatedAt.getTime() + 1),
        );
      }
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
    return { events, nextPageToken };
  }

  /**
   * Re-emit the past events of a record, with its content at each point in time.
   *
   * Events before `after` are still loaded to rebuild the content, but not emitted.
   * `before` defaults to now, so events saved during the replay aren't sent twice.
   */
  async replayHistory(
    ref: Ref,
    options?: ReplayHistoryOptions,
  ): Promise<{ replayed: number }> {
    const ctx = this.replayContext(ref.collection, options);
    const doc = await this.database.load(ref, true);
    if (options?.latest) {
      return this.replayLatestDocument(ctx, doc);
    }

    const state = this.addReplayState(ctx, replayKey(ref), doc);
    return this.replayEvents(
      ctx,
      (pageToken) =>
        this.database.loadHistory(ref, {
          before: ctx.range.before.toISOString(),
          asc: true,
          pageSize: REPLAY_PAGE_SIZE,
          pageToken,
        }),
      () => state,
    );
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
  ): Promise<{ replayed: number }> {
    const ctx = this.replayContext(collection, options);
    const { after, latest, system, globalIdPrefix, name, namePrefix } =
      options || {};
    const filters: RecordFilters = { system, globalIdPrefix, name, namePrefix };
    if (latest) {
      return this.replayLatestDocuments(ctx, globalId, filters, after);
    }

    return this.replayEvents(
      ctx,
      async (pageToken) => {
        const page = await this.database.searchHistory(collection, globalId, {
          ...filters,
          updatedAfter: after,
          before: ctx.range.before.toISOString(),
          asc: true,
          pageSize: REPLAY_PAGE_SIZE,
          pageToken,
        });
        await this.loadReplayStates(ctx, page[0]);
        return page;
      },
      (event) => ctx.states.get(replayKey(event)) as ReplayState,
    );
  }

  /** Re-emit the current state of a record, as its last event (or deletion). */
  private async replayLatestDocument(
    ctx: ReplayContext,
    doc: DbDocument,
  ): Promise<{ replayed: number }> {
    const changedAt = doc.updatedAt.getTime();
    if (!ctx.range.after || changedAt >= ctx.range.after.getTime()) {
      // no time bound on the record itself; it's emitted as it is now
      const start = Math.max(ctx.range.before.getTime(), changedAt + 1);
      await this.replayLatest(ctx, [doc], new Date(start));
    }
    return { replayed: ctx.replayed };
  }

  /**
   * Re-emit the current state of many records, ordered by when they last changed.
   *
   * Records changed during the replay are skipped, since their changes are
   * already being emitted as they happen.
   */
  private async replayLatestDocuments(
    ctx: ReplayContext,
    globalId: string | undefined,
    filters: RecordFilters,
    after?: string,
  ): Promise<{ replayed: number }> {
    const start = ctx.range.before;
    let pageToken: string | undefined;
    do {
      const [docs, nextPageToken] = await this.database.searchDocuments(
        ctx.collection,
        globalId,
        {
          ...filters,
          updatedAfter: after,
          updatedBefore: start.toISOString(),
          pageSize: REPLAY_PAGE_SIZE,
          pageToken,
        },
      );
      pageToken = nextPageToken;
      await this.replayLatest(ctx, docs, start);
    } while (pageToken);
    return { replayed: ctx.replayed };
  }

  /** Emit each record's current content, with its last event, or as deleted. */
  private async replayLatest(
    ctx: ReplayContext,
    docs: DbDocument[],
    start: Date,
  ): Promise<void> {
    const isDeleted = (doc: DbDocument) =>
      !!doc.deletedAt && doc.deletedAt < start;
    const lastEvents = await this.database.loadLastEvents(
      ctx.collection,
      docs
        .filter((doc) => !isDeleted(doc))
        .map(({ system, id }) => ({ system, id })),
      start.toISOString(),
    );
    const byKey = new Map(lastEvents.map((e) => [replayKey(e), e]));

    for (const doc of docs) {
      if (isDeleted(doc)) {
        await this.emitReplayed(ctx, 'deleted', {
          ...doc,
          updatedAt: doc.deletedAt,
        });
        continue;
      }
      const lastEvent = byKey.get(replayKey(doc));
      const { isFirst, ...event } = lastEvent ?? { isFirst: true };
      await this.emitReplayed(ctx, isFirst ? 'created' : 'updated', {
        ...doc,
        // deleted after the replay started; that is emitted as it happens
        deletedAt: null,
        ...(lastEvent && { event }),
      });
    }
  }

  private replayContext(
    collection: string,
    { after, before, latest, delay }: ReplayOptions = {},
  ): ReplayContext {
    if (latest && before) {
      throw new BadRequestException(
        '`before` is not supported with `latest`, which replays the current state of each record',
      );
    }
    const range = {
      after: after ? new Date(after) : undefined,
      // also the start of the replay, for `latest`
      before: before ? new Date(before) : new Date(),
    };
    if (
      (range.after && isNaN(range.after.getTime())) ||
      isNaN(range.before.getTime())
    ) {
      throw new BadRequestException('Invalid after/before date');
    }
    return {
      collection,
      range,
      // query params are strings
      delay: Number(delay) || 0,
      states: new Map(),
      pendingDeletes: new MinHeap((s) => (s.doc.deletedAt as Date).getTime()),
      replayed: 0,
    };
  }

  /** Apply pages of events in order, emitting deletions between them as they happened. */
  private async replayEvents(
    ctx: ReplayContext,
    fetchPage: (pageToken?: string) => Promise<[DbEvent[], string?]>,
    stateFor: (event: DbEvent) => ReplayState,
  ): Promise<{ replayed: number }> {
    let pageToken: string | undefined;
    do {
      const [events, nextPageToken] = await fetchPage(pageToken);
      pageToken = nextPageToken;
      for (const event of events) {
        await this.replayDeletesBefore(ctx, event.at);
        await this.replayEvent(ctx, stateFor(event), event);
      }
    } while (pageToken);
    await this.replayDeletesBefore(ctx);
    return { replayed: ctx.replayed };
  }

  private addReplayState(
    ctx: ReplayContext,
    key: string,
    doc: DbDocument,
  ): ReplayState {
    const state: ReplayState = { doc };
    ctx.states.set(key, state);
    if (doc.deletedAt) {
      ctx.pendingDeletes.push(state);
    }
    return state;
  }

  /** Batch load the metadata of records seen for the first time in this page. */
  private async loadReplayStates(
    ctx: ReplayContext,
    events: DbEvent[],
  ): Promise<void> {
    const missing = new Map<string, Pick<Ref, 'system' | 'id'>>();
    for (const { system, id } of events) {
      const key = replayKey({ system, id });
      if (!ctx.states.has(key)) {
        missing.set(key, { system, id });
      }
    }

    const docs = await this.database.loadMany(ctx.collection, [
      ...missing.values(),
    ]);
    const loaded = new Map(docs.map((doc) => [replayKey(doc), doc]));

    for (const [key, ref] of missing) {
      let doc = loaded.get(key);
      if (!doc) {
        // e.g. case-insensitive collation where the event's id differs in case
        this.logger.warn(
          `Loading record individually for replay: ${ctx.collection}/${ref.system}/${ref.id}`,
        );
        doc = await this.database.load(
          { collection: ctx.collection, ...ref },
          true,
        );
      }
      this.addReplayState(ctx, key, doc);
    }
  }

  /** Emit pending deletes which happened before some time (or all if undefined). */
  private async replayDeletesBefore(
    ctx: ReplayContext,
    at?: Date,
  ): Promise<void> {
    const { pendingDeletes, range } = ctx;
    let state: ReplayState | undefined;
    while (
      (state = pendingDeletes.peek()) &&
      (!at || (state.doc.deletedAt as Date) < at)
    ) {
      pendingDeletes.pop();
      const deletedAt = state.doc.deletedAt as Date;
      if (
        (!range.after || deletedAt >= range.after) &&
        deletedAt < range.before
      ) {
        await this.emitReplayed(ctx, 'deleted', {
          ...state.doc,
          content: state.content || {},
          updatedAt: deletedAt,
        });
      }
      state.deleteDone = true;
      state.content = undefined;
    }
  }

  /** Apply an event to a record's replay state, and emit it if in range. */
  private async replayEvent(
    ctx: ReplayContext,
    state: ReplayState,
    event: DbEvent,
  ): Promise<void> {
    const { doc } = state;
    const isFirstEvent = !state.lastAt;
    const emit = !ctx.range.after || event.at >= ctx.range.after;

    let previous = state.content;
    if (!previous && state.lastAt) {
      // the content was released after the last update, but a later event exists,
      // e.g. a named event saved without changes
      this.logger.debug(
        `Rebuilding content during replay of ${ctx.collection}/${doc.system}/${doc.id}`,
      );
      previous = (
        await this.loadContentAt(
          { collection: ctx.collection, system: doc.system, id: doc.id },
          state.lastAt.toISOString(),
        )
      ).content;
    }

    const content = jsonpatch.applyPatch(
      previous || {},
      jsonpatch.deepClone(event.changes) as jsonpatch.Operation[],
      true,
      // only copy content which will be emitted; earlier states are never shared
      !emit,
    ).newDocument;
    state.lastAt = event.at;

    // release the content once the record has no more events, to limit memory usage
    const lastEvent = doc.updatedAt && event.at >= doc.updatedAt;
    const deletePending = doc.deletedAt && !state.deleteDone;
    state.content = lastEvent && !deletePending ? undefined : content;

    if (emit) {
      // note: this does not get metadata at that time (id, globalId, etc)
      await this.emitReplayed(ctx, isFirstEvent ? 'created' : 'updated', {
        ...doc,
        content,
        updatedAt: event.at,
        deletedAt:
          doc.deletedAt && doc.deletedAt < event.at ? doc.deletedAt : null,
        event,
      });
    }
  }

  /** Emit and wait for publishers, so a replay can't overwhelm the broker or memory. */
  private async emitReplayed(
    ctx: ReplayContext,
    op: 'created' | 'updated' | 'deleted',
    // record fields, as accepted by fromDbDocument
    doc: object,
  ): Promise<void> {
    const document = this.fromDbDocument(ctx.collection, doc);
    await this.appEvents.emit('document', { op, document, replay: true });
    ctx.replayed++;
    if (ctx.delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, ctx.delay));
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
