import { Pool } from '@cubejs-backend/shared';

import { guardPoolCreate, poolFailure } from '../../src/connections/pool-guard';

jest.setTimeout(60 * 1000);

describe('a pool whose create fails at once can\'t spin (5280, 2026-12-13)', () => {
  test('its failures come after a growing delay: the event loop runs, the acquire times out, a few creates are made', async () => {
    let creates = 0;
    const factory = {
      // Fails without any I/O, as Oracle's thin driver does for a connect string it can't read.
      create: () => {
        creates += 1;
        return Promise.reject(new Error('NJS-515: input string not in easy connect format'));
      },
      destroy: async () => undefined,
    };
    const driver = { pool: new Pool('guard-test', factory, { min: 0, max: 1, acquireTimeoutMillis: 1000 }) };
    guardPoolCreate(driver, { minMs: 20, maxMs: 200 });
    let ticks = 0;
    const tick = setInterval(() => {
      ticks += 1;
    }, 10);
    const started = Date.now();
    const failed = await driver.pool.acquire().then(() => null, (e: Error) => e);
    clearInterval(tick);
    // Cube's Pool answers generic-pool's timeout as its own.
    expect(failed?.message).toBe('ResourceRequest timed out (guard-test)');
    expect(Date.now() - started).toBeLessThan(3000);
    // The event loop ran throughout; a handful of creates, not millions.
    expect(ticks).toBeGreaterThan(20);
    expect(creates).toBeGreaterThan(1);
    expect(creates).toBeLessThan(20);
    // The pool's timeout is answered as the create's own failure.
    expect(String((poolFailure(driver, failed) as Error).message)).toMatch(/NJS-515/);
    expect(poolFailure(driver, new Error('something else'))).toEqual(new Error('something else'));
    await driver.pool.drain();
    await driver.pool.clear();
  });

  test('a create that succeeds resets the delay; a driver without generic-pool is left as it is', async () => {
    let fail = true;
    const factory = {
      create: () => (fail ? Promise.reject(new Error('down')) : Promise.resolve({ id: 1 })),
      destroy: async () => undefined,
    };
    const driver = { pool: new Pool('guard-test', factory, { min: 0, max: 1, acquireTimeoutMillis: 2000 }) };
    guardPoolCreate(driver, { minMs: 20, maxMs: 200 });
    // Guarding twice wraps once.
    const wrapped = factory.create;
    guardPoolCreate(driver);
    expect(factory.create).toBe(wrapped);
    setTimeout(() => {
      fail = false;
    }, 100);
    const resource = await driver.pool.acquire();
    expect(resource).toEqual({ id: 1 });
    expect(poolFailure(driver, new Error('ResourceRequest timed out'))).toEqual(new Error('ResourceRequest timed out'));
    await driver.pool.release(resource);
    await driver.pool.drain();
    await driver.pool.clear();

    const other = { query: () => undefined };
    expect(guardPoolCreate(other)).toBe(other);
  });

  test('Cube\'s Oracle driver with Spotfire\'s host:port:SID: its test fails with the driver\'s own words, and the process stays free', async () => {
    // eslint-disable-next-line global-require
    const { OracleDriver } = require('@cubejs-backend/oracle-driver');
    const driver = guardPoolCreate(new OracleDriver({
      connectionString: 'ora.example.invalid:1521:ORCL', user: 'u', password: 'p', maxPoolSize: 1,
    }));
    let ticks = 0;
    const tick = setInterval(() => {
      ticks += 1;
    }, 100);
    const started = Date.now();
    const failed = await Promise.resolve(driver.testConnection()).then(() => null, (e: Error) => e);
    clearInterval(tick);
    expect(failed).not.toBeNull();
    expect(String((poolFailure(driver, failed) as Error).message)).toMatch(/NJS-515.*easy connect/);
    // Bounded by the pool's own acquire timeout (20 s); timers ran all along.
    expect(Date.now() - started).toBeLessThan(25000);
    expect(ticks).toBeGreaterThan(100);
    expect(process.memoryUsage().heapUsed).toBeLessThan(1024 * 1024 * 1024);
    await driver.release();
  });
});
