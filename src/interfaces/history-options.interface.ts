export interface HistoryOptions {
  after?: string;
  before?: string;
  pageSize?: number;
  pageToken?: string;
  asc?: boolean;
}

/** Filters on records' metadata (besides an exact global id, which is passed separately). */
export interface RecordFilters {
  system?: string;
  globalIdPrefix?: string;
  name?: string;
  namePrefix?: string;
}

export interface SearchHistoryOptions extends HistoryOptions, RecordFilters {}

export interface ReplayOptions {
  after?: string;
  before?: string;
  /** Milliseconds to wait after each replayed event. */
  delay?: number;
  /** Replay only the latest state of each record, instead of every change. */
  latest?: boolean;
}

export type ReplayHistoryOptions = ReplayOptions;

export interface ReplaySearchHistoryOptions
  extends ReplayOptions,
    RecordFilters {}

/** Internal options to page through records for replay, ordered by (updatedAt, system, id). */
export interface DbSearchDocumentsOptions extends RecordFilters {
  /** Only records updated (or deleted) at or after this time. */
  updatedAfter?: string;
  /** Only records last updated before this time. */
  updatedBefore?: string;
  pageSize?: number;
  pageToken?: string;
}

/** Internal search options, used by replay. */
export interface DbSearchHistoryOptions extends SearchHistoryOptions {
  /**
   * Only include (all) events of records updated (or deleted) since this time.
   *
   * Unlike `after`, this does not filter the events themselves, so the full
   * history of matching records can be replayed to rebuild their content.
   */
  updatedAfter?: string;
}
