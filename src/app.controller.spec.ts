import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { TerminusModule } from '@nestjs/terminus';
import { AppController } from './app.controller';
import { AppHealthIndicator } from './app.health';
import { AppService } from './app.service';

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
        providers: [AppHealthIndicator, AppService],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      appService = module.get(AppService);
    });

    afterEach(() => app.close());

    it('migrates instead of saving a record', async () => {
      appService.migrate.mockResolvedValue({ id: 'users', indexes: [] });

      await request(app.getHttpServer())
        .post('/collections/users:migrate')
        .expect(201, { id: 'users', indexes: [] });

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
  });
});
