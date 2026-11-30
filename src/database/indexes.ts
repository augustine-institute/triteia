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
