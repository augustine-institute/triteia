import { Controller, Get, INestApplication, Query } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { QueryBooleansPipe } from './query-booleans.pipe';

@Controller()
class EchoController {
  @Get('echo')
  echo(@Query() query: Record<string, unknown>, @Query('asc') asc?: boolean) {
    return { query, asc: asc ?? null };
  }
}

describe('QueryBooleansPipe', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [EchoController],
      providers: [{ provide: APP_PIPE, useClass: QueryBooleansPipe }],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  it('parses boolean options and leaves others alone', async () => {
    const { body } = await request(app.getHttpServer())
      .get(
        '/echo?asc=false&deleted=1&merge=0&withContent=true&latest=true&name=false',
      )
      .expect(200);
    expect(body).toEqual({
      query: {
        asc: false,
        deleted: true,
        merge: false,
        withContent: true,
        latest: true,
        name: 'false',
      },
      asc: false,
    });
  });

  it('leaves missing options undefined', async () => {
    const { body } = await request(app.getHttpServer())
      .get('/echo')
      .expect(200);
    expect(body).toEqual({ query: {}, asc: null });
  });

  it.each(['yes', '', 'asc=true&asc=false'])(
    'rejects invalid values (%s)',
    async (value) => {
      const qs = value.includes('=') ? value : `asc=${value}`;
      await request(app.getHttpServer()).get(`/echo?${qs}`).expect(400);
    },
  );
});
