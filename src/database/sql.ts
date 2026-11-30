/** A LIKE pattern matching values which start with a prefix. */
export function likePrefix(prefix: string): string {
  return `${prefix.replace(/[%_\\]/g, '\\$&')}%`;
}
