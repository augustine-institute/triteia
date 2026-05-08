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
import { AppEvents } from './events/app.events';
import { CollectionSummary, DbDocument, DbEvent } from './database/interfaces';

type AnyRecord = Record<string | number | symbol, unknown>;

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

  async replayHistory(
    ref: Ref,
    delay?: number,
    options?: ReplayHistoryOptions,
  ): Promise<{ replayed: number }> {
    const { after, ...historyOptions } = options || {};
    const afterDate = after ? new Date(after) : undefined;

    const doc = await this.database.load(ref, true);
    let content: AnyRecord = {};

    let deletedEmitted = !doc.deletedAt;
    let replayed = 0;

    let events: DbEvent[] | undefined;
    let nextPageToken: string | undefined;
    let isFirstEvent = true;
    while (events === undefined || nextPageToken) {
      [events, nextPageToken] = await this.database.loadHistory(ref, {
        ...historyOptions,
        asc: true,
        pageToken: nextPageToken,
      });

      for (const event of events) {
        // emit a deleted event if the record was deleted before this event
        if (!deletedEmitted && doc.deletedAt && doc.deletedAt < event.at) {
          if (!afterDate || doc.deletedAt >= afterDate) {
            const document = this.fromDbDocument(ref.collection, {
              ...doc,
              content,
              updatedAt: doc.deletedAt,
            });
            this.appEvents.emit('document', { op: 'deleted', document });
            replayed++;
            if (delay && delay > 0) {
              await new Promise((resolve) => setTimeout(resolve, delay));
            }
          }
          deletedEmitted = true;
        }

        content = jsonpatch.applyPatch(
          content,
          jsonpatch.deepClone(event.changes) as jsonpatch.Operation[],
          true,
          false,
        ).newDocument;

        if (!afterDate || event.at >= afterDate) {
          // emit an update event with the content at that time
          // note: this does not get metadata at that time (id, globalId, etc)
          const document = this.fromDbDocument(ref.collection, {
            ...doc,
            content,
            updatedAt: event.at,
            deletedAt:
              doc.deletedAt && doc.deletedAt < event.at ? doc.deletedAt : null,
            event,
          });
          this.appEvents.emit('document', {
            op: isFirstEvent ? 'created' : 'updated',
            document,
          });
          replayed++;
          if (delay && delay > 0) {
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
        isFirstEvent = false;
      }
    }

    // emit a deleted event if the record was deleted but we haven't emitted it yet
    if (
      !deletedEmitted &&
      doc.deletedAt &&
      (!afterDate || doc.deletedAt >= afterDate)
    ) {
      const document = this.fromDbDocument(ref.collection, {
        ...doc,
        content,
        updatedAt: doc.deletedAt,
      });
      this.appEvents.emit('document', { op: 'deleted', document });
      replayed++;
    }

    return { replayed };
  }

  async replaySearchHistory(
    collection: string,
    globalId?: string,
    options?: ReplaySearchHistoryOptions,
    delay?: number,
  ): Promise<{ replayed: number }> {
    const contents = new Map<string, AnyRecord>();
    const { after, ...historyOptions } = options || {};
    const afterDate = after ? new Date(after) : undefined;
    let replayed = 0;

    const [docs] = await this.database.list(collection, globalId, {
      ...historyOptions,
      withContent: false,
      pageSize: 1000,
    });
    const docMap = new Map(docs.map((doc) => [`${doc.system}/${doc.id}`, doc]));

    const pendingDeletes = docs
      .filter(
        (doc): doc is DbDocument & { deletedAt: Date } =>
          doc.deletedAt !== undefined,
      )
      .sort((a, b) => (a.deletedAt < b.deletedAt ? -1 : 1));

    let events: DbEvent[] | undefined;
    let nextPageToken: string | undefined;
    while (events === undefined || nextPageToken) {
      [events, nextPageToken] = await this.database.searchHistory(
        collection,
        globalId,
        {
          ...historyOptions,
          updatedAfter: after,
          asc: true,
          pageToken: nextPageToken,
        },
      );

      for (const event of events) {
        const { system, id } = event;
        const key = `${system}/${id}`;

        let doc = docMap.get(key);
        if (!doc) {
          this.logger.warn(
            `Loading document that wasn't preloaded for replay: ${collection}/${system}/${id}`,
          );
          doc = await this.database.load({ collection, system, id }, true);
          docMap.set(key, doc);

          if (doc.deletedAt) {
            const deletedDoc = doc as DbDocument & { deletedAt: Date }; // ts type fix
            // insert into pending deletes in the correct position
            const index = pendingDeletes.findIndex(
              (d) => d.deletedAt > deletedDoc.deletedAt,
            );
            if (index === -1) {
              pendingDeletes.push(deletedDoc);
            } else {
              pendingDeletes.splice(index, 0, deletedDoc);
            }
          }
        }

        // emit any pending deletes that should happen before this event
        while (
          pendingDeletes.length > 0 &&
          pendingDeletes[0].deletedAt < event.at
        ) {
          const deletedDoc = pendingDeletes.shift();
          if (deletedDoc && (!afterDate || deletedDoc.deletedAt >= afterDate)) {
            const key = `${deletedDoc.system}/${deletedDoc.id}`;
            const document = this.fromDbDocument(collection, {
              ...deletedDoc,
              content: contents.get(key) || {},
              updatedAt: deletedDoc.deletedAt,
            });
            this.appEvents.emit('document', { op: 'deleted', document });
            replayed++;
            if (delay && delay > 0) {
              await new Promise((resolve) => setTimeout(resolve, delay));
            }
          }
        }

        const isFirstEvent = !contents.has(key);

        const content = jsonpatch.applyPatch(
          contents.get(key) || {},
          jsonpatch.deepClone(event.changes) as jsonpatch.Operation[],
          true,
          false,
        ).newDocument;
        contents.set(key, content);

        if (!afterDate || event.at >= afterDate) {
          const document = this.fromDbDocument(collection, {
            ...doc,
            content,
            updatedAt: event.at,
            event,
            deletedAt:
              doc?.deletedAt && doc.deletedAt < event.at ? doc.deletedAt : null,
          });
          this.appEvents.emit('document', {
            op: isFirstEvent ? 'created' : 'updated',
            document,
          });
          replayed++;
          if (delay && delay > 0) {
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
      }
    }

    // emit any remaining pending deletes
    for (const deletedDoc of pendingDeletes) {
      if (!afterDate || deletedDoc.deletedAt >= afterDate) {
        const key = `${deletedDoc.system}/${deletedDoc.id}`;
        const document = this.fromDbDocument(collection, {
          ...deletedDoc,
          content: contents.get(key) || {},
          updatedAt: deletedDoc.deletedAt,
        });
        this.appEvents.emit('document', { op: 'deleted', document });
        replayed++;
        if (delay && delay > 0) {
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    return { replayed };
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
    let events: DbEvent[] | undefined;
    let nextPageToken: string | undefined;
    while (events === undefined || nextPageToken) {
      [events, nextPageToken] = await this.database.loadHistory(ref, {
        pageToken: nextPageToken,
        asc: true,
      });
      for (const event of events) {
        if (event.at.toISOString() > at) {
          break;
        }
        jsonpatch.applyPatch(content, event.changes as jsonpatch.Operation[]);
        lastEvent = event;
      }
    }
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
