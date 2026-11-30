import { AmqpPublisher } from './amqp.publisher';
import { AppEvents } from './app.events';

describe('AmqpPublisher', () => {
  const document = {
    uri: '/tests/sys/a',
    collection: 'tests',
    system: 'sys',
    id: 'a',
    content: { name: 'a' },
  };

  let publisher: AmqpPublisher;
  let send: jest.Mock;

  beforeEach(() => {
    publisher = new AmqpPublisher(new AppEvents());
    send = jest.fn().mockResolvedValue(undefined);
    jest
      .spyOn(publisher as any, 'getSender')
      .mockResolvedValue({ send } as any);
  });

  it('sends to a v2 address on amq.topic, with encoded segments', async () => {
    const getSender = jest.spyOn(publisher as any, 'getSender');
    await publisher.emit({ op: 'created', document } as any);
    await publisher.emit({
      op: 'updated',
      document: { ...document, system: 'web shop/eu' },
    } as any);
    expect(getSender.mock.calls).toEqual([
      ['/exchanges/amq.topic/triteia.tests.sys.created'],
      ['/exchanges/amq.topic/triteia.tests.web%20shop%2Feu.updated'],
    ]);
  });

  it('marks replayed messages', async () => {
    await publisher.emit({ op: 'updated', document, replay: true } as any);
    expect(send.mock.calls[0][0].application_properties).toEqual({
      replay: true,
    });
  });

  it('marks new changes as not replayed', async () => {
    await publisher.emit({ op: 'updated', document } as any);
    expect(send.mock.calls[0][0].application_properties).toEqual({
      replay: false,
    });
    expect(send.mock.calls[0][0].content_type).toBe(
      'application/json; charset=utf-8',
    );
  });
});
