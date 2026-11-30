import { Logger, NotFoundException } from '@nestjs/common';
import * as mariadb from 'mariadb';
import {
  Ref,
  ListOptions,
  DeleteOptions,
  HistoryOptions,
  DbSearchHistoryOptions,
  DbSearchDocumentsOptions,
  RecordFilters,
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
  assertCollectionExists,
  migrateIndexes,
  warnMissingIndexes,
} from '../indexes';
import { likePrefix } from '../sql';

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
    await warnMissingIndexes(this.logger, id, this.indexSpecs(id), (table) =>
      this.loadIndexes(table),
    );
    return { id };
  }

  async migrate(id: string): Promise<CollectionMigration> {
    await assertCollectionExists(id, (table) => this.tableExists(table));
    const indexes = await migrateIndexes(
      this.logger,
      this.indexSpecs(id),
      (table) => this.loadIndexes(table),
      async ({ table, name, columns }) => {
        // online DDL; fails instead of blocking writes if that isn't possible
        await this.conn.query(
          `CREATE INDEX IF NOT EXISTS ${this.conn.escapeId(name)}
           ON ${this.conn.escapeId(table)} ${this.columnList(columns)}
           ALGORITHM=INPLACE LOCK=NONE`,
        );
      },
    );
    return { id, indexes, repairedRecords: await this.repairUpdatedAt(id) };
  }

  /**
   * Move updatedAt forward to the record's last event where it's behind.
   *
   * Since 1.6.1, a named event saved without other changes left updatedAt alone.
   * (Deletes already update it here.)
   */
  private async repairUpdatedAt(id: string): Promise<number> {
    // read first, without locking every record; each check is a short primary key range
    // (grouping all events instead sorts the whole table)
    const events = this.conn.escapeId(`${id}Events`);
    const rows: Array<{
      system: string;
      id: string;
      lastAt: Date;
    }> = await this.conn.query(
      `SELECT d.system, d.id,
         (SELECT MAX(at) FROM ${events} e
          WHERE e.system = d.system AND e.id = d.id) AS lastAt
       FROM ${this.conn.escapeId(id)} d
       WHERE EXISTS (
         SELECT 1 FROM ${events} e
         WHERE e.system = d.system AND e.id = d.id AND e.at > d.updatedAt
       )`,
    );
    let repaired = 0;
    for (const row of rows) {
      const result = await this.conn.query(
        `UPDATE ${this.conn.escapeId(id)}
         SET updatedAt = ?
         WHERE system = ? AND id = ? AND updatedAt < ?`,
        [row.lastAt, row.system, row.id, row.lastAt],
      );
      repaired += result.affectedRows;
    }
    if (repaired) {
      this.logger.log(
        `Moved updatedAt forward on ${repaired} records in ${id}`,
      );
    }
    return repaired;
  }

  /**
   * Indexes a collection should have, besides primary keys; also used to create tables.
   *
   * Note: InnoDB secondary indexes implicitly end with the primary key (system, id).
   */
  protected indexSpecs(id: string): IndexSpec[] {
    const columns = ['globalId', 'name', 'date', 'createdAt', 'updatedAt'];
    return [
      ...columns.map((column) => ({
        table: id,
        name: column,
        columns: [column],
      })),
      // for searching/replaying history across records in order
      {
        table: `${id}Events`,
        name: 'at_system_id',
        columns: ['at', 'system', 'id'],
      },
    ];
  }

  private columnList(columns: string[]): string {
    return `(${columns.map((c) => this.conn.escapeId(c)).join(', ')})`;
  }

  /** KEY clauses for a table's indexes. */
  private tableKeys(id: string, table: string): string {
    return this.indexSpecs(id)
      .filter((spec) => spec.table === table)
      .map(
        ({ name, columns }) =>
          `KEY ${this.conn.escapeId(name)} ${this.columnList(columns)},`,
      )
      .join('\n');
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
    const params: unknown[] = [];
    this.addRecordFilters(conditions, params, globalId, options, '');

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

    // events have their own system; only join records to filter by their other fields
    const recordFilters = !!(
      globalId ||
      options?.globalIdPrefix ||
      options?.name ||
      options?.namePrefix
    );
    const joinRecords = recordFilters || !!options?.updatedAfter;
    this.addRecordFilters(
      conditions,
      params,
      globalId,
      options,
      joinRecords ? 'd.' : 'e.',
    );

    if (options?.updatedAfter) {
      conditions.push('d.updatedAt >= ?');
      params.push(options.updatedAfter);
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

    // Without a selective filter on records, read events in `at` order so MariaDB can stop at
    // the page size. Otherwise (as it ignores the LIMIT when planning) it may read and sort
    // every matching event for each page: from every record first when joined, or from the
    // primary key's (system, id, at) prefix when filtering by system.
    const join = recordFilters ? 'INNER JOIN' : 'STRAIGHT_JOIN';
    const hint =
      !joinRecords && options?.system ? 'IGNORE INDEX (PRIMARY)' : '';

    const results: DbEvent[] = await this.conn.query(
      `SELECT e.*
       FROM ${this.conn.escapeId(`${collection}Events`)} e ${hint}
       ${
         joinRecords
           ? `${join} ${this.conn.escapeId(collection)} d
                ON e.system = d.system AND e.id = d.id`
           : ''
       }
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
    const [condition, params] = this.refsCondition(refs);
    return await this.conn.query(
      `SELECT system, id, globalId, name, date, createdAt, updatedAt, deletedAt
       FROM ${this.conn.escapeId(collection)}
       WHERE ${condition}`,
      params,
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

    if (options?.updatedAfter) {
      conditions.push('d.updatedAt >= ?');
      params.push(options.updatedAfter);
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
    const table = this.conn.escapeId(`${collection}Events`);
    const [condition, params] = this.refsCondition(refs);
    // MIN/MAX of the primary key's last column can be read with a loose index scan
    const rows: Array<DbEvent & { firstAt: Date }> = await this.conn.query(
      `SELECT e.*, m.firstAt
       FROM ${table} e
       INNER JOIN (
         SELECT system, id, MAX(at) AS lastAt, MIN(at) AS firstAt
         FROM ${table}
         WHERE (${condition}) AND at < ?
         GROUP BY system, id
       ) m ON e.system = m.system AND e.id = m.id AND e.at = m.lastAt`,
      [...params, before],
    );
    return rows.map(({ firstAt, ...event }) => ({
      ...event,
      isFirst: firstAt.getTime() === event.at.getTime(),
    }));
  }

  /** Filter records by global id, system, and name, with a table alias prefix (e.g. `d.`). */
  private addRecordFilters(
    conditions: string[],
    params: unknown[],
    globalId: string | undefined,
    options: RecordFilters | undefined,
    alias = 'd.',
  ): void {
    if (globalId) {
      conditions.push(`${alias}globalId = ?`);
      params.push(globalId);
    } else if (options?.globalIdPrefix) {
      conditions.push(`${alias}globalId LIKE ?`);
      params.push(likePrefix(options.globalIdPrefix));
    }

    if (options?.system) {
      conditions.push(`${alias}system = ?`);
      params.push(options.system);
    }

    if (options?.name) {
      conditions.push(`${alias}name = ?`);
      params.push(options.name);
    } else if (options?.namePrefix) {
      conditions.push(`${alias}name LIKE ?`);
      params.push(likePrefix(options.namePrefix));
    }
  }

  /** Match any of some records; MariaDB reads these as primary key ranges. */
  private refsCondition(
    refs: Array<Pick<Ref, 'system' | 'id'>>,
  ): [string, unknown[]] {
    return [
      refs.map(() => '(system = ? AND id = ?)').join(' OR '),
      refs.flatMap(({ system, id }) => [system, id]),
    ];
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
    // with milliseconds, like the other timestamps (now() is whole seconds)
    let deletedAtExpr = 'now(3)';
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
         ${this.tableKeys(id, id)}
         PRIMARY KEY (system, id)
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
         ${this.tableKeys(id, table)}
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
