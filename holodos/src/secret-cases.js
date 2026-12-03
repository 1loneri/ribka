import {randomInt} from 'node:crypto';
import {frameCatalog,frameRarity} from './frames.js';

const hour = 60 * 60 * 1000;
const choices = Object.keys(frameRarity).filter(id=>frameRarity[id].label!=='Обычная');
const rewards = ['signal-ring', 'mercury-ring', 'hud-ring', 'ultra', 'thorn', 'shy'];

export function createSecretCases(db, transaction, start = Date.now(), enabled = () => true) {
 db.exec(`
  CREATE TABLE IF NOT EXISTS secret_case_schedule (
   id INTEGER PRIMARY KEY CHECK(id=1), next_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS secret_case_settings (
   id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, hours INTEGER NOT NULL, rewards TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS secret_case_awards (
   id INTEGER PRIMARY KEY, player_id TEXT NOT NULL, awarded_at INTEGER NOT NULL, frame_id TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS secret_case_one_pending ON secret_case_awards(player_id) WHERE frame_id IS NULL;
 `);
 if(!db.prepare('PRAGMA table_info(secret_case_awards)').all().some(column=>column.name==='reward_pool')){
  db.exec('ALTER TABLE secret_case_awards ADD COLUMN reward_pool TEXT');
 }
 db.prepare('INSERT OR IGNORE INTO secret_case_schedule VALUES(1,?)').run(start + 72*hour);
 db.prepare('INSERT OR IGNORE INTO secret_case_settings VALUES(1,1,72,?)').run(JSON.stringify(rewards));

 function notify(key, id, title, body, url, now) {
  db.prepare("INSERT INTO account_notifications(event_key,owner_id,kind,title,body,url,created_at) VALUES(?,?,'prize',?,?,?,?)").run(key,id,title,body,url,now);
 }

 function settings() {
  const row=db.prepare('SELECT enabled,hours,rewards FROM secret_case_settings WHERE id=1').get();
  const nextAt=db.prepare('SELECT next_at FROM secret_case_schedule WHERE id=1').get().next_at;
  return {...row,rewards:JSON.parse(row.rewards),nextAt};
 }

 function save(form, now=Date.now()) {
  const hours=Number(form.get('hours'));
  const pool=[...new Set(form.getAll('rewards'))];
  if(!Number.isInteger(hours)||hours<1||hours>8760)throw Object.assign(Error('Укажи интервал от 1 до 8760 часов.'),{status:400});
  if(!pool.length||pool.some(frame=>!choices.includes(frame)))throw Object.assign(Error('Выбери хотя бы одну редкую рамку из списка.'),{status:400});
  transaction(()=>{
   const before=settings();
   db.prepare('UPDATE secret_case_settings SET enabled=?,hours=?,rewards=? WHERE id=1').run(Number(form.has('enabled')),hours,JSON.stringify(pool));
   if(hours!==before.hours)db.prepare('UPDATE secret_case_schedule SET next_at=? WHERE id=1').run(now+hours*hour);
  });
 }

 function award(id, pool, now) {
  const row=db.prepare('INSERT INTO secret_case_awards(player_id,awarded_at,reward_pool) VALUES(?,?,?)').run(id,now,JSON.stringify(pool));
  notify('secret-case:'+row.lastInsertRowid,id,'Вечная мерзлота','Тебе выпал секретный кейс. Открой его на странице кейсов.','/cases',now);
 }

 function grant(login, now=Date.now()) {
  const nick=String(login||'').trim().replace(/^@/,'').toLowerCase();
  if(!/^[a-z0-9_]{1,25}$/.test(nick))throw Object.assign(Error('Укажи Twitch-ник.'),{status:400});
  return transaction(()=>{
   const player=db.prepare('SELECT id FROM players WHERE login=? COLLATE NOCASE LIMIT 1').get(nick);
   if(!player)throw Object.assign(Error('Игрок не найден.'),{status:404});
   if(status(player.id))throw Object.assign(Error('У игрока уже есть неоткрытый кейс.'),{status:409});
   const pool=settings().rewards.filter(frame=>enabled('reward:frame-'+frame));
   const owned=new Set(db.prepare('SELECT frame_id FROM frame_inventory WHERE player_id=?').all(player.id).map(row=>row.frame_id));
   if(pool.every(frame=>owned.has(frame)))throw Object.assign(Error('У игрока уже есть все рамки из кейса.'),{status:409});
   award(player.id,pool,now);
  });
 }

 function draw(now = Date.now()) {
  return transaction(() => {
   const config=settings();
   if(!config.enabled||!enabled('case:permafrost')||config.nextAt>now)return;
   const pool=config.rewards.filter(frame=>enabled('reward:frame-'+frame));
   if(!pool.length)return;
   const winner=db.prepare(`
    SELECT p.id FROM players p JOIN site_visitors v ON v.player_id=p.id
    WHERE NOT EXISTS (SELECT 1 FROM secret_case_awards a WHERE a.player_id=p.id AND a.frame_id IS NULL)
    AND (SELECT COUNT(*) FROM frame_inventory f WHERE f.player_id=p.id AND f.frame_id IN (${pool.map(()=>'?').join(',')})) < ?
    ORDER BY random() LIMIT 1
   `).get(...pool,pool.length);
   if(!winner)return;
   award(winner.id,pool,now);
   db.prepare('UPDATE secret_case_schedule SET next_at=? WHERE id=1').run(now+config.hours*hour);
  });
 }

 function status(id) {
  return db.prepare('SELECT id FROM secret_case_awards WHERE player_id=? AND frame_id IS NULL').get(id) || null;
 }

 function open(id, awardId, now = Date.now()) {
  return transaction(() => {
   const award = db.prepare('SELECT frame_id,reward_pool FROM secret_case_awards WHERE id=? AND player_id=?').get(awardId,id);
   if (!award) throw Object.assign(Error('Секретный кейс не найден.'),{status:404});
   if (award.frame_id) return {frame:award.frame_id,label:frameCatalog[award.frame_id]};
   if(!enabled('case:permafrost'))throw Object.assign(Error('Кейс временно выключен.'),{status:409});
   const owned = new Set(db.prepare('SELECT frame_id FROM frame_inventory WHERE player_id=?').all(id).map(row=>row.frame_id));
   const pool=award.reward_pool?JSON.parse(award.reward_pool):rewards;
   const available = pool.filter(frame=>!owned.has(frame)&&enabled('reward:frame-'+frame));
   if (!available.length) throw Object.assign(Error('Сейчас в кейсе нет доступных новых рамок.'),{status:409});
   const frame = available[randomInt(available.length)];
   db.prepare('INSERT INTO frame_inventory(player_id,frame_id,granted_by,created_at) VALUES(?,?,?,?)').run(id,frame,'secret-case',now);
   db.prepare('UPDATE secret_case_awards SET frame_id=? WHERE id=?').run(frame,awardId);
   notify('secret-case-reward:'+awardId,id,'Новая рамка','Из «Вечной мерзлоты» выпала рамка «'+frameCatalog[frame]+'».','/profile',now);
   return {frame,label:frameCatalog[frame]};
  });
 }

 function history(){
  return db.prepare('SELECT p.login,a.awarded_at,a.frame_id FROM secret_case_awards a JOIN players p ON p.id=a.player_id ORDER BY a.id DESC LIMIT 20').all();
 }

 return {draw,status,open,settings,save,grant,history,choices};
}
