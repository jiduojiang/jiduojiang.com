// functions/learning/brain-ladder/api.ts
// Brain Ladder online rooms.
//
// POST { action: "create" | "join" | "sync" | "leave", ... }
//
// A room holds at most two players. Each player writes only their own row, so
// two polling clients never overwrite each other. The client polls every two
// seconds and gets the other player's live level and score back.

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function cleanName(value, fallback) {
  const name = String(value == null ? "" : value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 12);
  return name || fallback;
}

function clampInt(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function makeCode() {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < bytes.length; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

async function roomState(db, code) {
  const room = await db.prepare("SELECT code FROM rooms WHERE code = ?").bind(code).first();
  if (!room) return null;
  const result = await db
    .prepare(
      "SELECT slot, name, level, score, lives, finished, updated_at " +
      "FROM players WHERE room_code = ? ORDER BY slot"
    )
    .bind(code)
    .all();
  return { code: code, players: result.results || [] };
}

async function cleanupOldRooms(db, now) {
  try {
    const cutoff = now - ROOM_TTL_MS;
    await db.batch([
      db.prepare("DELETE FROM players WHERE room_code IN (SELECT code FROM rooms WHERE updated_at < ?)").bind(cutoff),
      db.prepare("DELETE FROM rooms WHERE updated_at < ?").bind(cutoff),
    ]);
  } catch (err) {
    // Cleanup is best-effort; never stop a new room because of it.
  }
}

async function createRoom(db, body) {
  const name = cleanName(body.name, "Player 1");
  const token = crypto.randomUUID();
  const now = Date.now();

  await cleanupOldRooms(db, now);

  let code = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = makeCode();
    try {
      await db
        .prepare("INSERT INTO rooms (code, created_at, updated_at) VALUES (?, ?, ?)")
        .bind(candidate, now, now)
        .run();
      code = candidate;
      break;
    } catch (err) {
      // Collision (or a transient error) — try another code.
    }
  }

  if (!code) {
    return json({ ok: false, error: "Could not make a room. Try again." }, 500);
  }

  try {
    await db
      .prepare(
        "INSERT INTO players (room_code, slot, token, name, level, score, lives, finished, updated_at) " +
        "VALUES (?, 1, ?, ?, 1, 0, 3, 0, ?)"
      )
      .bind(code, token, name, now)
      .run();
  } catch (err) {
    await db.prepare("DELETE FROM rooms WHERE code = ?").bind(code).run().catch(function () {});
    return json({ ok: false, error: "Could not make a room. Try again." }, 500);
  }

  const room = await roomState(db, code);
  return json({ ok: true, code: code, slot: 1, token: token, room: room });
}

async function joinRoom(db, body) {
  const code = String(body.code || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{5}$/.test(code)) {
    return json({ ok: false, error: "That room code doesn't look right." }, 400);
  }

  const room = await db.prepare("SELECT code FROM rooms WHERE code = ?").bind(code).first();
  if (!room) {
    return json({ ok: false, error: "Room not found. Check the code." }, 404);
  }

  const occupied = await db
    .prepare("SELECT slot FROM players WHERE room_code = ? ORDER BY slot")
    .bind(code)
    .all();
  const used = new Set((occupied.results || []).map(function (row) { return row.slot; }));

  let slot = 0;
  if (!used.has(1)) slot = 1;
  else if (!used.has(2)) slot = 2;
  else return json({ ok: false, error: "This room already has two players." }, 409);

  const token = crypto.randomUUID();
  const name = cleanName(body.name, slot === 1 ? "Player 1" : "Player 2");
  const now = Date.now();

  try {
    await db
      .prepare(
        "INSERT INTO players (room_code, slot, token, name, level, score, lives, finished, updated_at) " +
        "VALUES (?, ?, ?, ?, 1, 0, 3, 0, ?)"
      )
      .bind(code, slot, token, name, now)
      .run();
  } catch (err) {
    return json({ ok: false, error: "This room already has two players." }, 409);
  }

  await db.prepare("UPDATE rooms SET updated_at = ? WHERE code = ?").bind(now, code).run().catch(function () {});

  const state = await roomState(db, code);
  return json({ ok: true, code: code, slot: slot, token: token, room: state });
}

async function syncRoom(db, body) {
  const code = String(body.code || "").trim().toUpperCase();
  const slot = Number(body.slot);
  const token = String(body.token || "");

  if (!code || (slot !== 1 && slot !== 2) || !token) {
    return json({ ok: false, error: "Missing room details." }, 400);
  }

  const level = clampInt(body.level, 1, 10, 1);
  const score = clampInt(body.score, 0, 1000000, 0);
  const lives = clampInt(body.lives, 0, 3, 3);
  const finished = body.finished ? 1 : 0;
  const now = Date.now();

  const result = await db
    .prepare(
      "UPDATE players SET level = ?, score = ?, lives = ?, finished = ?, updated_at = ? " +
      "WHERE room_code = ? AND slot = ? AND token = ?"
    )
    .bind(level, score, lives, finished, now, code, slot, token)
    .run();

  if (!result.success || !result.meta || Number(result.meta.changes) === 0) {
    return json({ ok: false, error: "Room not found or you left it." }, 403);
  }

  await db.prepare("UPDATE rooms SET updated_at = ? WHERE code = ?").bind(now, code).run().catch(function () {});

  const room = await roomState(db, code);
  if (!room) {
    return json({ ok: false, error: "Room not found." }, 404);
  }
  return json({ ok: true, room: room });
}

async function leaveRoom(db, body) {
  const code = String(body.code || "").trim().toUpperCase();
  const slot = Number(body.slot);
  const token = String(body.token || "");

  if (!code || (slot !== 1 && slot !== 2) || !token) {
    return json({ ok: false, error: "Missing room details." }, 400);
  }

  await db
    .prepare("DELETE FROM players WHERE room_code = ? AND slot = ? AND token = ?")
    .bind(code, slot, token)
    .run();

  const remaining = await db
    .prepare("SELECT COUNT(*) AS n FROM players WHERE room_code = ?")
    .bind(code)
    .first();

  if (!remaining || Number(remaining.n) === 0) {
    await db.prepare("DELETE FROM rooms WHERE code = ?").bind(code).run().catch(function () {});
  }

  return json({ ok: true });
}

export const onRequestPost = async (context) => {
  const db = context.env.DB_LEARNING_BRAIN_LADDER;
  if (!db) {
    return json({ ok: false, error: "Rooms are not set up yet." }, 500);
  }

  let body = null;
  try {
    body = await context.request.json();
  } catch (err) {
    return json({ ok: false, error: "Bad request." }, 400);
  }

  const action = body && body.action;
  if (action === "create") return createRoom(db, body);
  if (action === "join") return joinRoom(db, body);
  if (action === "sync") return syncRoom(db, body);
  if (action === "leave") return leaveRoom(db, body);

  return json({ ok: false, error: "Unknown action." }, 400);
};
