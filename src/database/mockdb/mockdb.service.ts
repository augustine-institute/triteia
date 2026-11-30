import { Injectable } from '@nestjs/common';
import {
  Ref,
  ListOptions,
  DeleteOptions,
  HistoryOptions,
  DbSearchHistoryOptions,
  DbSearchDocumentsOptions,
} from '../../interfaces';
import {
  ChangeOp,
  Collection,
  CollectionInput,
  DocumentInput,
  Event,
} from '../../schema';
import {
  CollectionSummary,
  DbConnection,
  DbDocument,
  DbEvent,
  DbLastEvent,
} from '../interfaces';
import { DatabaseService } from '../database.service';
import { CollectionMigration } from '../indexes';

@Injectable()
export class MockdbService extends DatabaseService {
  async initialize({ id }: CollectionInput): Promise<Collection> {
    return { id };
  }

  async migrate(id: string): Promise<CollectionMigration> {
    return { id, indexes: [], repairedRecords: 0 };
  }

  async getCollections(): Promise<CollectionSummary[]> {
    return [
      {
        id: 'mock-collection',
        systems: [{ id: 'mock-system', records: 1 }],
      },
    ];
  }

  async list(
    collection: string,
    globalId?: string,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]> {
    let documents: DbDocument[] = [
      {
        system: options?.system || 'mock-system',
        id: 'mock-1234',
        globalId: globalId || options?.globalId,
        name: options?.name || `mock ${collection}`,
        date: options?.date ? new Date(options.date) : undefined,
        createdAt: options?.createdAt
          ? new Date(options.createdAt)
          : new Date(),
        updatedAt: options?.updatedAt
          ? new Date(options.updatedAt)
          : new Date(),
        ...(options?.withContent && {
          content: { id: 'mock-1234', name: `mock ${collection}` },
        }),
      },
    ];
    // Simple mock filtering
    if (globalId) {
      documents = documents.filter((doc) => doc.globalId === globalId);
    }
    if (options?.system) {
      documents = documents.filter((doc) => doc.system === options.system);
    }
    return [documents, documents.length];
  }

  async load(
    { collection, system, id }: Ref,
    deleted?: boolean,
  ): Promise<DbDocument> {
    return {
      system,
      id,
      name: `mock ${collection}`,
      createdAt: new Date(),
      updatedAt: new Date(),
      content: { id, name: `mock ${collection}` },
      ...(deleted && { deletedAt: new Date() }),
    };
  }

  async loadHistory(
    ref: Ref,
    _options?: HistoryOptions,
  ): Promise<[DbEvent[], string?]> {
    const event: DbEvent = {
      system: ref.system,
      id: ref.id,
      at: new Date(),
      changes: [
        {
          op: ChangeOp.add,
          path: '/name',
          value: `mock ${ref.collection}`,
        },
      ],
    };
    return [[event], undefined];
  }

  async loadMany(
    collection: string,
    refs: Array<Pick<Ref, 'system' | 'id'>>,
  ): Promise<DbDocument[]> {
    return refs.map(({ system, id }) => ({
      system,
      id,
      name: `mock ${collection}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
  }

  async searchDocuments(
    collection: string,
    globalId?: string,
    options?: DbSearchDocumentsOptions,
  ): Promise<[DbDocument[], string?]> {
    return [
      [
        {
          system: options?.system || 'mock-system',
          id: 'mock-1234',
          globalId,
          name: `mock ${collection}`,
          content: { id: 'mock-1234', name: `mock ${collection}` },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      undefined,
    ];
  }

  async loadLastEvents(
    collection: string,
    refs: Array<Pick<Ref, 'system' | 'id'>>,
  ): Promise<DbLastEvent[]> {
    return refs.map(({ system, id }) => ({
      system,
      id,
      at: new Date(),
      changes: [],
      isFirst: false,
    }));
  }

  async searchHistory(
    collection: string,
    globalId?: string,
    options?: DbSearchHistoryOptions,
  ): Promise<[DbEvent[], string?]> {
    const event: DbEvent = {
      system: options?.system || 'mock-system',
      id: 'mock-1234',
      at: new Date(),
      changes: [
        {
          op: ChangeOp.add,
          path: '/name',
          value: `mock ${collection}`,
        },
      ],
    };
    return [[event], undefined];
  }

  async listRelated(
    ref: Ref,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]> {
    // TODO query for global record basics that have the same global id
    const document = {
      system: 'mock-system',
      id: 'mock-1234',
      globalId: '9697ab7e-94f0-452e-9f0a-8e83165f946c',
      name: `mock ${ref.collection}`,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...(options?.withContent && {
        content: { id: 'mock-1234', name: `mock ${ref.collection}` },
      }),
    };
    return [[document], 2];
  }

  async create(
    collection: string,
    document: DocumentInput,
  ): Promise<DbDocument> {
    return {
      ...document,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  async update(ref: Ref, document: DocumentInput): Promise<DbDocument> {
    return {
      ...document,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  async delete(
    { collection, system, id }: Ref,
    options?: DeleteOptions,
  ): Promise<DbDocument> {
    return {
      system,
      id,
      createdAt: new Date(),
      updatedAt: new Date(),
      content: { id, name: `mock ${collection}` },
      deletedAt: options?.deletedAt ? new Date(options?.deletedAt) : new Date(),
    };
  }

  async createEvent(ref: Ref, event: Event | DbEvent): Promise<DbEvent> {
    return {
      ...event,
      system: ref.system,
      id: ref.id,
      at: new Date(),
    };
  }

  async withConnection<T>(
    duringConnection: (conn: DbConnection) => Promise<T>,
  ): Promise<T> {
    return await duringConnection(this);
  }

  async withTransaction<T>(
    duringTransaction: (conn: DbConnection) => Promise<T>,
  ): Promise<T> {
    return await duringTransaction(this);
  }
}
