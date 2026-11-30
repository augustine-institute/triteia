import { INestApplication } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { TerminusModule } from '@nestjs/terminus';
import { AppController } from './app.controller';
import { AppHealthIndicator } from './app.health';
import { AppService } from './app.service';
import { QueryBooleansPipe } from './query-booleans.pipe';

jest.mock('./app.service');

describe('AppController', () => {
  let appController: AppController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      imports: [TerminusModule],
      controllers: [AppController],
      providers: [AppHealthIndicator, AppService],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('root', () => {
    it('should return something', async () => {
      expect(await appController.root()).toBeDefined();
    });
  });

  describe('health', () => {
    it('should be ok', async () => {
      const health = await appController.healthCheck();
      expect(health).toEqual(expect.objectContaining({ status: 'ok' }));
    });
  });

  describe('getCollections', () => {
    it('should return collections', async () => {
      const appService = (appController as any).appService;
      appService.getCollections.mockResolvedValue([
        { id: 'test', systems: [{ id: 'sys', records: 1 }] },
      ]);
      const result = await appController.getCollections();
      expect(result.collections).toHaveLength(1);
      expect(result.collections[0].id).toBe('test');
    });
  });

  describe('routes', () => {
    let app: INestApplication;
    let appService: jest.Mocked<AppService>;

    beforeEach(async () => {
      const module = await Test.createTestingModule({
        imports: [TerminusModule],
        controllers: [AppController],
        providers: [
          AppHealthIndicator,
          AppService,
          { provide: APP_PIPE, useClass: QueryBooleansPipe },
        ],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      appService = module.get(AppService);
    });

    afterEach(() => app.close());

    it('migrates instead of saving a record', async () => {
      appService.migrate.mockResolvedValue({
        id: 'users',
        indexes: [],
        repairedRecords: 0,
      });

      await request(app.getHttpServer())
        .post('/collections/users:migrate')
        .expect(201, { id: 'users', indexes: [], repairedRecords: 0 });

      expect(appService.migrate).toHaveBeenCalledWith('users');
      expect(appService.save).not.toHaveBeenCalled();
    });

    it('still saves records', async () => {
      appService.save.mockResolvedValue({} as any);

      await request(app.getHttpServer())
        .post('/collections/users')
        .send({ system: 'sys', id: '1', content: {} })
        .expect(201);

      expect(appService.save).toHaveBeenCalled();
      expect(appService.migrate).not.toHaveBeenCalled();
    });

    it('lists records with and without a system', async () => {
      appService.list.mockResolvedValue({ documents: [] });
      const server = app.getHttpServer();

      await request(server).get('/collections/users').expect(200);
      await request(server).get('/collections/users/sys').expect(200);

      expect(appService.list.mock.calls.map((c) => c[2]?.system)).toEqual([
        undefined,
        'sys',
      ]);
    });

    it('searches history with and without a system', async () => {
      appService.searchHistory.mockResolvedValue({ events: [] });
      const server = app.getHttpServer();

      await request(server).get('/history/users?asc=false').expect(200);
      await request(server).get('/history/users/sys').expect(200);

      expect(appService.searchHistory.mock.calls.map((c) => c[2])).toEqual([
        { system: undefined, asc: false },
        { system: 'sys' },
      ]);
      expect(appService.loadHistory).not.toHaveBeenCalled();
    });

    it('replays a record', async () => {
      appService.replayHistory.mockResolvedValue({ replayed: 1 });

      await request(app.getHttpServer())
        .post('/history/users/sys/1:replay?latest=true&delay=5')
        .expect(201, { replayed: 1 });

      expect(appService.replayHistory).toHaveBeenCalledWith(
        { collection: 'users', system: 'sys', id: '1' },
        { latest: true, delay: '5' },
      );
    });

    it('replays a search, with and without a system', async () => {
      appService.replaySearchHistory.mockResolvedValue({ replayed: 0 });
      const server = app.getHttpServer();

      await request(server).post('/history/users:replay').expect(201);
      await request(server)
        .post('/history/users/sys:replay?globalIdPrefix=g')
        .expect(201);

      expect(appService.replaySearchHistory.mock.calls).toEqual([
        ['users', undefined, { system: undefined }],
        ['users', undefined, { system: 'sys', globalIdPrefix: 'g' }],
      ]);
      expect(appService.replayHistory).not.toHaveBeenCalled();
    });

    it('lists related records with and without a system', async () => {
      appService.listRelated.mockResolvedValue({ documents: [] });
      const server = app.getHttpServer();

      await request(server).get('/collections/users/sys/1/related').expect(200);
      await request(server)
        .get('/collections/users/sys/1/related/other')
        .expect(200);

      expect(
        appService.listRelated.mock.calls.map((c) => c[1]?.system),
      ).toEqual([undefined, 'other']);
    });
  });
});
