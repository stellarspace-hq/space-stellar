import express from 'express';
import { randomUUID } from 'crypto';
import { requireSignedAddress } from '../utils/auth.js';
import {
  parseScore,
  parseDuration,
  computeWinner,
  deriveCoinsReward,
  NO_ROOM_DUPLICATE_SQL,
  ROOM_DUPLICATE_SQL,
  noRoomDuplicateParams,
  roomDuplicateParams,
  validateMode,
  validateMatchSession,
} from '../utils/matchRules.js';
import { ensureUser } from '../utils/userId.js';
import { getShipName } from '../utils/shipRarity.js';

// Saving a match requires proving control of the participant address, so a
// modified client cannot post scores for someone else.
const requireBodyAddressSignature = requireSignedAddress(
  (req) => req.body?.address
);
const requireP1AddressSignature = requireSignedAddress(
  (req) => req.body?.p1Address
);
// UUID v4-style identifier used to deduplicate a match by the client's own id.
const MATCH_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Parse a `limit` query value into a positive integer clamped to `max`.
// Returns null for a non-numeric, zero or negative value so the caller can 400.
const parseLimit = (raw, defaultValue, max) => {
  if (raw === undefined) return defaultValue;
  const str = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (!/^[1-9]\d*$/.test(str)) return null;
  return Math.min(Number(str), max);
};

const defaultGetPool = async () => {
  const mod = await import('../server.js');
  return mod.pool;
};

export function createMatchesRouter(getPool = defaultGetPool) {
  const router = express.Router();

  // Submit match result
  router.post('/submit', requireP1AddressSignature, async (req, res) => {
    try {
      const db = await getPool();
      const {
        roomCode,
        mode,
        p1Address,
        p2Address,
        p1ShipTokenId,
        p2ShipTokenId,
        p1Score,
        p2Score,
        durationMs,
      } = req.body;

      const modeCheck = validateMode(mode);
      if (!modeCheck.ok) {
        return res.status(modeCheck.status).json(modeCheck.body);
      }
      const normalizedMode = modeCheck.mode;

      const validatedP1Score = parseScore(p1Score);
      const hasP2Score = p2Score !== undefined && p2Score !== null;
      const validatedP2Score = hasP2Score ? parseScore(p2Score) : null;
      const validatedDuration = parseDuration(durationMs);

      if (!p1Address || validatedP1Score === null) {
        return res.status(400).json({
          success: false,
          message:
            'Missing or invalid required fields: p1Address, mode and a non-negative integer p1Score are required',
        });
      }

      if (hasP2Score && validatedP2Score === null) {
        return res.status(400).json({
          success: false,
          message: 'Invalid p2Score: must be a non-negative finite integer',
        });
      }

      if (validatedDuration === null) {
        return res.status(400).json({
          success: false,
          message: 'Invalid durationMs',
        });
      }

      if (!db) {
        return res.status(503).json({ success: false, message: 'Database not available' });
      }

      const normalizedRoomCode = roomCode ? String(roomCode).trim() : '';
      let room = null;
      if (normalizedRoomCode && normalizedRoomCode.toLowerCase() !== 'solo') {
        const roomResult = await db.query(
          'SELECT host_address, guest_address FROM rooms WHERE room_code = $1',
          [normalizedRoomCode]
        );
        room = roomResult.rows[0] || null;
      }

      const sessionCheck = validateMatchSession({
        mode: normalizedMode,
        roomCode,
        address: p1Address,
        room,
      });
      if (!sessionCheck.ok) {
        return res.status(sessionCheck.status).json({
          success: false,
          message: sessionCheck.message,
        });
      }

      const matchId = randomUUID();
      const winner = computeWinner({
        p1Address,
        p2Address: p2Address || null,
        p1Score: validatedP1Score,
        p2Score: validatedP2Score,
      });
      const coinsEarned = deriveCoinsReward(validatedP1Score);

      // Insert match
      const matchResult = await db.query(
        `INSERT INTO matches (
          match_id, mode, p1_address, p2_address,
          p1_ship_token_id, p2_ship_token_id,
          p1_score, p2_score, duration_ms, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
        RETURNING *`,
        [
          matchId,
          normalizedMode,
          p1Address,
          p2Address || null,
          p1ShipTokenId || null,
          p2ShipTokenId || null,
          validatedP1Score,
          validatedP2Score,
          validatedDuration,
        ]
      );

      // Update leaderboard for player 1
      await db.query(
        `INSERT INTO leaderboard (address, best_score, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (address)
         DO UPDATE SET
           best_score = GREATEST(leaderboard.best_score, $2),
           updated_at = NOW()`,
        [p1Address, validatedP1Score]
      );

      // Update leaderboard for player 2 if exists
      if (p2Address && validatedP2Score !== null) {
        await db.query(
          `INSERT INTO leaderboard (address, best_score, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (address)
           DO UPDATE SET
             best_score = GREATEST(leaderboard.best_score, $2),
             updated_at = NOW()`,
          [p2Address, validatedP2Score]
        );
      }

      res.json({
        success: true,
        match: { ...matchResult.rows[0], winner },
        winner,
        coinsEarned,
      });
    } catch (error) {
      console.error('Error submitting match:', error);
      res.status(500).json({ success: false, message: error.message });
    }
  });

// Get leaderboard
router.get('/leaderboard', async (req, res) => {
  try {
    const limit = parseLimit(req.query.limit, 100, 100);
    if (limit === null) {
      return res.status(400).json({
        success: false,
        message: 'Invalid limit: must be a positive integer'
      });
    }

    const result = await (await getPool()).query(
      `SELECT 
        l.address,
        u.username,
        l.best_score,
        l.updated_at
       FROM leaderboard l
       LEFT JOIN users u ON u.address = l.address
       ORDER BY l.best_score DESC
       LIMIT $1`,
      [limit]
    );

    res.json({ success: true, leaderboard: result.rows });
  } catch (error) {
    console.error('Error getting leaderboard:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Get user match history
router.get('/history/:address', async (req, res) => {
  try {
    const { address } = req.params;
    const limit = parseLimit(req.query.limit, 50, 200);
    if (limit === null) {
      return res.status(400).json({
        success: false,
        message: 'Invalid limit: must be a positive integer'
      });
    }

    // Query ALL matches for user (all scores, not just best score)
    // Remove duplicates by match_id only
    // Include ship name and rarity for history display
    // PERBAIKAN: Urutkan berdasarkan created_at DESC (terbaru di atas)
    // Gunakan subquery untuk mendapatkan distinct matches yang sudah diurutkan
    const result = await (await getPool()).query(
      `SELECT 
        m.match_id,
        COALESCE(m.room_code, 'N/A') as room_code,
        m.mode,
        m.p1_address,
        m.p2_address,
        m.p1_score,
        m.p2_score,
        m.p1_ship_name,
        m.p2_ship_name,
        m.p1_ship_rarity,
        m.p2_ship_rarity,
        m.duration_ms,
        m.created_at,
        u1.username as p1_username,
        u2.username as p2_username
      FROM (
        SELECT DISTINCT ON (match_id) *
        FROM matches
        WHERE p1_address = $1 OR p2_address = $1
        ORDER BY match_id, created_at DESC
      ) m
      LEFT JOIN users u1 ON u1.address = m.p1_address
      LEFT JOIN users u2 ON u2.address = m.p2_address
      ORDER BY m.created_at DESC
      LIMIT $2`,
      [address, limit]
    );

    // Remove duplicates by match_id (double safety check)
    // This ensures we only show unique matches, but ALL matches are included
    const seenMatchIds = new Set();
    const uniqueMatches = result.rows.filter(match => {
      if (seenMatchIds.has(match.match_id)) {
        return false;
      }
      seenMatchIds.add(match.match_id);
      return true;
    });
    
    console.log(`📊 Found ${result.rows.length} total matches, ${uniqueMatches.length} unique matches for ${address}`);

    // Format history for frontend
    const history = uniqueMatches.map(match => {
      // Get ship name and rarity from match data
      const isPlayer1 = match.p1_address === address;
      let shipName = isPlayer1 
        ? (match.p1_ship_name || null)
        : (match.p2_ship_name || null);
      const shipRarity = isPlayer1
        ? (match.p1_ship_rarity || null)
        : (match.p2_ship_rarity || null);
      
      // Use ship name if available, otherwise map rarity to ship name
      let shipType = shipName;
      if (!shipType && shipRarity) {
        // Resolve the ship name through the shared rarity table.
        shipType = getShipName(shipRarity);
      }
      
      // Final fallback
      if (!shipType) {
        shipType = 'Classic Fighter';
      }
      
      console.log(`📊 Match ${match.match_id}: shipName=${shipName}, shipRarity=${shipRarity}, shipType=${shipType}`);
      
      return {
        matchId: match.match_id,
        playerId: address,
        playerName: isPlayer1 ? (match.p1_username || 'Player') : (match.p2_username || 'Player'),
        roomCode: match.room_code || 'N/A',
        score: isPlayer1 ? match.p1_score : (match.p2_score || 0),
        shipType: shipType,
        shipRarity: shipRarity || 'Classic',
        date: match.created_at
      };
    });

    // PERBAIKAN: Urutkan history berdasarkan date DESC (terbaru di atas) untuk memastikan urutan benar
    history.sort((a, b) => {
      const dateA = new Date(a.date).getTime();
      const dateB = new Date(b.date).getTime();
      return dateB - dateA; // DESC: terbaru di atas
    });

    console.log(`✅ History loaded: ${history.length} unique matches for ${address} (sorted by date DESC)`);
    res.json({ success: true, history });
  } catch (error) {
    console.error('Error getting match history:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Save match result (simplified version)
//
// SECURITY: the client-supplied `score`/`coins` are untrusted input. This
// handler requires a signed challenge from `address`, validates the score
// against server bounds, requires a matching server-side session (the room
// record for multiplayer, the authenticated proof for solo), computes the
// winner itself, and derives the coin reward from the validated score. The
// posted `coins` value is never credited.
router.post('/save', requireBodyAddressSignature, async (req, res) => {
  console.log('📥 Received match save request:', req.body);
  
  try {
    const db = await getPool();
    const {
      roomCode,
      mode,
      address,
      shipRarity,
      shipName,
      score,
      duration = 0,
      matchId: clientMatchId,
      gameId: clientGameId,
    } = req.body;

    // A client-supplied identifier uniquely names a match, so a genuine retry can
    // be deduplicated without the fixed 10-second window suppressing a second,
    // genuinely distinct match. Older clients that send nothing keep the window.
    const suppliedMatchId = clientMatchId || clientGameId;
    const hasSuppliedMatchId =
      typeof suppliedMatchId === 'string' && MATCH_ID_PATTERN.test(suppliedMatchId);

    // Normalize and validate mode against the database CHECK constraint.
    const modeCheck = validateMode(mode);
    if (!modeCheck.ok) {
      console.error('❌ Invalid mode value:', mode, '-> normalized:', modeCheck.body.normalized);
      return res.status(modeCheck.status).json(modeCheck.body);
    }
    const normalizedMode = modeCheck.mode;

    if (!address) {
      console.error('❌ Missing required fields:', { address: !!address });
      return res.status(400).json({
        success: false,
        message: 'Missing required field: address',
      });
    }

    // Validate the score/duration server-side. parseScore rejects NaN,
    // floats, negatives and absurd values; the posted `coins` is ignored.
    const validatedScore = parseScore(score);
    if (validatedScore === null) {
      console.error('❌ Invalid score:', score);
      return res.status(400).json({ success: false, message: 'Invalid score' });
    }
    const validatedDuration = parseDuration(duration);
    if (validatedDuration === null) {
      console.error('❌ Invalid duration:', duration);
      return res.status(400).json({ success: false, message: 'Invalid duration' });
    }

    console.log('💾 Saving match:', {
      roomCode,
      mode: normalizedMode,
      address,
      score: validatedScore,
      shipRarity,
      shipName,
      duration: validatedDuration,
    });

    // Check database connection
    if (!db) {
      console.error('❌ Database pool not available');
      return res.status(503).json({
        success: false,
        message: 'Database not available',
      });
    }

    // Test database connection
    try {
      await db.query('SELECT 1');
      console.log('✅ Database connection OK');
    } catch (connError) {
      console.error('❌ Database connection test failed:', connError.message);
      return res.status(503).json({
        success: false,
        message: 'Database connection failed: ' + connError.message,
      });
    }

    // Require a matching server-side session. For a multiplayer/versus room the
    // address must be a recorded participant of that room; for solo the
    // authenticated signed proof above is the session.
    const normalizedRoomCode = roomCode ? String(roomCode).trim() : '';
    const isRoomMatch =
      normalizedRoomCode !== '' && normalizedRoomCode.toLowerCase() !== 'solo';
    let room = null;
    if (isRoomMatch) {
      const roomResult = await db.query(
        'SELECT host_address, guest_address FROM rooms WHERE room_code = $1',
        [normalizedRoomCode]
      );
      room = roomResult.rows[0] || null;
    }

    const sessionCheck = validateMatchSession({
      mode: normalizedMode,
      roomCode,
      address,
      room,
    });
    if (!sessionCheck.ok) {
      console.error('❌ Match session check failed:', {
        address,
        mode: normalizedMode,
        room: normalizedRoomCode,
        reason: sessionCheck.message,
      });
      return res.status(sessionCheck.status).json({
        success: false,
        message: sessionCheck.message,
      });
    }

    // The server computes the winner and the coin reward from the validated
    // inputs; the posted `coins` value is discarded.
    const winnerAddress = computeWinner({
      p1Address: address,
      p2Address: null,
      p1Score: validatedScore,
      p2Score: null,
    });
    const coinsEarned = deriveCoinsReward(validatedScore);

    try {
      console.log('🔄 Step 1: Ensuring user exists...');
      try {
        await ensureUser(db, address);
        console.log('✅ User exists or created');
      } catch (userError) {
        console.error('❌ Error ensuring user exists:', userError.message);
        throw userError;
      }

      console.log('🔄 Step 2: Checking for duplicate match...');

      if (hasSuppliedMatchId) {
        const existingById = await db.query(
          'SELECT * FROM matches WHERE match_id = $1',
          [suppliedMatchId]
        );
        if (existingById.rows.length > 0) {
          console.log('⚠️ Duplicate match detected (by match id), returning existing match:', suppliedMatchId);
          return res.json({ success: true, match: existingById.rows[0], duplicate: true });
        }
      }

      if (!hasSuppliedMatchId && normalizedRoomCode) {
        const duplicateCheck = await db.query(
          ROOM_DUPLICATE_SQL,
          roomDuplicateParams(normalizedRoomCode, address, validatedScore)
        );

        if (duplicateCheck.rows.length > 0) {
          console.log('⚠️ Duplicate match detected (with room_code), returning existing match:', duplicateCheck.rows[0].match_id);
          const existingMatch = await db.query(
            'SELECT * FROM matches WHERE match_id = $1',
            [duplicateCheck.rows[0].match_id]
          );
          return res.json({ success: true, match: existingMatch.rows[0], duplicate: true });
        }
      }

      if (!hasSuppliedMatchId && !normalizedRoomCode) {
        const duplicateCheckNoRoom = await db.query(
          NO_ROOM_DUPLICATE_SQL,
          noRoomDuplicateParams(address, validatedScore)
        );

        if (duplicateCheckNoRoom.rows.length > 0) {
          console.log('⚠️ Duplicate match detected (no room_code), returning existing match:', duplicateCheckNoRoom.rows[0].match_id);
          const existingMatch = await db.query(
            'SELECT * FROM matches WHERE match_id = $1',
            [duplicateCheckNoRoom.rows[0].match_id]
          );
          return res.json({ success: true, match: existingMatch.rows[0], duplicate: true });
        }
      }

      console.log('🔄 Step 3: Inserting match...');
      const matchId = hasSuppliedMatchId ? suppliedMatchId : randomUUID();
      const seed = Math.floor(Math.random() * 1000000);
      const checksum = '';

      let matchResult;
      try {
        matchResult = await db.query(
          `INSERT INTO matches (
            match_id, mode, p1_address, p1_score, duration_ms, room_code,
            p1_ship_name, p1_ship_rarity, winner_address, coins_awarded,
            seed, checksum, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
          RETURNING *`,
          [
            matchId,
            normalizedMode,
            address,
            validatedScore,
            validatedDuration,
            normalizedRoomCode || null,
            shipName || 'Classic Fighter',
            shipRarity || 'Classic',
            winnerAddress,
            coinsEarned,
            seed,
            checksum,
          ]
        );
        console.log('✅ Match saved:', matchResult.rows[0].match_id);
      } catch (matchError) {
        console.error('❌ Error inserting match:', matchError.message);
        throw matchError;
      }

      console.log('🔄 Step 4: Updating leaderboard...');
      try {
        await db.query(
          `INSERT INTO leaderboard (address, best_score, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (address)
           DO UPDATE SET
             best_score = GREATEST(leaderboard.best_score, $2),
             updated_at = NOW()`,
          [address, validatedScore]
        );
        console.log('✅ Leaderboard updated');
      } catch (leaderboardError) {
        console.error('❌ Error updating leaderboard:', leaderboardError.message);
        console.warn('⚠️ Match saved but leaderboard update failed (non-critical)');
      }

      // Step 5: Credit the server-derived coin reward. This is the only place
      // points are credited for a match, and the amount comes from the
      // validated score - never from the posted body.
      if (coinsEarned > 0) {
        try {
          await db.query(
            `UPDATE users
             SET points = points + $1,
                 updated_at = NOW()
             WHERE address = $2`,
            [coinsEarned, address]
          );
          console.log(`✅ Credited ${coinsEarned} points (server-derived) to ${address.slice(0, 8)}...`);
        } catch (pointsError) {
          console.error('❌ Error crediting match reward:', pointsError.message);
        }
      }

      console.log('✅ Match save completed successfully');
      res.json({
        success: true,
        match: matchResult.rows[0],
        winnerAddress,
        coinsEarned,
      });
    } catch (dbError) {
      console.error('❌ Database error saving match:', dbError.message);

      if (dbError.code === '42P01' || dbError.message.includes('does not exist')) {
        return res.status(500).json({
          success: false,
          message: 'Database table does not exist. Please run: npm run db:migrate',
          error: dbError.code,
        });
      }

      if (dbError.code === '23503') {
        try {
          await ensureUser(db, address);

          const matchId = hasSuppliedMatchId ? suppliedMatchId : randomUUID();
          const seed = Math.floor(Math.random() * 1000000);
          const checksum = '';
          const matchResult = await db.query(
            `INSERT INTO matches (
              match_id, mode, p1_address, p1_score, duration_ms, room_code,
              winner_address, coins_awarded, seed, checksum, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
            RETURNING *`,
            [
              matchId,
              normalizedMode,
              address,
              validatedScore,
              validatedDuration,
              normalizedRoomCode || null,
              winnerAddress,
              coinsEarned,
              seed,
              checksum,
            ]
          );

          await db.query(
            `INSERT INTO leaderboard (address, best_score, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (address)
             DO UPDATE SET
               best_score = GREATEST(leaderboard.best_score, $2),
               updated_at = NOW()`,
            [address, validatedScore]
          );

          if (coinsEarned > 0) {
            await db.query(
              `UPDATE users SET points = points + $1, updated_at = NOW() WHERE address = $2`,
              [coinsEarned, address]
            );
          }

          return res.json({
            success: true,
            match: matchResult.rows[0],
            winnerAddress,
            coinsEarned,
          });
        } catch (retryError) {
          console.error('❌ Retry failed:', retryError.message);
        }
      }

      res.status(500).json({
        success: false,
        message: dbError.message || 'Failed to save match',
        error: dbError.code,
        detail: dbError.detail,
        constraint: dbError.constraint,
      });
    }
  } catch (error) {
    console.error('❌ Error in save match endpoint:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ 
      success: false, 
      message: error.message || 'Unknown error',
      error: error.code,
      detail: error.detail || (process.env.NODE_ENV === 'development' ? error.stack : undefined)
    });
  }
});

  return router;
}

export default createMatchesRouter();
