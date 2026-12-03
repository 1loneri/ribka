import {randomInt} from 'node:crypto';
import {frameCatalog} from './frames.js';

const interval = 72 * 60 * 60 * 1000;
const rewards = ['signal-ring', 'mercury-ring', 'hud-ring', 'ultra', 'thorn', 'shy'];

export function createSecretCases(db, transaction, start = Date.now()) {
 db.exec(`
  CREATE TABLE IF NOT EXISTS secret_case_schedule (
   id INTEGER PRIMARY KEY CHECK(id=1), next_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS secret_case_awards (
   id INTEGER PRIMARY KEY, player_id TEXT NOT NULL, awarded_at INTEGER NOT NULL, frame_id TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS secret_case_one_pending ON secret_case_awards(player_id) WHERE frame_id IS NULL;
 `);
 db.prepare('INSERT OR IGNORE INTO secret_case_schedule VALUES(1,?)').run(start + interval);

 function notify(key, id, title, body, url, now) {
  db.prepare("INSERT INTO account_notifications(event_key,owner_id,kind,title,body,url,created_at) VALUES(?,?,'prize',?,?,?,?)").run(key,id,title,body,url,now);
 }

 function draw(now = Date.now()) {
  return transaction(() => {
   if (db.prepare('SELECT next_at FROM secret_case_schedule WHERE id=1').get().next_at > now) return;
   const winner = db.prepare(`
    SELECT p.id FROM players p JOIN site_visitors v ON v.player_id=p.id
    WHERE NOT EXISTS (SELECT 1 FROM secret_case_awards a WHERE a.player_id=p.id AND a.frame_id IS NULL)
    AND (SELECT COUNT(*) FROM frame_inventory f WHERE f.player_id=p.id AND f.frame_id IN (${rewards.map(() => '?').join(',')})) < ?
    ORDER BY random() LIMIT 1
   `).get(...rewards, rewards.length);
   if (!winner) return;
   const award = db.prepare('INSERT INTO secret_case_awards(player_id,awarded_at) VALUES(?,?)').run(winner.id,now);
   notify('secret-case:'+award.lastInsertRowid,winner.id,'Вечная мерзлота','Тебе выпал секретный кейс. Открой его на странице кейсов.','/cases',now);
   db.prepare('UPDATE secret_case_schedule SET next_at=? WHERE id=1').run(now + interval);
  });
 }

 function status(id) {
  return db.prepare('SELECT id FROM secret_case_awards WHERE player_id=? AND frame_id IS NULL').get(id) || null;
 }

 function open(id, awardId, now = Date.now()) {
  return transaction(() => {
   const award = db.prepare('SELECT frame_id FROM secret_case_awards WHERE id=? AND player_id=?').get(awardId,id);
   if (!award) throw Object.assign(Error('Секретный кейс не найден.'),{status:404});
   if (award.frame_id) return {frame:award.frame_id,label:frameCatalog[award.frame_id]};
   const owned = new Set(db.prepare('SELECT frame_id FROM frame_inventory WHERE player_id=?').all(id).map(row=>row.frame_id));
   const available = rewards.filter(frame=>!owned.has(frame));
   if (!available.length) throw Object.assign(Error('У тебя уже есть все рамки из этого кейса.'),{status:409});
   const frame = available[randomInt(available.length)];
   db.prepare('INSERT INTO frame_inventory(player_id,frame_id,granted_by,created_at) VALUES(?,?,?,?)').run(id,frame,'secret-case',now);
   db.prepare('UPDATE secret_case_awards SET frame_id=? WHERE id=?').run(frame,awardId);
   notify('secret-case-reward:'+awardId,id,'Новая рамка','Из «Вечной мерзлоты» выпала рамка «'+frameCatalog[frame]+'».','/profile',now);
   return {frame,label:frameCatalog[frame]};
  });
 }

 return {draw,status,open};
}
