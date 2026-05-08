export interface HistoryOptions {
  after?: string;
  before?: string;
  pageSize?: number;
  pageToken?: string;
  asc?: boolean;
}

export type ReplayHistoryOptions = Omit<
  HistoryOptions,
  'pageSize' | 'pageToken' | 'asc'
>;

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
>;;
