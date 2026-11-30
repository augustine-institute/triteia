import { Logger, NotFoundException } from '@nestjs/common';

/** An index a collection's tables should have. */
export interface IndexSpec {
  table: string;
  name: string;
  columns: string[];
}

/** An index which exists on a table. */
export interface ExistingIndex {
  name: string;
  columns: string[];
  /** False for e.g. a Postgres index left behind by a failed concurrent build. */
  valid: boolean;
}

export interface IndexStatus {
  table: string;
  /** The name of the existing index, if it was already covered by one. */
  name: string;
  columns: string[];
  status: 'created' | 'exists';
}

/** Result of adding any missing indexes to a collection's tables. */
export interface CollectionMigration {
  id: string;
  indexes: IndexStatus[];
  /**
   * Number of records whose updatedAt was moved forward to their last event or deletion,
   * which older versions could leave behind.
   */
  repairedRecords: number;
}

type LoadIndexes = (table: string) => Promise<ExistingIndex[]>;

/** The tables of a collection. */
export function collectionTables(id: string): string[] {
  return [id, `${id}Events`];
}

export async function assertCollectionExists(
  id: string,
  tableExists: (table: string) => Promise<boolean>,
): Promise<void> {
  for (const table of collectionTables(id)) {
    if (!(await tableExists(table))) {
      throw new NotFoundException(`Collection "${id}" does not exist`);
    }
  }
}

/** Find a usable existing index which starts with the same columns. */
export function findCoveringIndex(
  spec: IndexSpec,
  existing: ExistingIndex[],
): ExistingIndex | undefined {
  const wanted = spec.columns.map((c) => c.toLowerCase());
  return existing.find(
    ({ valid, columns }) =>
      valid &&
      columns.length >= wanted.length &&
      wanted.every((column, i) => columns[i].toLowerCase() === column),
  );
}

/** Load the existing indexes once per table. */
async function loadIndexesByTable(
  specs: IndexSpec[],
  loadIndexes: LoadIndexes,
): Promise<Map<string, ExistingIndex[]>> {
  const byTable = new Map<string, ExistingIndex[]>();
  for (const { table } of specs) {
    if (!byTable.has(table)) {
      byTable.set(table, await loadIndexes(table));
    }
  }
  return byTable;
}

/** Log a warning if a collection's existing tables are missing indexes. */
export async function warnMissingIndexes(
  logger: Logger,
  id: string,
  specs: IndexSpec[],
  loadIndexes: LoadIndexes,
): Promise<void> {
  const byTable = await loadIndexesByTable(specs, loadIndexes);
  const missing = specs.filter(
    (spec) => !findCoveringIndex(spec, byTable.get(spec.table) || []),
  );
  if (missing.length) {
    logger.warn(
      `Collection "${id}" is missing indexes on ${missing
        .map((s) => `${s.table} (${s.columns.join(', ')})`)
        .join(', ')}; use POST /collections/${id}:migrate to add them`,
    );
  }
}

/** Build any indexes which aren't covered by an existing one. */
export async function migrateIndexes(
  logger: Logger,
  specs: IndexSpec[],
  loadIndexes: LoadIndexes,
  build: (spec: IndexSpec, existing: ExistingIndex[]) => Promise<void>,
): Promise<IndexStatus[]> {
  const byTable = await loadIndexesByTable(specs, loadIndexes);
  const statuses: IndexStatus[] = [];
  for (const spec of specs) {
    const existing = byTable.get(spec.table) || [];
    const covering = findCoveringIndex(spec, existing);
    if (covering) {
      statuses.push({ ...spec, name: covering.name, status: 'exists' });
      continue;
    }
    logger.log(`Building index ${spec.name} on ${spec.table}`);
    const start = Date.now();
    await build(spec, existing);
    logger.log(`Built index ${spec.name} in ${Date.now() - start}ms`);
    statuses.push({ ...spec, status: 'created' });
  }
  return statuses;
}
