import { Test, TestingModule } from '@nestjs/testing';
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
});
