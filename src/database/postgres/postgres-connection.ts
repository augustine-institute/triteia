import { Logger, NotFoundException } from '@nestjs/common';
import { Client, PoolClient } from 'pg';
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
import {
  CollectionSummary,
  DbConnection,
  DbDocument,
  DbEvent,
  DbLastEvent,
} from '../interfaces';
import { decodeHistoryCursor, encodeHistoryCursor } from '../history-cursor';
import {
  CollectionMigration,
  ExistingIndex,
  IndexSpec,
  IndexStatus,
  findCoveringIndex,
} from '../indexes';

export class PostgresConnection implements DbConnection {
  private readonly logger = new Logger(PostgresConnection.name);
  private readonly partitioned = process.env?.DB_PARTITIONED === 'true';

  constructor(
    private readonly conn: Client | PoolClient,
    public readonly inTransaction = false,
  ) {}

  async initialize({ id }: CollectionInput): Promise<Collection> {
    const existed = new Set<string>();
    for (const table of [id, `${id}Events`]) {
      if (await this.tableExists(table)) {
        existed.add(table);
      }
    }
    await this.createDocumentTable(id);
    await this.createEventTable(id);

    // Index only new tables here; on existing tables, building an index can take a long time
    // and block writes (within this transaction), so that is left to migrate.
    const specs = this.indexSpecs(id);
    for (const spec of specs.filter((s) => !existed.has(s.table))) {
      await this.createIndex(spec, false);
    }
    const missing = await this.findMissingIndexes(
      specs.filter((s) => existed.has(s.table)),
    );
    if (missing.length) {
      this.logger.warn(
        `Collection "${id}" is missing indexes on ${missing
          .map((s) => `${s.table} (${s.columns.join(', ')})`)
          .join(', ')}; use POST /collections/${id}:migrate to add them`,
      );
    }
    return { id };
  }

  async migrate(id: string): Promise<CollectionMigration> {
    for (const table of [id, `${id}Events`]) {
      if (!(await this.tableExists(table))) {
        throw new NotFoundException(`Collection "${id}" does not exist`);
      }
    }

    const indexes: IndexStatus[] = [];
    for (const spec of this.indexSpecs(id)) {
      const existing = await this.loadIndexes(spec.table);
      const covering = findCoveringIndex(spec, existing);
      if (covering) {
        indexes.push({ ...spec, name: covering.name, status: 'exists' });
        continue;
      }

      // concurrent builds aren't supported on partitioned tables
      const concurrently = !(await this.isPartitioned(spec.table));
      if (!concurrently) {
        this.logger.warn(
          `Building index ${spec.name} on partitioned table ${spec.table}, which blocks writes until finished`,
        );
      }
      // a failed concurrent build leaves an invalid index, which IF NOT EXISTS would skip
      if (existing.some((index) => index.name === spec.name && !index.valid)) {
        this.logger.warn(`Rebuilding invalid index ${spec.name}`);
        await this.conn.query(
          `DROP INDEX ${concurrently ? 'CONCURRENTLY' : ''} IF EXISTS
           ${this.conn.escapeIdentifier(spec.name)}`,
        );
      }

      this.logger.log(`Building index ${spec.name} on ${spec.table}`);
      const start = Date.now();
      await this.createIndex(spec, concurrently);
      this.logger.log(`Built index ${spec.name} in ${Date.now() - start}ms`);
      indexes.push({ ...spec, status: 'created' });
    }
    return { id, indexes };
  }

  /** Indexes a collection should have, besides primary keys. */
  protected indexSpecs(id: string): IndexSpec[] {
    const spec = (table: string, columns: string[]): IndexSpec => ({
      table,
      // index names are unique per schema in postgres
      name: `${table}_${columns.join('_')}_idx`,
      columns,
    });
    return [
      spec(id, ['globalId']),
      spec(id, ['name']),
      spec(id, ['date']),
      spec(id, ['createdAt']),
      // also covers filtering by updatedAt; for paging records in order of last update
      spec(id, ['updatedAt', 'system', 'id']),
      // for searching/replaying history across records in order
      spec(`${id}Events`, ['at', 'system', 'id']),
    ];
  }

  private async createIndex(
    { table, name, columns }: IndexSpec,
    concurrently: boolean,
  ): Promise<void> {
    await this.conn.query(
      `CREATE INDEX ${concurrently ? 'CONCURRENTLY' : ''} IF NOT EXISTS
         ${this.conn.escapeIdentifier(name)}
       ON ${this.conn.escapeIdentifier(table)}
         (${columns.map((c) => this.conn.escapeIdentifier(c)).join(', ')})`,
    );
  }

  private async findMissingIndexes(specs: IndexSpec[]): Promise<IndexSpec[]> {
    const missing: IndexSpec[] = [];
    for (const spec of specs) {
      if (!findCoveringIndex(spec, await this.loadIndexes(spec.table))) {
        missing.push(spec);
      }
    }
    return missing;
  }

  /** Plain (non-partial, non-expression) indexes on a table, with their columns in order. */
  private async loadIndexes(table: string): Promise<ExistingIndex[]> {
    const { rows } = await this.conn.query<ExistingIndex>(
      `SELECT i.relname AS name, ix.indisvalid AS valid,
         ARRAY(
           SELECT a.attname::text
           FROM unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
           INNER JOIN pg_attribute a
             ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
           ORDER BY k.ord
         ) AS columns
       FROM pg_index ix
       INNER JOIN pg_class i ON i.oid = ix.indexrelid
       WHERE ix.indrelid = to_regclass(quote_ident($1))
         AND ix.indpred IS NULL
         AND ix.indexprs IS NULL`,
      [table],
    );
    return rows;
  }

  private async tableExists(table: string): Promise<boolean> {
    const {
      rows,
    } = await this.conn.query(
      'SELECT to_regclass(quote_ident($1)) IS NOT NULL AS exists',
      [table],
    );
    return rows[0].exists;
  }

  private async isPartitioned(table: string): Promise<boolean> {
    const {
      rows,
    } = await this.conn.query(
      `SELECT relkind FROM pg_class WHERE oid = to_regclass(quote_ident($1))`,
      [table],
    );
    return rows[0]?.relkind === 'p';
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
    options?: DbSearchHistoryOptions,
  ): Promise<[DbEvent[], string?]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    this.addRecordFilters(
      conditions,
      params,
      globalId || options?.globalId,
      options,
    );

    if (options?.updatedAfter) {
      // deletes don't bump "updatedAt", so check both
      params.push(options.updatedAfter);
      conditions.push(
        `(d."updatedAt" >= $${params.length} OR d."deletedAt" >= $${params.length})`,
      );
    } else if (options?.after) {
      // records can't have events after their last update
      params.push(options.after);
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

    if (options?.pageToken) {
      // keyset pagination, which can use the (at, system, id) index
      this.addKeysetCondition(
        conditions,
        params,
        '(e.at, e.system, e.id)',
        options.pageToken,
        options?.asc ? '>' : '<',
      );
    }

    const pageSize = Number(options?.pageSize || 100);
    const dir = options?.asc ? 'ASC' : 'DESC';

    const { rows } = await this.conn.query<DbEvent>(
      `SELECT e.*
       FROM ${this.conn.escapeIdentifier(`${collection}Events`)} e
       INNER JOIN ${this.conn.escapeIdentifier(collection)} d
         ON e.system = d.system AND e.id = d.id
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY e.at ${dir}, e.system ${dir}, e.id ${dir}
       LIMIT ${pageSize}`,
      params,
    );
    const last = rows[pageSize - 1];
    return [rows, last ? encodeHistoryCursor(last) : undefined];
  }

  async loadMany(
    collection: string,
    refs: Array<Pick<Ref, 'system' | 'id'>>,
  ): Promise<DbDocument[]> {
    if (!refs.length) {
      return [];
    }
    const { rows } = await this.conn.query<DbDocument>(
      `SELECT d.system, d.id, d."globalId", d.name, d.date,
         d."createdAt", d."updatedAt", d."deletedAt"
       FROM ${this.conn.escapeIdentifier(collection)} d
       INNER JOIN unnest($1::text[], $2::text[]) AS r(system, id)
         ON d.system = r.system AND d.id = r.id`,
      [refs.map((r) => r.system), refs.map((r) => r.id)],
    );
    return rows;
  }

  async searchDocuments(
    collection: string,
    globalId?: string,
    options?: DbSearchDocumentsOptions,
  ): Promise<[DbDocument[], string?]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    this.addRecordFilters(conditions, params, globalId, options);

    if (options?.changedAfter) {
      params.push(options.changedAfter);
      conditions.push(
        `(d."updatedAt" >= $${params.length} OR d."deletedAt" >= $${params.length})`,
      );
    }
    if (options?.updatedBefore) {
      params.push(options.updatedBefore);
      conditions.push(`d."updatedAt" < $${params.length}`);
    }
    if (options?.pageToken) {
      // keyset pagination, which can use the ("updatedAt", system, id) index
      this.addKeysetCondition(
        conditions,
        params,
        '(d."updatedAt", d.system, d.id)',
        options.pageToken,
        '>',
      );
    }

    const pageSize = Number(options?.pageSize || 100);
    const { rows } = await this.conn.query<DbDocument>(
      `SELECT d.system, d.id, d."globalId", d.name, d.date, d.content,
         d."createdAt", d."updatedAt", d."deletedAt"
       FROM ${this.conn.escapeIdentifier(collection)} d
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY d."updatedAt", d.system, d.id
       LIMIT ${pageSize}`,
      params,
    );
    const last = rows[pageSize - 1];
    return [
      rows,
      last
        ? encodeHistoryCursor({ ...last, at: last.updatedAt as Date })
        : undefined,
    ];
  }

  async loadLastEvents(
    collection: string,
    refs: Array<Pick<Ref, 'system' | 'id'>>,
    before: string,
  ): Promise<DbLastEvent[]> {
    if (!refs.length) {
      return [];
    }
    const table = this.conn.escapeIdentifier(`${collection}Events`);
    // each lookup is a short backwards scan of the primary key
    const { rows } = await this.conn.query<DbLastEvent>(
      `SELECT e.*, NOT EXISTS (
           SELECT 1 FROM ${table} p
           WHERE p.system = e.system AND p.id = e.id AND p.at < e.at
         ) AS "isFirst"
       FROM unnest($1::text[], $2::text[]) AS r(system, id)
       CROSS JOIN LATERAL (
         SELECT * FROM ${table} x
         WHERE x.system = r.system AND x.id = r.id AND x.at < $3
         ORDER BY x.at DESC
         LIMIT 1
       ) e`,
      [refs.map((r) => r.system), refs.map((r) => r.id), before],
    );
    return rows;
  }

  /** Filter records (aliased as `d`) by global id, system, and name. */
  private addRecordFilters(
    conditions: string[],
    params: unknown[],
    globalId: string | undefined,
    options?: {
      system?: string;
      globalIdPrefix?: string;
      name?: string;
      namePrefix?: string;
    },
  ): void {
    if (globalId) {
      params.push(globalId);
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
  }

  /** Keyset pagination with a row comparison on (time, system, id) columns. */
  private addKeysetCondition(
    conditions: string[],
    params: unknown[],
    columns: string,
    pageToken: string,
    cmp: '>' | '<',
  ): void {
    const cursor = decodeHistoryCursor(pageToken);
    params.push(cursor.at, cursor.system, cursor.id);
    const n = params.length;
    conditions.push(`${columns} ${cmp} ($${n - 2}, $${n - 1}, $${n})`);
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
