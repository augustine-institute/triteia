export interface HistoryOptions {
  pageSize?: number;
  pageToken?: string;
  asc?: boolean;
  before?: string;
  after?: string;
}

export interface SearchHistoryOptions {
  system?: string;
  globalId?: string;
  globalIdPrefix?: string;
  name?: string;
  namePrefix?: string;
  before?: string;
  after?: string;
  pageSize?: number;
  pageToken?: number;
  asc?: boolean;
}
