import { Logger, NotFoundException } from '@nestjs/common';
import { Client, PoolClient } from 'pg';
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
import {
  CollectionSummary,
  DbConnection,
  DbDocument,
  DbEvent,
} from '../interfaces';

export class PostgresConnection implements DbConnection {
  private readonly logger = new Logger(PostgresConnection.name);
  private readonly partitioned = process.env?.DB_PARTITIONED === 'true';

  constructor(
    private readonly conn: Client | PoolClient,
    public readonly inTransaction = false,
  ) {}

  async initialize({ id }: CollectionInput): Promise<Collection> {
    await this.createDocumentTable(id);
    await this.createEventTable(id);
    return { id };
  }

  async getCollections(): Promise<CollectionSummary[]> {
    const { rows } = await this.conn.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = current_schema()
      AND table_name NOT LIKE '%Events'
    `);
    const summaries: CollectionSummary[] = [];
    for (const row of rows) {
      const collection = row.table_name;
      try {
        const { rows: counts } = await this.conn.query(`
          SELECT system, count(*) as count
          FROM ${this.conn.escapeIdentifier(collection)}
          GROUP BY system
        `);
        summaries.push({
          id: collection,
          systems: counts.map((c) => ({
            id: c.system,
            records: parseInt(c.count, 10),
          })),
        });
      } catch (err) {
        this.logger.debug(
          `Skipping table "${collection}" as it does not appear to be a triteia collection: ${err.message}`,
        );
      }
    }
    return summaries;
  }

  async list(
    collection: string,
    globalId?: string,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]> {
    const conditions: string[] = [];
    const params: Array<string | Date> = [];

    if (globalId) {
      params.push(globalId);
      conditions.push(`"globalId" = $${params.length}`);
    } else if (options?.globalIdPrefix) {
      const escaped = options.globalIdPrefix.replace(/[%_\\]/g, '\\$&');
      params.push(`${escaped}%`);
      conditions.push(`"globalId" LIKE $${params.length}`);
    }

    if (options?.system) {
      params.push(options.system);
      conditions.push(`system = $${params.length}`);
    }

    if (options?.name) {
      params.push(options.name);
      conditions.push(`name = $${params.length}`);
    } else if (options?.namePrefix) {
      const escaped = options.namePrefix.replace(/[%_\\]/g, '\\$&');
      params.push(`${escaped}%`);
      conditions.push(`name LIKE $${params.length}`);
    }

    if (options?.date) {
      params.push(options.date);
      conditions.push(`date = $${params.length}`);
    } else {
      // note: because of rounding, these should be inclusive, which mirrors the behavior of BETWEEN
      if (options?.dateAfter) {
        params.push(options.dateAfter);
        conditions.push(`date >= $${params.length}`);
      }
      if (options?.dateBefore) {
        params.push(options.dateBefore);
        conditions.push(`date <= $${params.length}`);
      }
    }

    if (options?.createdAt) {
      params.push(options.createdAt);
      conditions.push(`"createdAt" = $${params.length}`);
    } else {
      if (options?.createdAfter) {
        params.push(options.createdAfter);
        conditions.push(`"createdAt" >= $${params.length}`);
      }
      if (options?.createdBefore) {
        params.push(options.createdBefore);
        conditions.push(`"createdAt" <= $${params.length}`);
      }
    }

    if (options?.updatedAt) {
      params.push(options.updatedAt);
      conditions.push(`"updatedAt" = $${params.length}`);
    } else {
      if (options?.updatedAfter) {
        params.push(options.updatedAfter);
        conditions.push(`"updatedAt" >= $${params.length}`);
      }
      if (options?.updatedBefore) {
        params.push(options.updatedBefore);
        conditions.push(`"updatedAt" <= $${params.length}`);
      }
    }

    if (!options?.deleted) {
      conditions.push('"deletedAt" IS NULL');
    }

    const pageSize = Number(options?.pageSize || 100);
    const pageToken = Number(options?.pageToken || 0);

    const { rows } = await this.conn.query(
      `SELECT system, id, "globalId", name, date, "createdAt", "updatedAt", "deletedAt"
         ${options?.withContent ? ', content' : ''}
       FROM ${this.conn.escapeIdentifier(collection)}
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY "createdAt" ASC
       OFFSET ${pageToken}
       LIMIT ${pageSize}`,
      params,
    );
    return [rows, rows.length === pageSize ? pageSize + pageToken : undefined];
  }

  async load(
    { collection, system, id }: Ref,
    deleted?: boolean,
    forUpdate?: boolean,
  ): Promise<DbDocument> {
    const q = `SELECT *
      FROM ${this.conn.escapeIdentifier(collection)}
      WHERE system = $1 AND id = $2
        ${deleted ? '' : 'AND "deletedAt" IS NULL'}
      LIMIT 1 ${forUpdate ? 'FOR UPDATE' : ''}`;
    const { rows } = await this.conn.query(q, [system, id]);
    if (!rows[0]) {
      //if (forUpdate && this.inTransaction) {
      //  // release the lock, so that we don't run into a deadlock with inserts
      //  // mariadb/mysql locks a block of ids, instead of a single row when it doesn't exist, postgres may do the same
      //  await this.conn.query('COMMIT');
      //  await this.conn.query('BEGIN');
      //}
      throw new NotFoundException();
    }
    return rows[0];
  }

  async loadHistory(
    { collection, system, id }: Ref,
    options?: HistoryOptions,
  ): Promise<[DbEvent[], string?]> {
    const conditions = ['system = $1', 'id = $2'];
    const params = [system, id];
    const pageSize = Number(options?.pageSize || 100);

    if (options?.pageToken) {
      params.push(options.pageToken);
      conditions.push(`at ${options?.asc ? '>' : '<'} $${params.length}`);
    }

    if (options?.after) {
      params.push(options.after);
      conditions.push(`at > $${params.length}`);
    }
    if (options?.before) {
      params.push(options.before);
      conditions.push(`at < $${params.length}`);
    }

    const { rows } = await this.conn.query(
      `SELECT *
       FROM ${this.conn.escapeIdentifier(`${collection}Events`)}
       WHERE ${conditions.join(' AND ')}
       ORDER BY at ${options?.asc ? 'ASC' : 'DESC'}
       LIMIT ${pageSize}`,
      params,
    );
    return [rows, rows[pageSize - 1]?.at];
  }

  async searchHistory(
    collection: string,
    globalId?: string,
    options?: SearchHistoryOptions & { updatedAfter?: string },
  ): Promise<[DbEvent[], string?]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    const effectiveGlobalId = globalId || options?.globalId;
    if (effectiveGlobalId) {
      params.push(effectiveGlobalId);
      conditions.push(`d."globalId" = $${params.length}`);
    } else if (options?.globalIdPrefix) {
      const escaped = options.globalIdPrefix.replace(/[%_\\]/g, '\\$&');
      params.push(`${escaped}%`);
      conditions.push(`d."globalId" LIKE $${params.length}`);
    }

    if (options?.system) {
      params.push(options.system);
      conditions.push(`d.system = $${params.length}`);
    }

    if (options?.name) {
      params.push(options.name);
      conditions.push(`d.name = $${params.length}`);
    } else if (options?.namePrefix) {
      const escaped = options.namePrefix.replace(/[%_\\]/g, '\\$&');
      params.push(`${escaped}%`);
      conditions.push(`d.name LIKE $${params.length}`);
    }

    const updatedAfter = options?.updatedAfter || options?.after;
    if (updatedAfter) {
      params.push(updatedAfter);
      conditions.push(`d."updatedAt" > $${params.length}`);
    }

    if (options?.after) {
      params.push(options.after);
      conditions.push(`e.at > $${params.length}`);
    }
    if (options?.before) {
      params.push(options.before);
      conditions.push(`e.at < $${params.length}`);
    }

    const pageSize = Number(options?.pageSize || 100);
    const pageToken = Number(options?.pageToken || 0);

    const { rows } = await this.conn.query(
      `SELECT e.*
       FROM ${this.conn.escapeIdentifier(`${collection}Events`)} e
       INNER JOIN ${this.conn.escapeIdentifier(collection)} d
         ON e.system = d.system AND e.id = d.id
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY e.at ${options?.asc ? 'ASC' : 'DESC'}
       OFFSET ${pageToken}
       LIMIT ${pageSize}`,
      params,
    );
    return [
      rows,
      rows.length === pageSize ? String(pageSize + pageToken) : undefined,
    ];
  }

  async listRelated(
    { collection, system, id }: Ref,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]> {
    const conditions = ['d.system = $1', 'd.id = $2'];
    const params = [system, id];
    const pageSize = Number(options?.pageSize || 100);
    const pageToken = Number(options?.pageToken || 0);

    if (options?.system) {
      params.push(options.system);
      conditions.push('r.system = $3');
    }
    if (!options?.deleted) {
      conditions.push('r."deletedAt" IS NULL');
    }

    const { rows } = await this.conn.query(
      `SELECT r.system, r.id, r."globalId", r.name, r.date,
         r."createdAt", r."updatedAt", r."deletedAt"
         ${options?.withContent ? ', r.content' : ''}
       FROM ${this.conn.escapeIdentifier(collection)} d
       INNER JOIN ${this.conn.escapeIdentifier(collection)} r
         ON r."globalId" = d."globalId" AND r.system != d.system
       WHERE ${conditions.join(' AND ')}
       ORDER BY "createdAt" ASC
       OFFSET ${pageToken}
       LIMIT ${pageSize}`,
      params,
    );
    return [rows, rows.length === pageSize ? pageSize + pageToken : undefined];
  }

  async create(collection: string, input: DocumentInput): Promise<DbDocument> {
    const data = this.cleanDocumentInput(input);
    return await this.doInsert(collection, data);
  }

  async update(ref: Ref, input: DocumentInput): Promise<DbDocument> {
    const { collection, system, id } = ref;

    const data = this.cleanDocumentInput(input);
    if (data.system === ref.system) delete data.system;
    if (data.id === ref.id) delete data.id;
    if (!data.updatedAt) data.updatedAt = new Date();

    const columns = Object.keys(data).map((k) => this.conn.escapeIdentifier(k));

    const { rows } = await this.conn.query(
      `UPDATE ${this.conn.escapeIdentifier(collection)}
       SET ${columns.map((c, i) => `${c} = $${i + 3}`).join(', ')}
       WHERE system = $1 AND id = $2
       RETURNING *`,
      [system, id, ...Object.values(data)],
    );
    return rows[0];
  }

  async delete(ref: Ref, options?: DeleteOptions): Promise<DbDocument> {
    const params: Array<string | Date> = [ref.system, ref.id];

    let deletedAtExpr = 'now()';
    if (options?.deletedAt) {
      deletedAtExpr = '$3';
      params.push(this.formatDatetime(options.deletedAt));
    }

    const { rows } = await this.conn.query(
      `UPDATE ${this.conn.escapeIdentifier(ref.collection)}
       SET "deletedAt" = ${deletedAtExpr}
       WHERE system = $1 AND id = $2
         AND "deletedAt" IS NULL
       RETURNING *`,
      params,
    );

    if (!rows[0]) {
      throw new NotFoundException();
    }
    return rows[0];
  }

  protected cleanDocumentInput(input: DocumentInput) {
    const data: Record<string, unknown> = {
      ...input,
      ...(input.createdAt && {
        createdAt: this.formatDatetime(input.createdAt),
      }),
      ...(input.updatedAt && {
        updatedAt: this.formatDatetime(input.updatedAt),
      }),
      ...(input.deletedAt && {
        deletedAt: this.formatDatetime(input.deletedAt),
      }),
    };
    return data;
  }

  async createEvent(ref: Ref, event: Event | DbEvent): Promise<DbEvent> {
    const { collection, system, id } = ref;
    const data = {
      system,
      id,
      changes: JSON.stringify(event.changes),
      at: this.formatDatetime(event.at),
      ...(event.name && { name: event.name }),
    };

    return await this.doInsert(`${collection}Events`, data);
  }

  protected formatDatetime(date: string | Date) {
    return date instanceof Date ? date : new Date(date);
  }

  protected async createDocumentTable(id: string) {
    const table = this.conn.escapeIdentifier(id);
    await this.conn.query(
      `CREATE TABLE IF NOT EXISTS ${table} (
         "system" VARCHAR(255) NOT NULL,
         "id" VARCHAR(255) NOT NULL,
         "globalId" VARCHAR(255),
         "name" VARCHAR(255),
         "date" TIMESTAMP,
         "content" JSON,
         "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         "deletedAt" TIMESTAMP(3) NULL DEFAULT NULL,
         PRIMARY KEY ("system", "id")
       )
       ${this.partitioned ? 'PARTITION BY LIST ("system")' : ''}`,
    );
    for (const name of ['globalId', 'name', 'date', 'createdAt', 'updatedAt']) {
      await this.conn.query(
        `CREATE INDEX IF NOT EXISTS "${name}_idx" ON ${table} ("${name}")`,
      );
    }
  }

  protected async createEventTable(id: string) {
    const table = `${id}Events`;
    const constraint = `${id}_fkSystemId`;
    await this.conn.query(
      `CREATE TABLE IF NOT EXISTS ${this.conn.escapeIdentifier(table)} (
         "system" VARCHAR(255) NOT NULL,
         "id" VARCHAR(255) NOT NULL,
         "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         "name" VARCHAR(255),
         "changes" JSON,
         PRIMARY KEY ("system", "id", "at"),
         CONSTRAINT ${this.conn.escapeIdentifier(constraint)}
           FOREIGN KEY ("system", "id")
           REFERENCES ${this.conn.escapeIdentifier(id)} ("system", "id")
           ON DELETE CASCADE
           ON UPDATE CASCADE
       )
       ${this.partitioned ? 'PARTITION BY LIST ("system")' : ''}`,
    );
  }

  private async doInsert(tableName: string, data: Record<string, unknown>) {
    const table = this.conn.escapeIdentifier(tableName);
    const columns = Object.keys(data).map((k) => this.conn.escapeIdentifier(k));
    const values = columns.map((_, i) => `$${i + 1}`);
    const { rows } = await this.conn.query(
      `INSERT INTO ${table} (${columns.join(',')})
       VALUES (${values.join(',')})
       RETURNING *
      `,
      Object.values(data),
    );
    return rows[0];
  }
}
