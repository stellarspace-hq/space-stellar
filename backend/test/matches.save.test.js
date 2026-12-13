// Tests for `POST /api/matches/save` mode validation and duplicate guard
// (stellarspace-hq/space-stellar #12).
//
// Run with:  node --test backend/test/matches.save.test.js
//
// `backend/routes/matches.js` imports the Express server on load, so the
// deterministic parts of the handler live in `backend/utils/matchRules.js`.

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import http from 'node:http';
import express from 'express';
import { Keypair } from '@stellar/stellar-sdk';

import {
  DUPLICATE_WINDOW_SECONDS,
  NO_ROOM_DUPLICATE_SQL,
  ROOM_DUPLICATE_SQL,
  VALID_MODES,
  computeWinner,
  deriveCoinsReward,
  noRoomDuplicateParams,
  normalizeMode,
  parseDuration,
  parseScore,
  roomDuplicateParams,
  validateMatchSession,
  validateMode,
} from '../utils/matchRules.js';
import { authPayload, buildChallengeMessage } from '../utils/auth.js';
import { createMatchesRouter } from '../routes/matches.js';

const ADDRESS = 'GA2C5IY3V3UX5PIZ4S5G2A7L7W5G2A2X4M3N5W2Q3FZ7H6B5J4K2L';

describe('mode validation', () => {
  it('rejects an unknown mode with a 400 payload', () => {
    const result = validateMode('battle-royale');
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.body.success, false);
    assert.equal(result.body.received, 'battle-royale');
    assert.deepEqual(result.body.validModes, VALID_MODES);
  });

  it('normalises a trimmed, differently-cased mode', () => {
    assert.equal(normalizeMode('  MULTIPLAYER '), 'multiplayer');
    const result = validateMode('Versus');
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'versus');
  });

  it('defaults to solo when no mode is supplied', () => {
    const result = validateMode(undefined);
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'solo');
  });
});

describe('duplicate guard', () => {
  it('looks back exactly the documented window', () => {
    const windowPattern = new RegExp(
      `INTERVAL '${DUPLICATE_WINDOW_SECONDS} seconds'`,
    );
    assert.match(ROOM_DUPLICATE_SQL, windowPattern);
    assert.match(NO_ROOM_DUPLICATE_SQL, windowPattern);
  });

  it('scopes the room duplicate query by room, address and score', () => {
    assert.match(ROOM_DUPLICATE_SQL, /room_code = \$1/);
    assert.match(ROOM_DUPLICATE_SQL, /p1_address = \$2/);
    assert.match(ROOM_DUPLICATE_SQL, /p1_score = \$3/);
    assert.deepEqual(roomDuplicateParams('ABC123', ADDRESS, 42), [
      'ABC123',
      ADDRESS,
      42,
    ]);
  });

  it('scopes the no-room duplicate query by address and score', () => {
    assert.match(NO_ROOM_DUPLICATE_SQL, /p1_address = \$1/);
    assert.match(NO_ROOM_DUPLICATE_SQL, /p1_score = \$2/);
    assert.match(NO_ROOM_DUPLICATE_SQL, /room_code IS NULL/);
    assert.deepEqual(noRoomDuplicateParams(ADDRESS, 42), [ADDRESS, 42]);
  });

  it('never issues an INSERT as part of the duplicate check', () => {
    assert.doesNotMatch(ROOM_DUPLICATE_SQL, /INSERT/i);
    assert.doesNotMatch(NO_ROOM_DUPLICATE_SQL, /INSERT/i);
  });
});


const signBody = (keypair, body, addressField = 'address') => {
  const timestamp = Date.now();
  const nonce = `${timestamp}-${Math.random().toString(36).slice(2)}`;
  const message = buildChallengeMessage({
    address: body[addressField],
    payload: authPayload(body),
    timestamp,
    nonce,
  });
  const signature = keypair.sign(Buffer.from(message, 'utf8')).toString('base64');
  return { ...body, timestamp, nonce, signature };
};

const createMockPool = ({ rooms = {} } = {}) => {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FROM rooms WHERE room_code')) {
        const room = rooms[params[0]];
        return { rows: room ? [room] : [] };
      }
      if (sql.includes('FROM users WHERE address')) {
        return { rows: [{ id: 1, address: params[0], user_id: '000001' }] };
      }
      if (sql.includes('SELECT match_id FROM matches') || sql.includes('SELECT * FROM matches WHERE match_id')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO matches')) {
        return {
          rows: [
            {
              match_id: params[0],
              mode: params[1],
              p1_address: params[2],
              p1_score: params[3],
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
};

const withRouterServer = async (mockPool, fn) => {
  const app = express();
  app.use(express.json());
  app.use('/api/matches', createMatchesRouter(() => mockPool));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/matches`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

describe('server-side score, winner, reward & session rules', () => {
  it('validates score bounds and rejects non-integers or negatives', () => {
    assert.equal(parseScore(0), 0);
    assert.equal(parseScore(1250), 1250);
    assert.equal(parseScore(-1), null);
    assert.equal(parseScore(12.5), null);
    assert.equal(parseScore('not-a-number'), null);
    assert.equal(parseScore(10000001), null);
  });

  it('validates duration bounds', () => {
    assert.equal(parseDuration(undefined), 0);
    assert.equal(parseDuration(5000), 5000);
    assert.equal(parseDuration(-10), null);
  });

  it('computes winner and derives coin rewards server-side', () => {
    assert.equal(
      computeWinner({ p1Address: 'A', p2Address: 'B', p1Score: 500, p2Score: 300 }),
      'A'
    );
    assert.equal(
      computeWinner({ p1Address: 'A', p2Address: 'B', p1Score: 300, p2Score: 500 }),
      'B'
    );
    assert.equal(
      computeWinner({ p1Address: 'A', p2Address: 'B', p1Score: 300, p2Score: 300 }),
      null
    );
    assert.equal(deriveCoinsReward(420), 420);
    assert.equal(deriveCoinsReward(0), 0);
  });

  it('rejects multiplayer/versus saves with no matching room session or non-participant', () => {
    const noRoomCode = validateMatchSession({
      mode: 'versus',
      roomCode: '',
      address: ADDRESS,
      room: null,
    });
    assert.equal(noRoomCode.ok, false);
    assert.equal(noRoomCode.status, 403);

    const missingRoom = validateMatchSession({
      mode: 'multiplayer',
      roomCode: 'ROOM-404',
      address: ADDRESS,
      room: null,
    });
    assert.equal(missingRoom.ok, false);
    assert.equal(missingRoom.status, 403);

    const outsider = validateMatchSession({
      mode: 'versus',
      roomCode: 'ROOM-1',
      address: ADDRESS,
      room: { host_address: 'OTHER_1', guest_address: 'OTHER_2' },
    });
    assert.equal(outsider.ok, false);
    assert.equal(outsider.status, 403);

    const participant = validateMatchSession({
      mode: 'versus',
      roomCode: 'ROOM-1',
      address: ADDRESS,
      room: { host_address: ADDRESS, guest_address: 'OTHER_2' },
    });
    assert.equal(participant.ok, true);
  });
});

describe('POST /api/matches/save and /submit security', () => {
  it('rejects /save when there is no signed proof', async () => {
    const mockPool = createMockPool();
    await withRouterServer(mockPool, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'solo', address: ADDRESS, score: 100 }),
      });
      assert.equal(res.status, 401);
    });
  });

  it('rejects /save for a room with no server-side session', async () => {
    const kp = Keypair.random();
    const mockPool = createMockPool({ rooms: {} });
    await withRouterServer(mockPool, async (baseUrl) => {
      const body = signBody(kp, {
        mode: 'versus',
        roomCode: 'NOPE-1',
        address: kp.publicKey(),
        score: 250,
        coins: 999999,
      });
      const res = await fetch(`${baseUrl}/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 403);
      const inserts = mockPool.queries.filter((q) => q.sql.includes('INSERT INTO matches'));
      assert.equal(inserts.length, 0);
    });
  });

  it('ignores client-supplied coins/winner and credits server-derived reward on valid /save', async () => {
    const kp = Keypair.random();
    const addr = kp.publicKey();
    const mockPool = createMockPool({
      rooms: { 'ROOM-OK': { host_address: addr, guest_address: 'GUEST_ADDR' } },
    });

    await withRouterServer(mockPool, async (baseUrl) => {
      const body = signBody(kp, {
        mode: 'versus',
        roomCode: 'ROOM-OK',
        address: addr,
        score: 350,
        coins: 9999999,
        winner: 'FAKE_WINNER',
        duration: 12000,
      });
      const res = await fetch(`${baseUrl}/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.winnerAddress, addr);
      assert.equal(data.coinsEarned, 350);

      const pointsUpdate = mockPool.queries.find((q) => q.sql.includes('UPDATE users'));
      assert.ok(pointsUpdate);
      assert.equal(pointsUpdate.params[0], 350);
      assert.equal(pointsUpdate.params[1], addr);
    });
  });

  it('rejects /submit without a valid signature and computes winner server-side when valid', async () => {
    const kp = Keypair.random();
    const p1 = kp.publicKey();
    const p2 = Keypair.random().publicKey();
    const mockPool = createMockPool({
      rooms: { 'ROOM-2': { host_address: p1, guest_address: p2 } },
    });

    await withRouterServer(mockPool, async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'versus',
          roomCode: 'ROOM-2',
          p1Address: p1,
          p2Address: p2,
          p1Score: 100,
          p2Score: 200,
        }),
      });
      assert.equal(unauth.status, 401);

      const signed = signBody(
        kp,
        {
          mode: 'versus',
          roomCode: 'ROOM-2',
          p1Address: p1,
          p2Address: p2,
          p1Score: 100,
          p2Score: 200,
          winner: p1,
          durationMs: 5000,
        },
        'p1Address'
      );
      const validRes = await fetch(`${baseUrl}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signed),
      });
      assert.equal(validRes.status, 200);
      const data = await validRes.json();
      assert.equal(data.winner, p2);
      assert.equal(data.coinsEarned, 100);
    });
  });
});
