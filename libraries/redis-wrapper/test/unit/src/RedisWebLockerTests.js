const assert = require('node:assert/strict')
const path = require('node:path')
const SandboxedModule = require('sandboxed-module')

const modulePath = path.join(__dirname, '../../../RedisWebLocker.js')
const key = 'lock:web:gitSync:synthetic-project'

function fixture(reply = callback => callback(null, 250)) {
  let now = 1000
  let owner
  const proofs = []
  const rclient = {
    set(redisKey, value, expiry, ttl, condition, callback) {
      assert.equal(redisKey, key)
      assert.deepEqual([expiry, ttl, condition], ['EX', 30, 'NX'])
      owner = value
      callback(null, 'OK')
    },
    eval(script, keyCount, redisKey, nonce, callback) {
      assert.equal(keyCount, 1)
      assert.equal(redisKey, key)
      assert.equal(nonce, owner)
      if (/"del"/.test(script)) return callback(null, 1)
      assert.match(script, /redis.call\("get", KEYS\[1\]\) == ARGV\[1\]/)
      assert.match(script, /redis.call\("pttl", KEYS\[1\]\)/)
      proofs.push(redisKey)
      reply(callback, duration => (now += duration))
    },
  }
  const RedisWebLocker = SandboxedModule.require(modulePath, {
    requires: {
      '@overleaf/metrics': {
        inc() {},
        gauge() {},
        Timer: class {
          done() {}
        },
      },
      '@overleaf/logger': { debug() {}, warn() {} },
      perf_hooks: { performance: { now: () => now } },
    },
    globals: { process, setTimeout, clearTimeout },
  })
  const locker = new RedisWebLocker({
    rclient,
    getKey: (namespace, id) => `lock:web:${namespace}:${id}`,
    options: {},
  })
  return {
    locker,
    proofs,
    withLease: runner =>
      locker.promises.runWithLease('gitSync', 'synthetic-project', runner),
  }
}

describe('RedisWebLocker owned leases', function () {
  it('leaves legacy callback and promise lock calls unchanged', async function () {
    const { locker, proofs } = fixture()
    const legacyResult = await new Promise((resolve, reject) => {
      locker.runWithLock(
        'gitSync',
        'synthetic-project',
        done => {
          assert.equal(typeof done, 'function')
          done(null, 'legacy-callback')
        },
        (error, result) => (error ? reject(error) : resolve(result))
      )
    })
    assert.equal(legacyResult, 'legacy-callback')
    const result = await locker.promises.runWithLock(
      'gitSync',
      'synthetic-project',
      async (...args) => {
        assert.deepEqual(args, [])
        return 'legacy-promise'
      }
    )
    assert.equal(result, 'legacy-promise')
    assert.deepEqual(proofs, [])
  })

  it('returns a monotonic deadline that charges full Redis round-trip and integer rounding', async function () {
    const { withLease, proofs } = fixture((reply, advance) => {
      advance(25)
      reply(null, 250)
    })
    const deadline = await withLease(async lease => {
      assert.deepEqual(Object.keys(lease), ['assertHeldFor'])
      assert.ok(Object.isFrozen(lease))
      return lease.assertHeldFor(224)
    })
    assert.equal(deadline, 1249)
    assert.deepEqual(proofs, [key])
  })

  it('rejects when round-trip time consumes the required window', async function () {
    const { withLease } = fixture((reply, advance) => {
      advance(152)
      reply(null, 250)
    })
    await assert.rejects(
      withLease(lease => lease.assertHeldFor(100)),
      /does not cover/
    )
  })

  for (const ttl of [-2, -1, 0, null, '250']) {
    it(`rejects an absent, too short or invalid Redis TTL (${String(ttl)})`, async function () {
      const { withLease } = fixture(reply => reply(null, ttl))
      await assert.rejects(
        withLease(lease => lease.assertHeldFor(1)),
        /does not cover/
      )
    })
  }

  it('rejects invalid required durations before querying Redis', async function () {
    const { withLease, proofs } = fixture()
    await assert.rejects(
      withLease(lease => lease.assertHeldFor(0)),
      TypeError
    )
    await assert.rejects(
      withLease(lease => lease.assertHeldFor(1.5)),
      TypeError
    )
    assert.deepEqual(proofs, [])
  })

  it('sanitizes Redis failures and denies the proof', async function () {
    const { withLease } = fixture(reply =>
      reply(new Error('synthetic private command detail'))
    )
    await assert.rejects(
      withLease(lease => lease.assertHeldFor(100)),
      {
        message: 'Could not verify Redis lease ownership',
      }
    )
  })

  it('rejects a saved handle and a Redis reply that arrives after release', async function () {
    let respond
    const { withLease, proofs } = fixture(reply => {
      respond = reply
    })
    let observed
    const escaped = await withLease(async lease => {
      observed = assert.rejects(lease.assertHeldFor(100), /no longer active/)
      return lease
    })
    respond(null, 250)
    await observed
    await assert.rejects(escaped.assertHeldFor(100), /no longer active/)
    assert.deepEqual(proofs, [key])
  })
})
