/**
 * One-off repair: recompute created_at for device='Mac' rows from the
 * authoritative local session logs (JSONL event times), fixing the
 * double-applied +8h/+16h timezone shift introduced by the tz patch
 * (rows written 2026-11-11). Phone rows and pre-patch Mac rows are left
 * untouched: they only get updated when the stored value differs from the
 * JSONL-derived event time by more than 60 seconds.
 */
import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { createHash } from 'node:crypto';
import { projectEvent } from '../lib/projector.js';
import { dshHome } from '../lib/config.js';

/** Same row-id hashing the DatabaseBackend applies on write. */
const storedId = (sessionId, value) =>
    createHash('sha256').update(`message ${sessionId}\0${value}`).digest('hex').slice(0, 36);

const sessionsRoot = join(dshHome(), 'sessions');
const TOLERANCE_MS = 60_000;

function zstdDecode(file) {
    return new Promise((resolve, reject) => {
        const child = spawn('zstd', ['-dc', file]);
        const chunks = [];
        child.stdout.on('data', (c) => chunks.push(c));
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`zstd exited ${code} for ${file}`)));
    });
}

const rowEvents = [];
const workspaces = await readdir(sessionsRoot);
for (const ws of workspaces) {
    const wsDir = join(sessionsRoot, ws);
    let sessions;
    try { sessions = await readdir(wsDir); } catch { continue; }
    for (const sessionId of sessions) {
        const dir = join(wsDir, sessionId);
        let entries;
        try { entries = await readdir(dir); } catch { continue; }
        const jsonl = entries.find((f) => f === 'session.v4.jsonl');
        const zstdFile = entries.find((f) => f === 'session.v4.jsonl.zstd');
        let text;
        try {
            text = jsonl ? await readFile(join(dir, jsonl), 'utf8') : zstdFile ? await zstdDecode(join(dir, zstdFile)) : null;
        } catch (error) { console.error(`read failed ${sessionId}:`, error.message); continue; }
        if (!text) continue;
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            let event;
            try { event = JSON.parse(line); } catch { continue; }
            const row = projectEvent(null, event, sessionId);
            if (row && row.id instanceof Date === false && row.createdAt instanceof Date && !Number.isNaN(row.createdAt.getTime())) {
                rowEvents.push({ id: storedId(row.sessionId ?? sessionId, row.id), sessionId: row.sessionId ?? sessionId, createdAt: row.createdAt });
            }
        }
    }
}
console.log(`computed ${rowEvents.length} row timestamps from local logs`);

const db = await mysql.createConnection({ host: '118.89.22.135', port: 3306, user: 'root', password: 'mysql_wt8jE3', database: 'dsh_memory' });

let fixed = 0, checked = 0, alreadyOk = 0, missing = 0;
const CHUNK = 400;
// DATETIME columns store raw wall clock: target wall = local Beijing wall of
// the true event instant.
const wallOf = (ms) => {
    const d = new Date(ms + 8 * 3600_000);
    return d.toISOString().slice(0, 19).replace('T', ' ');
};
for (let i = 0; i < rowEvents.length; i += CHUNK) {
    const chunk = rowEvents.slice(i, i + CHUNK);
    const ids = chunk.map((r) => r.id);
    const [rows] = await db.query('select id, cast(created_at as char) ca from ai_messages where id in (?) and device = "Mac"', [ids]);
    const byId = new Map(rows.map((r) => [r.id, r.ca]));
    for (const r of chunk) {
        const stored = byId.get(r.id);
        if (!stored) { missing++; continue; }
        checked++;
        const storedMs = new Date(stored.replace(' ', 'T') + '+08:00').getTime();
        const wantMs = r.createdAt.getTime();
        if (Math.abs(storedMs - wantMs) <= TOLERANCE_MS) { alreadyOk++; continue; }
        const wall = wallOf(wantMs);
        await db.query('update ai_messages set created_at = ? where id = ?', [wall, r.id]);
        fixed++;
    }
}
console.log(JSON.stringify({ checked, fixed, alreadyOk, missing }));

// Rollups: recompute first/last message timestamps per affected session.
const [hist] = await db.query(`select h.id, h.session_id from ai_chat_histories h where h.device = "Mac"`);
let histFixed = 0;
for (const h of hist) {
    const [mm] = await db.query('select min(created_at) mn, max(created_at) mx, count(*) n from ai_messages where session_id = ? and history_id = ? and deleted_at is null', [h.session_id, h.id]);
    if (!mm[0]?.n) continue;
    const mn = mm[0].mn instanceof Date ? mm[0].mn : null;
    const mx = mm[0].mx instanceof Date ? mm[0].mx : null;
    if (!mn || !mx) continue;
    // mysql2 returns DATETIME as a local-zone Date — format local fields directly.
    const wall = (d) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ` +
        `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    await db.query('update ai_chat_histories set first_message_at = ?, last_message_at = ? where id = ?', [wall(mn), wall(mx), h.id]);
    histFixed++;
}
console.log(JSON.stringify({ histFixed }));
await db.end();
