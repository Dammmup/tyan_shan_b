import { KeyedLock } from './keyed-lock';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('KeyedLock', () => {
  it('runs sections with the same key one after another', async () => {
    const lock = new KeyedLock();
    const log: string[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        lock.run('a', async () => {
          log.push(`in${n}`);
          await wait(5);
          log.push(`out${n}`);
        }),
      ),
    );
    expect(log).toEqual(['in1', 'out1', 'in2', 'out2', 'in3', 'out3']);
    expect(lock.size).toBe(0);
  });

  it('does not make different keys wait for each other', async () => {
    const lock = new KeyedLock();
    const log: string[] = [];
    await Promise.all([
      lock.run('a', async () => {
        await wait(20);
        log.push('a');
      }),
      lock.run('b', async () => {
        await Promise.resolve();
        log.push('b');
      }),
    ]);
    expect(log).toEqual(['b', 'a']);
  });

  it('releases the key when a section throws', async () => {
    const lock = new KeyedLock();
    await expect(
      lock.run('a', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    await expect(lock.run('a', () => Promise.resolve('ok'))).resolves.toBe(
      'ok',
    );
  });
});
