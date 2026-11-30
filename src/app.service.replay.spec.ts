import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service';
import { DatabaseModule, DatabaseService } from './database';
import { DbDocument, DbEvent } from './database/interfaces';
import { AppEvents } from './events/app.events';
import { ChangeOp } from './schema';

describe('AppService replay', () => {
  let service: AppService;
  let db: DatabaseService;
  let appEvents: AppEvents;
  let emitted: Array<{
    op: string;
    uri: string;
    content: unknown;
    at: Date;
    event?: unknown;
    replay?: boolean;
  }>;

  const collection = 'tests';
  const t = (n: number) => new Date(Date.UTC(2024, 0, 1, 0, 0, n));

  const doc = (id: string, extra?: Partial<DbDocument>): DbDocument => ({
    system: 'sys',
    id,
    createdAt: t(0),
    updatedAt: t(100),
    deletedAt: null,
    ...extra,
  });

  const event = (id: string, at: Date, name: string): DbEvent => ({
    system: 'sys',
    id,
    at,
    changes: [{ op: ChangeOp.add, path: '/name', value: name }],
  });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [DatabaseModule.register('mockdb')],
      providers: [AppService, AppEvents],
    }).compile();

    service = module.get(AppService);
    db = module.get(DatabaseService);
    appEvents = module.get(AppEvents);

    emitted = [];
    appEvents.on('document', async ({ op, document, replay }) => {
      emitted.push({
        op,
        uri: document.uri,
        content: document.content,
        at: document.updatedAt,
        event: document.event,
        replay,
      });
    });
  });

  it('flags replayed events', async () => {
    jest
      .spyOn(db, 'searchHistory')
      .mockResolvedValue([[event('a', t(1), 'a1')], undefined]);
    jest.spyOn(db, 'loadMany').mockResolvedValue([doc('a')]);

    await service.replaySearchHistory(collection);

    expect(emitted).toEqual([expect.objectContaining({ replay: true })]);
  });

  describe('latest', () => {
    const lastEvent = (id: string, at: Date, isFirst: boolean) => ({
      ...event(id, at, `${id}-last`),
      isFirst,
    });

    it('emits the current state of each record with its last event', async () => {
      const searchDocuments = jest
        .spyOn(db, 'searchDocuments')
        .mockResolvedValue([
          [
            doc('a', { updatedAt: t(1), content: { name: 'a-now' } }),
            doc('b', {
              updatedAt: t(2),
              deletedAt: t(3),
              content: { name: 'b' },
            }),
            doc('c', { updatedAt: t(4), content: { name: 'c-now' } }),
            doc('d', { updatedAt: t(5), content: {} }),
          ],
          undefined,
        ]);
      const loadLastEvents = jest
        .spyOn(db, 'loadLastEvents')
        .mockResolvedValue([
          lastEvent('a', t(1), false),
          lastEvent('c', t(4), true),
        ]);
      const searchHistory = jest.spyOn(db, 'searchHistory');

      const result = await service.replaySearchHistory(collection, 'g1', {
        system: 'sys',
        after: t(1).toISOString(),
        latest: true,
      });

      expect(searchHistory).not.toHaveBeenCalled();
      expect(searchDocuments).toHaveBeenCalledWith(
        collection,
        'g1',
        expect.objectContaining({
          system: 'sys',
          changedAfter: t(1).toISOString(),
          updatedBefore: expect.any(String),
          pageSize: 1000,
        }),
      );
      // deleted records don't need their last event
      expect(loadLastEvents.mock.calls[0][1]).toEqual([
        { system: 'sys', id: 'a' },
        { system: 'sys', id: 'c' },
        { system: 'sys', id: 'd' },
      ]);
      expect(emitted.map(({ op, uri, content }) => [op, uri, content])).toEqual(
        [
          ['updated', '/tests/sys/a', { name: 'a-now' }],
          ['deleted', '/tests/sys/b', { name: 'b' }],
          ['created', '/tests/sys/c', { name: 'c-now' }],
          ['created', '/tests/sys/d', {}],
        ],
      );
      expect(emitted[0].event).toEqual(
        expect.not.objectContaining({ isFirst: expect.anything() }),
      );
      expect(emitted[0].event).toEqual(expect.objectContaining({ at: t(1) }));
      expect(emitted[1].at).toEqual(t(3));
      expect(emitted[3].event).toBeUndefined();
      expect(emitted.every((e) => e.replay)).toBe(true);
      expect(result).toEqual({ replayed: 4 });
    });

    it('pages through records', async () => {
      const searchDocuments = jest
        .spyOn(db, 'searchDocuments')
        .mockResolvedValueOnce([[doc('a')], 'next'])
        .mockResolvedValueOnce([[doc('b')], undefined]);
      jest.spyOn(db, 'loadLastEvents').mockResolvedValue([]);

      const result = await service.replaySearchHistory(collection, undefined, {
        latest: true,
      });

      expect(searchDocuments).toHaveBeenCalledTimes(2);
      expect(searchDocuments.mock.calls[1][2]?.pageToken).toBe('next');
      expect(result).toEqual({ replayed: 2 });
    });

    it('rejects `before`', async () => {
      await expect(
        service.replaySearchHistory(collection, undefined, {
          latest: true,
          before: t(1).toISOString(),
        }),
      ).rejects.toThrow('`before` is not supported');
    });

    it('replays a single record', async () => {
      const ref = { collection, system: 'sys', id: 'a' };
      jest
        .spyOn(db, 'load')
        .mockResolvedValue(doc('a', { content: { name: 'a-now' } }));
      jest
        .spyOn(db, 'loadLastEvents')
        .mockResolvedValue([lastEvent('a', t(100), false)]);
      const loadHistory = jest.spyOn(db, 'loadHistory');

      const result = await service.replayHistory(ref, undefined, {
        latest: true,
      });

      expect(loadHistory).not.toHaveBeenCalled();
      expect(result).toEqual({ replayed: 1 });
      expect(emitted).toEqual([
        expect.objectContaining({ op: 'updated', content: { name: 'a-now' } }),
      ]);
    });

    it('skips a single record unchanged since `after`', async () => {
      const ref = { collection, system: 'sys', id: 'a' };
      jest.spyOn(db, 'load').mockResolvedValue(doc('a', { updatedAt: t(1) }));
      const loadLastEvents = jest.spyOn(db, 'loadLastEvents');

      const result = await service.replayHistory(ref, undefined, {
        latest: true,
        after: t(2).toISOString(),
      });

      expect(result).toEqual({ replayed: 0 });
      expect(loadLastEvents).not.toHaveBeenCalled();
    });
  });

  describe('replaySearchHistory', () => {
    it('emits deletes in order, and never for records that are not deleted', async () => {
      const docs = [doc('a'), doc('b', { deletedAt: t(3) })];
      jest
        .spyOn(db, 'searchHistory')
        .mockResolvedValue([
          [
            event('a', t(1), 'a1'),
            event('b', t(2), 'b1'),
            event('a', t(4), 'a2'),
          ],
          undefined,
        ]);
      const loadMany = jest.spyOn(db, 'loadMany').mockResolvedValue(docs);

      const result = await service.replaySearchHistory(collection);

      expect(loadMany).toHaveBeenCalledTimes(1);
      expect(emitted.map(({ op, uri }) => [op, uri])).toEqual([
        ['created', '/tests/sys/a'],
        ['created', '/tests/sys/b'],
        ['deleted', '/tests/sys/b'],
        ['updated', '/tests/sys/a'],
      ]);
      expect(emitted[2].content).toEqual({ name: 'b1' });
      expect(emitted[3].content).toEqual({ name: 'a2' });
      expect(result).toEqual({ replayed: 4 });
    });

    it('pages with keyset tokens and only loads unseen records', async () => {
      const searchHistory = jest
        .spyOn(db, 'searchHistory')
        .mockResolvedValueOnce([[event('a', t(1), 'a1')], 'next'])
        .mockResolvedValueOnce([
          [event('a', t(2), 'a2'), event('b', t(3), 'b1')],
          undefined,
        ]);
      const loadMany = jest
        .spyOn(db, 'loadMany')
        .mockImplementation(async (_, refs) => refs.map((r) => doc(r.id)));

      await service.replaySearchHistory(collection, undefined, {
        system: 'sys',
      });

      expect(searchHistory).toHaveBeenCalledTimes(2);
      expect(searchHistory.mock.calls[0][2]).toEqual(
        expect.objectContaining({ system: 'sys', asc: true, pageSize: 1000 }),
      );
      expect(searchHistory.mock.calls[1][2]?.pageToken).toBe('next');
      expect(loadMany.mock.calls.map((c) => c[1])).toEqual([
        [{ system: 'sys', id: 'a' }],
        [{ system: 'sys', id: 'b' }],
      ]);
      expect(emitted.map(({ op }) => op)).toEqual([
        'created',
        'updated',
        'created',
      ]);
    });

    it('rebuilds content from earlier events but only emits those after `after`', async () => {
      const searchHistory = jest
        .spyOn(db, 'searchHistory')
        .mockResolvedValue([
          [event('a', t(1), 'a1'), event('a', t(5), 'a2')],
          undefined,
        ]);
      jest.spyOn(db, 'loadMany').mockResolvedValue([doc('a')]);

      await service.replaySearchHistory(collection, undefined, {
        after: t(2).toISOString(),
      });

      expect(searchHistory.mock.calls[0][2]).toEqual(
        expect.objectContaining({ updatedAfter: t(2).toISOString() }),
      );
      expect(searchHistory.mock.calls[0][2]?.after).toBeUndefined();
      expect(emitted).toEqual([
        expect.objectContaining({ op: 'updated', content: { name: 'a2' } }),
      ]);
    });

    it('does not emit deletes at or after `before`', async () => {
      jest
        .spyOn(db, 'searchHistory')
        .mockResolvedValue([[event('a', t(1), 'a1')], undefined]);
      jest
        .spyOn(db, 'loadMany')
        .mockResolvedValue([doc('a', { deletedAt: t(10) })]);

      await service.replaySearchHistory(collection, undefined, {
        before: t(10).toISOString(),
      });

      expect(emitted.map(({ op }) => op)).toEqual(['created']);
    });

    it('defaults `before` to the start of the replay', async () => {
      const searchHistory = jest
        .spyOn(db, 'searchHistory')
        .mockResolvedValue([[], undefined]);

      const start = Date.now();
      await service.replaySearchHistory(collection);

      const before = searchHistory.mock.calls[0][2]?.before as string;
      expect(new Date(before).getTime()).toBeGreaterThanOrEqual(start);
      expect(new Date(before).getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('rebuilds released content if a record has an unexpected later event', async () => {
      // updatedAt matches the first event, so its content is released after it
      jest
        .spyOn(db, 'searchHistory')
        .mockResolvedValue([
          [event('a', t(1), 'a1'), event('a', t(2), 'a2')],
          undefined,
        ]);
      jest
        .spyOn(db, 'loadMany')
        .mockResolvedValue([doc('a', { updatedAt: t(1) })]);
      const loadHistory = jest
        .spyOn(db, 'loadHistory')
        .mockResolvedValue([[event('a', t(1), 'a1')], undefined]);

      await service.replaySearchHistory(collection);

      expect(loadHistory).toHaveBeenCalledTimes(1);
      expect(emitted.map(({ op, content }) => [op, content])).toEqual([
        ['created', { name: 'a1' }],
        ['updated', { name: 'a2' }],
      ]);
    });

    it('waits for publishers, and fails if they do', async () => {
      jest
        .spyOn(db, 'searchHistory')
        .mockResolvedValue([[event('a', t(1), 'a1')], undefined]);
      jest.spyOn(db, 'loadMany').mockResolvedValue([doc('a')]);
      appEvents.on('document', async () => {
        throw new Error('broker unavailable');
      });

      await expect(service.replaySearchHistory(collection)).rejects.toThrow(
        'broker unavailable',
      );
    });
  });

  describe('replayHistory', () => {
    const ref = { collection, system: 'sys', id: 'a' };

    it('emits the deletion last, with the final content', async () => {
      jest.spyOn(db, 'load').mockResolvedValue(doc('a', { deletedAt: t(9) }));
      const loadHistory = jest
        .spyOn(db, 'loadHistory')
        .mockResolvedValue([
          [event('a', t(1), 'a1'), event('a', t(2), 'a2')],
          undefined,
        ]);

      const result = await service.replayHistory(ref);

      expect(loadHistory.mock.calls[0][1]).toEqual(
        expect.objectContaining({ asc: true, pageSize: 1000 }),
      );
      expect(emitted.map(({ op, content, at }) => [op, content, at])).toEqual([
        ['created', { name: 'a1' }, t(1)],
        ['updated', { name: 'a2' }, t(2)],
        ['deleted', { name: 'a2' }, t(9)],
      ]);
      expect(result).toEqual({ replayed: 3 });
    });

    it('does not emit a deletion before `after`', async () => {
      jest.spyOn(db, 'load').mockResolvedValue(doc('a', { deletedAt: t(1) }));
      jest
        .spyOn(db, 'loadHistory')
        .mockResolvedValue([[event('a', t(0), 'a0')], undefined]);

      await service.replayHistory(ref, undefined, {
        after: t(5).toISOString(),
      });

      expect(emitted).toEqual([]);
    });
  });
});
