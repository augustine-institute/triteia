import { MinHeap } from './min-heap';

describe('MinHeap', () => {
  it('pops items in key order', () => {
    const heap = new MinHeap<number>((n) => n);
    const values = [5, 3, 9, 1, 7, 3, 8, 2, 6, 4, 0];
    values.forEach((n) => heap.push(n));

    expect(heap.size).toBe(values.length);
    expect(heap.peek()).toBe(0);

    const popped: number[] = [];
    while (heap.size) {
      popped.push(heap.pop() as number);
    }
    expect(popped).toEqual([...values].sort((a, b) => a - b));
    expect(heap.pop()).toBeUndefined();
    expect(heap.peek()).toBeUndefined();
  });

  it('handles pushes between pops', () => {
    const heap = new MinHeap<{ at: number }>((item) => item.at);
    heap.push({ at: 10 });
    heap.push({ at: 5 });
    expect(heap.pop()).toEqual({ at: 5 });
    heap.push({ at: 1 });
    heap.push({ at: 20 });
    expect([heap.pop(), heap.pop(), heap.pop()]).toEqual([
      { at: 1 },
      { at: 10 },
      { at: 20 },
    ]);
  });
});
