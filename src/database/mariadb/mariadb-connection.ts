import { Logger, NotFoundException } from '@nestjs/common';
import * as mariadb from 'mariadb';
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

export class MariadbConnection implements DbConnection {
  private readonly logger = new Logger(MariadbConnection.name);

  /**
   * Whether or not to partition tables
   *
   * Note: FKs are not supported on 10.5: https://jira.mariadb.org/browse/MDEV-12483
   */
  private readonly partitioned = process.env?.DB_PARTITIONED === 'true';

  constructor(
    private readonly conn: mariadb.Connection,
    public readonly inTransaction = false,
  ) {}

  async initialize({ id }: CollectionInput): Promise<Collection> {
    // new tables are created with their indexes; existing tables are left as they are
    await this.createDocumentTable(id);
    await this.createEventTable(id);

    const missing: IndexSpec[] = [];
    for (const spec of this.indexSpecs(id)) {
      if (!findCoveringIndex(spec, await this.loadIndexes(spec.table))) {
        missing.push(spec);
      }
    }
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
      const covering = findCoveringIndex(
        spec,
        await this.loadIndexes(spec.table),
      );
      if (covering) {
        indexes.push({ ...spec, name: covering.name, status: 'exists' });
        continue;
      }

      this.logger.log(`Building index ${spec.name} on ${spec.table}`);
      const start = Date.now();
      // online DDL; fails instead of blocking writes if that isn't possible
      await this.conn.query(
        `CREATE INDEX IF NOT EXISTS ${this.conn.escapeId(spec.name)}
         ON ${this.conn.escapeId(spec.table)}
           (${spec.columns.map((c) => this.conn.escapeId(c)).join(', ')})
         ALGORITHM=INPLACE LOCK=NONE`,
      );
      this.logger.log(`Built index ${spec.name} in ${Date.now() - start}ms`);
      indexes.push({ ...spec, status: 'created' });
    }
    return { id, indexes };
  }

  /**
   * Indexes a collection should have, besides primary keys, matching those in the table definitions.
   *
   * Note: InnoDB secondary indexes implicitly end with the primary key (system, id).
   */
  protected indexSpecs(id: string): IndexSpec[] {
    const events = `${id}Events`;
    return [
      ...[
        'globalId',
        'name',
        'date',
        'createdAt',
        'updatedAt',
      ].map((column) => ({ table: id, name: column, columns: [column] })),
      { table: events, name: 'at_system_id', columns: ['at', 'system', 'id'] },
    ];
  }

  /** Indexes on a table, with their columns in order. */
  private async loadIndexes(table: string): Promise<ExistingIndex[]> {
    const rows = await this.conn.query(
      `SELECT index_name AS name,
         GROUP_CONCAT(column_name ORDER BY seq_in_index SEPARATOR ',') AS columns
       FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = ?
       GROUP BY index_name`,
      [table],
    );
    return rows.map((row: { name: string; columns: string }) => ({
      name: row.name,
      columns: row.columns.split(','),
      valid: true,
    }));
  }

  private async tableExists(table: string): Promise<boolean> {
    const rows = await this.conn.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = DATABASE() AND table_name = ?`,
      [table],
    );
    return rows.length > 0;
  }

  async getCollections(): Promise<CollectionSummary[]> {
    const rows = await this.conn.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = DATABASE()
      AND table_name NOT LIKE '%Events'
    `);
    const summaries: CollectionSummary[] = [];
    for (const row of rows) {
      const collection = row.table_name;
      try {
        const counts = await this.conn.query(`
          SELECT system, count(*) as count
          FROM ${this.conn.escapeId(collection)}
          GROUP BY system
        `);
        summaries.push({
          id: collection,
          systems: counts.map((c) => ({
            id: c.system,
            records: Number(c.count),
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
      conditions.push('globalId = ?');
      params.push(globalId);
    } else if (options?.globalIdPrefix) {
      const escaped = options.globalIdPrefix.replace(/[%_\\]/g, '\\$&');
      conditions.push('globalId LIKE ?');
      params.push(`${escaped}%`);
    }

    if (options?.system) {
      conditions.push('system = ?');
      params.push(options.system);
    }

    if (options?.name) {
      conditions.push('name = ?');
      params.push(options.name);
    } else if (options?.namePrefix) {
      const escaped = options.namePrefix.replace(/[%_\\]/g, '\\$&');
      conditions.push('name LIKE ?');
      params.push(`${escaped}%`);
    }

    if (options?.date) {
      conditions.push('date = ?');
      params.push(options.date);
    } else {
      // note: because of rounding, these should be inclusive, which mirrors the behavior of BETWEEN
      if (options?.dateAfter) {
        conditions.push('date >= ?');
        params.push(options.dateAfter);
      }
      if (options?.dateBefore) {
        conditions.push('date <= ?');
        params.push(options.dateBefore);
      }
    }

    if (options?.createdAt) {
      conditions.push('createdAt = ?');
      params.push(options.createdAt);
    } else {
      if (options?.createdAfter) {
        conditions.push('createdAt >= ?');
        params.push(options.createdAfter);
      }
      if (options?.createdBefore) {
        conditions.push('createdAt <= ?');
        params.push(options.createdBefore);
      }
    }

    if (options?.updatedAt) {
      conditions.push('updatedAt = ?');
      params.push(options.updatedAt);
    } else {
      if (options?.updatedAfter) {
        conditions.push('updatedAt >= ?');
        params.push(options.updatedAfter);
      }
      if (options?.updatedBefore) {
        conditions.push('updatedAt <= ?');
        params.push(options.updatedBefore);
      }
    }

    if (!options?.deleted) {
      conditions.push('deletedAt IS NULL');
    }

    const pageSize = Number(options?.pageSize || 100);
    const pageToken = Number(options?.pageToken || 0);

    const results = await this.conn.query(
      `SELECT system, id, globalId, name, date, createdAt, updatedAt, deletedAt
         ${options?.withContent ? ', content' : ''}
       FROM ${this.conn.escapeId(collection)}
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY createdAt ASC
       LIMIT ${pageToken},${pageSize}`,
      params,
    );
    return [
      results,
      results?.length === pageSize ? pageSize + pageToken : undefined,
    ];
  }

  async load(
    { collection, system, id }: Ref,
    deleted?: boolean,
    forUpdate?: boolean,
  ): Promise<DbDocument> {
    const q = `SELECT *
      FROM ${this.conn.escapeId(collection)}
      WHERE system = ? AND id = ?
        ${deleted ? '' : 'AND deletedAt IS NULL'}
      LIMIT 1 ${forUpdate ? 'FOR UPDATE' : ''}`;
    const results = await this.conn.query(q, [system, id]);
    if (!results?.[0]) {
      if (forUpdate && this.inTransaction) {
        // release the lock, so that we don't run into a deadlock with inserts
        // mariadb/mysql locks a block of ids, instead of a single row when it doesn't exist
        await this.conn.commit();
        await this.conn.beginTransaction();
      }
      throw new NotFoundException();
    }
    return results[0];
  }

  async loadHistory(
    { collection, system, id }: Ref,
    options?: HistoryOptions,
  ): Promise<[DbEvent[], string?]> {
    const conditions = ['system = ?', 'id = ?'];
    const params = [system, id];
    const pageSize = Number(options?.pageSize || 100);

    if (options?.pageToken) {
      conditions.push(options?.asc ? 'at > ?' : 'at < ?');
      params.push(options.pageToken);
    }

    if (options?.after) {
      conditions.push('at > ?');
      params.push(options.after);
    }
    if (options?.before) {
      conditions.push('at < ?');
      params.push(options.before);
    }

    const results = await this.conn.query(
      `SELECT *
       FROM ${this.conn.escapeId(`${collection}Events`)}
       WHERE ${conditions.join(' AND ')}
       ORDER BY at ${options?.asc ? 'ASC' : 'DESC'}
       LIMIT ${pageSize}`,
      params,
    );
    return [results, results?.[pageSize - 1]?.at];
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
      // deletes don't always bump updatedAt, so check both
      conditions.push('(d.updatedAt >= ? OR d.deletedAt >= ?)');
      params.push(options.updatedAfter, options.updatedAfter);
    } else if (options?.after) {
      // records can't have events after their last update
      conditions.push('d.updatedAt > ?');
      params.push(options.after);
    }

    if (options?.after) {
      conditions.push('e.at > ?');
      params.push(options.after);
    }
    if (options?.before) {
      conditions.push('e.at < ?');
      params.push(options.before);
    }

    if (options?.pageToken) {
      this.addKeysetCondition(
        conditions,
        params,
        ['e.at', 'e.system', 'e.id'],
        options.pageToken,
        options?.asc ? '>' : '<',
      );
    }

    const pageSize = Number(options?.pageSize || 100);
    const dir = options?.asc ? 'ASC' : 'DESC';

    // Without a selective filter on records, MariaDB may choose to scan every record
    // and sort all of their events for each page (it ignores the LIMIT when ordering joins).
    // Reading events in index order first lets it stop at the page size.
    const selective =
      globalId ||
      options?.globalId ||
      options?.globalIdPrefix ||
      options?.name ||
      options?.namePrefix;
    const join = selective ? 'INNER JOIN' : 'STRAIGHT_JOIN';

    const results: DbEvent[] = await this.conn.query(
      `SELECT e.*
       FROM ${this.conn.escapeId(`${collection}Events`)} e
       ${join} ${this.conn.escapeId(collection)} d
         ON e.system = d.system AND e.id = d.id
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY e.at ${dir}, e.system ${dir}, e.id ${dir}
       LIMIT ${pageSize}`,
      params,
    );
    const last = results?.[pageSize - 1];
    return [results, last ? encodeHistoryCursor(last) : undefined];
  }

  async loadMany(
    collection: string,
    refs: Array<Pick<Ref, 'system' | 'id'>>,
  ): Promise<DbDocument[]> {
    if (!refs.length) {
      return [];
    }
    return await this.conn.query(
      `SELECT system, id, globalId, name, date, createdAt, updatedAt, deletedAt
       FROM ${this.conn.escapeId(collection)}
       WHERE ${refs.map(() => '(system = ? AND id = ?)').join(' OR ')}`,
      refs.flatMap(({ system, id }) => [system, id]),
    );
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
      conditions.push('(d.updatedAt >= ? OR d.deletedAt >= ?)');
      params.push(options.changedAfter, options.changedAfter);
    }
    if (options?.updatedBefore) {
      conditions.push('d.updatedAt < ?');
      params.push(options.updatedBefore);
    }
    if (options?.pageToken) {
      this.addKeysetCondition(
        conditions,
        params,
        ['d.updatedAt', 'd.system', 'd.id'],
        options.pageToken,
        '>',
      );
    }

    const pageSize = Number(options?.pageSize || 100);
    const results: DbDocument[] = await this.conn.query(
      `SELECT d.system, d.id, d.globalId, d.name, d.date, d.content,
         d.createdAt, d.updatedAt, d.deletedAt
       FROM ${this.conn.escapeId(collection)} d
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY d.updatedAt, d.system, d.id
       LIMIT ${pageSize}`,
      params,
    );
    const last = results?.[pageSize - 1];
    return [
      results,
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
    const table = this.conn.escapeId(`${collection}Events`);
    // MIN/MAX of the primary key's last column can be read with a loose index scan
    const rows: Array<DbEvent & { firstAt: Date }> = await this.conn.query(
      `SELECT e.*, m.firstAt
       FROM ${table} e
       INNER JOIN (
         SELECT system, id, MAX(at) AS lastAt, MIN(at) AS firstAt
         FROM ${table}
         WHERE (${refs.map(() => '(system = ? AND id = ?)').join(' OR ')})
           AND at < ?
         GROUP BY system, id
       ) m ON e.system = m.system AND e.id = m.id AND e.at = m.lastAt`,
      [...refs.flatMap(({ system, id }) => [system, id]), before],
    );
    return rows.map(({ firstAt, ...event }) => ({
      ...event,
      isFirst: firstAt.getTime() === event.at.getTime(),
    }));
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
      conditions.push('d.globalId = ?');
      params.push(globalId);
    } else if (options?.globalIdPrefix) {
      conditions.push('d.globalId LIKE ?');
      params.push(`${options.globalIdPrefix.replace(/[%_\\]/g, '\\$&')}%`);
    }

    if (options?.system) {
      conditions.push('d.system = ?');
      params.push(options.system);
    }

    if (options?.name) {
      conditions.push('d.name = ?');
      params.push(options.name);
    } else if (options?.namePrefix) {
      conditions.push('d.name LIKE ?');
      params.push(`${options.namePrefix.replace(/[%_\\]/g, '\\$&')}%`);
    }
  }

  /**
   * Keyset pagination on (time, system, id) columns from a page token.
   *
   * The leading bound on the time column allows an index range scan,
   * since MariaDB doesn't optimize row comparisons.
   */
  private addKeysetCondition(
    conditions: string[],
    params: unknown[],
    [at, system, id]: [string, string, string],
    pageToken: string,
    cmp: '>' | '<',
  ): void {
    const cursor = decodeHistoryCursor(pageToken);
    conditions.push(
      `${at} ${cmp}= ? AND (${at} ${cmp} ? OR (${at} = ? AND
        (${system} ${cmp} ? OR (${system} = ? AND ${id} ${cmp} ?))))`,
    );
    params.push(
      cursor.at,
      cursor.at,
      cursor.at,
      cursor.system,
      cursor.system,
      cursor.id,
    );
  }

  async listRelated(
    { collection, system, id }: Ref,
    options?: ListOptions,
  ): Promise<[DbDocument[], number?]> {
    const conditions = ['d.system = ?', 'd.id = ?'];
    const params = [system, id];
    const pageSize = Number(options?.pageSize || 100);
    const pageToken = Number(options?.pageToken || 0);

    if (options?.system) {
      conditions.push('r.system = ?');
      params.push(options.system);
    }
    if (!options?.deleted) {
      conditions.push('r.deletedAt IS NULL');
    }

    const results = await this.conn.query(
      `SELECT r.system, r.id, r.globalId, r.name, r.date,
         r.createdAt, r.updatedAt, r.deletedAt
         ${options?.withContent ? ', r.content' : ''}
       FROM ${this.conn.escapeId(collection)} d
       INNER JOIN ${this.conn.escapeId(collection)} r
         ON r.globalId = d.globalId AND r.system != d.system
       WHERE ${conditions.join(' AND ')}
       ORDER BY createdAt ASC
       LIMIT ${pageToken},${pageSize}`,
      params,
    );
    return [
      results,
      results?.length === pageSize ? pageSize + pageToken : undefined,
    ];
  }

  async create(collection: string, input: DocumentInput): Promise<DbDocument> {
    const data = this.cleanDocumentInput(input);
    const result = await this.doInsert(collection, data);
    return result?.[0];
  }

  async update(ref: Ref, input: DocumentInput): Promise<DbDocument> {
    const { collection, system, id } = ref;
    const data = this.cleanDocumentInput(input);
    const columns = Object.keys(data).map((k) => this.conn.escapeId(k));

    await this.conn.query(
      `UPDATE ${this.conn.escapeId(collection)}
       SET ${columns.map((c) => `${c} = ?`).join(', ')}
       WHERE system = ? AND id = ?
       LIMIT 1`,
      [...Object.values(data), system, id],
    );
    return this.load(ref, true);
  }

  async delete(ref: Ref, options?: DeleteOptions): Promise<DbDocument> {
    // load existing and 404 if already deleted
    const existing = await this.load(ref, false, true);

    const params: Array<string | Date> = [];
    let deletedAtExpr = 'now()';
    if (options?.deletedAt) {
      deletedAtExpr = '?';
      params.push(this.formatDatetime(options.deletedAt));
    }

    await this.conn.query(
      `UPDATE ${this.conn.escapeId(ref.collection)}
       SET deletedAt = ${deletedAtExpr}
       WHERE system = ? AND id = ?
       LIMIT 1`,
      [...params, ref.system, ref.id],
    );

    return existing;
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

    const result = await this.doInsert(`${collection}Events`, data);
    return result?.[0];
  }

  protected formatDatetime(date: string | Date) {
    return new Date(date).toISOString().replace('T', ' ').replace('Z', '');
  }

  protected async createDocumentTable(id: string) {
    await this.conn.query(
      `CREATE TABLE IF NOT EXISTS ${this.conn.escapeId(id)} (
         system VARCHAR(255) NOT NULL,
         id VARCHAR(255) NOT NULL,
         globalId VARCHAR(255),
         name VARCHAR(255),
         date DATETIME,
         content JSON,
         createdAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         updatedAt TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         deletedAt TIMESTAMP(3) NULL DEFAULT NULL,
         PRIMARY KEY (system, id),
         KEY (globalId),
         KEY (name),
         KEY (date),
         Key (createdAt),
         Key (updatedAt)
       )
       ENGINE=InnoDB DEFAULT CHARSET=utf8
       ${this.partitioned ? 'PARTITION BY KEY (system)' : ''}`,
    );
  }

  protected async createEventTable(id: string) {
    const table = `${id}Events`;
    const constraint = `${id}_fkSystemId`;
    await this.conn.query(
      `CREATE TABLE IF NOT EXISTS ${this.conn.escapeId(table)} (
         system VARCHAR(255) NOT NULL,
         id VARCHAR(255) NOT NULL,
         at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         name VARCHAR(255),
         changes JSON,
         PRIMARY KEY (system, id, at),
         KEY at_system_id (at, system, id),
         CONSTRAINT ${this.conn.escapeId(constraint)} FOREIGN KEY (system, id)
         REFERENCES ${this.conn.escapeId(id)} (system, id)
         ON DELETE CASCADE ON UPDATE CASCADE
       )
       ENGINE=InnoDB DEFAULT CHARSET=utf8
       ${this.partitioned ? 'PARTITION BY KEY (system)' : ''}`,
    );
  }

  private async doInsert(tableName: string, data: Record<string, unknown>) {
    const table = this.conn.escapeId(tableName);
    const columns = Object.keys(data).map((k) => this.conn.escapeId(k));
    return this.conn.query(
      `INSERT INTO ${table} (${columns.join(',')})
       VALUES (${Array(columns.length).fill('?').join(',')})
       RETURNING *
      `,
      Object.values(data),
    );
  }
}
