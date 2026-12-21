// Tests for `PUT /api/users/profile/:address` ownership verification,
// immutable-field protection, and field validation (stellarspace-hq/space-stellar #64).
//
// Run with:  node --test backend/test/users.profile.test.js

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import http from 'node:http';
import express from 'express';
import { Keypair } from '@stellar/stellar-sdk';

import { authPayload, buildChallengeMessage } from '../utils/auth.js';
import { createUsersRouter, validateProfileFields } from '../routes/users.js';

const signForAddress = (keypair, address, body) => {
  const timestamp = Date.now();
  const nonce = `${timestamp}-${Math.random().toString(36).slice(2)}`;
  const message = buildChallengeMessage({
    address,
    payload: authPayload(body),
    timestamp,
    nonce,
  });
  const signature = keypair.sign(Buffer.from(message, 'utf8')).toString('base64');
  return { ...body, timestamp, nonce, signature };
};

const createMockPool = () => {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('UPDATE users')) {
        return {
          rows: [
            {
              address: params[4],
              username: params[0] ?? 'existing',
              email: params[1] ?? null,
              bio: params[2] ?? null,
              avatar_url: params[3] ?? null,
              user_id: '243681',
              points: 2000,
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
};

const withUsersServer = async (mockPool, fn) => {
  const app = express();
  app.use(express.json());
  app.use('/api/users', createUsersRouter(() => mockPool));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/users`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

describe('validateProfileFields', () => {
  it('accepts valid mutable profile fields', () => {
    const res = validateProfileFields({
      username: 'pilot_one',
      email: 'pilot@example.com',
      bio: 'Flying classic ships.',
      avatarUrl: 'https://example.com/avatar.png',
    });
    assert.equal(res.error, null);
  });

  it('rejects empty or oversized username, invalid email, and oversized bio/avatarUrl', () => {
    assert.match(validateProfileFields({ username: '   ' }).error, /Username/);
    assert.match(validateProfileFields({ username: 'a'.repeat(33) }).error, /at most 32/);
    assert.match(validateProfileFields({ email: 'not-an-email' }).error, /Email/);
    assert.match(validateProfileFields({ bio: 'b'.repeat(281) }).error, /Bio/);
    assert.match(validateProfileFields({ avatarUrl: 'u'.repeat(501) }).error, /Avatar URL/);
  });
});

describe('PUT /api/users/profile/:address ownership & immutability', () => {
  it('rejects an unsigned update with 401 and writes nothing', async () => {
    const mockPool = createMockPool();
    const target = Keypair.random().publicKey();
    await withUsersServer(mockPool, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/profile/${target}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'defaced', points: 999999 }),
      });
      assert.equal(res.status, 401);
      assert.equal(mockPool.queries.length, 0);
    });
  });

  it('rejects a signature from a different Stellar keypair with 401 and writes nothing', async () => {
    const mockPool = createMockPool();
    const victim = Keypair.random().publicKey();
    const attacker = Keypair.random();
    await withUsersServer(mockPool, async (baseUrl) => {
      const signed = signForAddress(attacker, victim, { username: 'hijacked' });
      const res = await fetch(`${baseUrl}/profile/${victim}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signed),
      });
      assert.equal(res.status, 401);
      assert.equal(mockPool.queries.length, 0);
    });
  });

  it('allows a signed update from the address owner and ignores immutable fields', async () => {
    const mockPool = createMockPool();
    const owner = Keypair.random();
    const addr = owner.publicKey();
    await withUsersServer(mockPool, async (baseUrl) => {
      const signed = signForAddress(owner, addr, {
        username: 'ace_pilot',
        bio: 'Top 10',
        points: 9999999,
        user_id: '000001',
        userId: '000001',
        default_ship_token_id: '999',
      });
      const res = await fetch(`${baseUrl}/profile/${addr}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signed),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.user.username, 'ace_pilot');
      assert.equal(data.user.points, 2000);
      assert.equal(data.user.user_id, '243681');

      assert.equal(mockPool.queries.length, 1);
      const sql = mockPool.queries[0].sql;
      assert.doesNotMatch(sql, /\bpoints\s*=/i);
      assert.doesNotMatch(sql, /\buser_id\s*=/i);
      assert.doesNotMatch(sql, /\bdefault_ship_token_id\s*=/i);
    });
  });

  it('returns 400 for invalid profile fields even when signed, and writes nothing', async () => {
    const mockPool = createMockPool();
    const owner = Keypair.random();
    const addr = owner.publicKey();
    await withUsersServer(mockPool, async (baseUrl) => {
      const signed = signForAddress(owner, addr, { email: 'invalid-email' });
      const res = await fetch(`${baseUrl}/profile/${addr}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signed),
      });
      assert.equal(res.status, 400);
      assert.equal(mockPool.queries.length, 0);
    });
  });
});
