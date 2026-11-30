export interface HistoryOptions {
  after?: string;
  before?: string;
  pageSize?: number;
  pageToken?: string;
  asc?: boolean;
}

interface LatestReplayOption {
  /** Replay only the latest state of each record, instead of every change. */
  latest?: boolean;
}

export type ReplayHistoryOptions = Omit<
  HistoryOptions,
  'pageSize' | 'pageToken' | 'asc'
> &
  LatestReplayOption;

export interface SearchHistoryOptions {
  system?: string;
  globalId?: string;
  globalIdPrefix?: string;
  name?: string;
  namePrefix?: string;
  after?: string;
  before?: string;
  pageSize?: number;
  pageToken?: string;
  asc?: boolean;
}

export type ReplaySearchHistoryOptions = Omit<
  SearchHistoryOptions,
  'pageSize' | 'pageToken' | 'asc'
> &
  LatestReplayOption;

/** Internal options to page through records for replay, ordered by (updatedAt, system, id). */
export interface DbSearchDocumentsOptions {
  system?: string;
  globalIdPrefix?: string;
  name?: string;
  namePrefix?: string;
  /** Only records updated or deleted at or after this time. */
  changedAfter?: string;
  /** Only records last updated before this time. */
  updatedBefore?: string;
  pageSize?: number;
  pageToken?: string;
}

/** Internal search options, used by replay. */
export interface DbSearchHistoryOptions extends SearchHistoryOptions {
  /**
   * Only include (all) events of records updated or deleted since this time.
   *
   * Unlike `after`, this does not filter the events themselves, so the full
   * history of matching records can be replayed to rebuild their content.
   */
  updatedAfter?: string;
}
