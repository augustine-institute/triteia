import { BadRequestException } from '@nestjs/common';

/**
 * Position of an event within a history search, ordered by (at, system, id).
 *
 * Used for keyset pagination, which stays fast regardless of how deep the
 * page is (unlike OFFSET), and is stable when events share a timestamp.
 */
export interface HistoryCursor {
  at: Date;
  system: string;
  id: string;
}

export function encodeHistoryCursor({ at, system, id }: HistoryCursor): string {
  const json = JSON.stringify([new Date(at).toISOString(), system, id]);
  return Buffer.from(json, 'utf8').toString('base64url');
}

export function decodeHistoryCursor(token: string): HistoryCursor {
  try {
    const [at, system, id] = JSON.parse(
      Buffer.from(token, 'base64url').toString('utf8'),
    );
    const date = new Date(at);
    if (
      typeof at === 'string' &&
      typeof system === 'string' &&
      typeof id === 'string' &&
      !isNaN(date.getTime())
    ) {
      return { at: date, system, id };
    }
  } catch {
    // fall through to the bad request
  }
  throw new BadRequestException('Invalid pageToken');
}
