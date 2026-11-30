import {
  ArgumentMetadata,
  BadRequestException,
  Injectable,
  PipeTransform,
} from '@nestjs/common';

/**
 * Query options which are booleans.
 *
 * Query values are always strings, so without parsing, "false" is truthy.
 */
export const BOOLEAN_QUERY_OPTIONS = [
  'asc',
  'deleted',
  'withContent',
  'merge',
  'latest',
];

/** Parses boolean query options, e.g. `?asc=false`, and rejects invalid values. */
@Injectable()
export class QueryBooleansPipe implements PipeTransform {
  transform(value: unknown, { type, data }: ArgumentMetadata): unknown {
    if (type !== 'query') {
      return value;
    }
    if (data) {
      // a single query param, e.g. @Query('asc')
      return BOOLEAN_QUERY_OPTIONS.includes(data)
        ? parseBoolean(data, value)
        : value;
    }
    if (!value || typeof value !== 'object') {
      return value;
    }
    const query = { ...(value as Record<string, unknown>) };
    for (const name of BOOLEAN_QUERY_OPTIONS) {
      if (name in query) {
        query[name] = parseBoolean(name, query[name]);
      }
    }
    return query;
  }
}

export function parseBoolean(
  name: string,
  value: unknown,
): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (value === 'true' || value === '1') {
    return true;
  }
  if (value === 'false' || value === '0') {
    return false;
  }
  throw new BadRequestException(
    `Invalid value for "${name}"; expected true or false`,
  );
}
