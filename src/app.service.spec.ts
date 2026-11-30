import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service';
import { DatabaseModule, DatabaseService } from './database';
import { AppEvents } from './events/app.events';

describe('AppService', () => {
  let service: AppService;
  let db: DatabaseService;
  let dbSpy;

  const collection = 'tests';
  const system = 'mock-system';

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [DatabaseModule.register('mockdb')],
      providers: [AppService, AppEvents],
    }).compile();

    service = module.get<AppService>(AppService);
    db = module.get<DatabaseService>(DatabaseService);

    dbSpy = {
      load: jest.spyOn(db, 'load'),
      create: jest.spyOn(db, 'create'),
      update: jest.spyOn(db, 'update'),
      createEvent: jest.spyOn(db, 'createEvent'),
    };
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should create records', async () => {
    const id = 'new';
    const name = 'test';
    const ref = { collection, system, id };
    const input = {
      system,
      id,
      name,
      content: { id, name },
    };

    dbSpy.load.mockImplementationOnce(() => {
      throw new NotFoundException();
    });

    const result = await service.save(ref, input);

    expect(dbSpy.update).not.toHaveBeenCalled();
    expect(dbSpy.create).toHaveBeenCalledWith(collection, input);
    expect(dbSpy.createEvent).toHaveBeenCalledWith(
      ref,
      expect.objectContaining({
        changes: expect.arrayContaining([
          {
            op: 'add',
            path: '/id',
            value: id,
          },
        ]),
      }),
    );

    expect(result).toEqual(
      expect.objectContaining({
        system,
        id,
        name,
      }),
    );

    expect(result.globalId).toBeUndefined();
  });

  it('should update records', async () => {
    const id = 'mock-1234';
    const name = 'test';
    const ref = { collection, system, id };
    const input = {
      system,
      id,
      name,
      content: { id, name },
    };

    const result = await service.save(ref, input);

    expect(dbSpy.create).not.toHaveBeenCalled();
    expect(dbSpy.update).toHaveBeenCalledWith(ref, input);
    expect(dbSpy.createEvent).toHaveBeenCalledWith(
      ref,
      expect.objectContaining({
        changes: expect.arrayContaining([
          {
            op: 'replace',
            path: '/name',
            value: name,
          },
        ]),
      }),
    );

    expect(result).toEqual(
      expect.objectContaining({
        system,
        id,
        name,
      }),
    );

    expect(result.globalId).toBeUndefined();
  });

  it('should use the current time for named events without changes', async () => {
    const id = 'mock-1234';
    const ref = { collection, system, id };
    const updatedAt = new Date('2026-11-18T20:50:08.740Z');
    const existing = { ...(await db.load(ref)), updatedAt };
    // the db leaves updatedAt alone when the row doesn't change
    dbSpy.load.mockResolvedValueOnce(existing);
    dbSpy.update.mockResolvedValueOnce({
      ...existing,
      updatedAt: new Date(updatedAt),
    });
    const { name, content } = existing;

    const before = Date.now();
    await service.save(ref, {
      system,
      id,
      name,
      content,
      event: { name: 'customer.product.created' },
    });

    const event = dbSpy.createEvent.mock.calls[0][1];
    expect(event).toEqual(
      expect.objectContaining({
        name: 'customer.product.created',
        changes: [],
      }),
    );
    expect(event.at.getTime()).toBeGreaterThanOrEqual(before);
  });

  describe('updatedAt of named events', () => {
    const id = 'mock-1234';
    const ref = { collection, system, id };

    const saveNamed = async (updatedAt: Date, event?: { name: string }) => {
      const existing = { ...(await db.load(ref)), updatedAt };
      dbSpy.load.mockResolvedValueOnce(existing);
      const { name, content } = existing;
      await service.save(ref, { system, id, name, content, event });
      return dbSpy.update.mock.calls[0][1];
    };

    it('sets updatedAt, so it stays the time of the last event', async () => {
      const before = Date.now();
      const input = await saveNamed(new Date('2026-11-18T20:50:08.740Z'), {
        name: 'customer.product.created',
      });
      expect(input.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('keeps updatedAt increasing past a future updatedAt', async () => {
      const future = new Date(Date.now() + 60000);
      const input = await saveNamed(future, {
        name: 'customer.product.created',
      });
      expect(input.updatedAt.getTime()).toBe(future.getTime() + 1);
    });

    it('leaves updatedAt to the db without an event name', async () => {
      const input = await saveNamed(new Date('2026-11-18T20:50:08.740Z'));
      expect(input.updatedAt).toBeUndefined();
    });
  });

  it('should not save empty events', async () => {
    const id = 'mock-1234';
    const ref = { collection, system, id };

    const { createdAt, updatedAt, ...input } = await db.load(ref);

    const result = await service.save(ref, input);

    expect(dbSpy.update).toHaveBeenCalledWith(ref, input);
    expect(dbSpy.createEvent).not.toHaveBeenCalled();

    expect(result.event?.changes).toEqual([]);
  });
});
