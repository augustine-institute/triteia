import { findCoveringIndex } from './indexes';

describe('findCoveringIndex', () => {
  const spec = {
    table: 'users',
    name: 'users_updatedAt_system_id_idx',
    columns: ['updatedAt', 'system', 'id'],
  };

  it('matches an index with the same leading columns under any name', () => {
    const existing = [
      {
        name: 'other',
        columns: ['updatedat', 'system', 'id', 'x'],
        valid: true,
      },
    ];
    expect(findCoveringIndex(spec, existing)?.name).toBe('other');
  });

  it('does not match an index on fewer or different columns', () => {
    expect(
      findCoveringIndex(spec, [
        { name: 'updatedAt_idx', columns: ['updatedAt'], valid: true },
        { name: 'pk', columns: ['system', 'id', 'updatedAt'], valid: true },
      ]),
    ).toBeUndefined();
  });

  it('does not match an invalid index', () => {
    expect(
      findCoveringIndex(spec, [{ ...spec, valid: false }]),
    ).toBeUndefined();
  });
});
