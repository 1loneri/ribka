import {randomInt} from 'node:crypto';
import {frameCatalog} from './frames.js';

const start=Date.parse('2027-01-01T00:00:00+03:00');
const end=start+24*60*60*1000;
const frames=["new-year-deer","new-year-frost","new-year-maiden","new-year-snowman","new-year-garland"];

export function createNewYearCase(db,transaction){
 db.exec('CREATE TABLE IF NOT EXISTS new_year_case_2027(player_id TEXT PRIMARY KEY NOT NULL,awarded_at INTEGER NOT NULL,frame_id TEXT)');

 function distribute(now=Date.now()){
  if(now<start||now>=end)return;
  transaction(()=>{
   db.prepare('INSERT OR IGNORE INTO new_year_case_2027(player_id,awarded_at) SELECT v.player_id,? FROM site_visitors v JOIN players p ON p.id=v.player_id').run(now);
   db.prepare(`INSERT OR IGNORE INTO account_notifications(event_key,owner_id,kind,title,body,url,created_at)
    SELECT 'new-year-case-2027:'||player_id,player_id,'prize','Новогодний кейс','Твой новогодний кейс ждёт на странице кейсов.','/cases',awarded_at
    FROM new_year_case_2027 WHERE awarded_at=?`).run(now);
  });
 }

 function status(id){
  const row=db.prepare('SELECT frame_id FROM new_year_case_2027 WHERE player_id=?').get(id);
  return row?{available:!row.frame_id,label:row.frame_id?frameCatalog[row.frame_id]:null}:null;
 }

 function open(id,now=Date.now()){
  return transaction(()=>{
   const row=db.prepare('SELECT frame_id FROM new_year_case_2027 WHERE player_id=?').get(id);
   if(!row)throw Object.assign(Error('Новогодний кейс ещё не выдан.'),{status:404});
   if(row.frame_id)return {frame:row.frame_id,label:frameCatalog[row.frame_id]};
   const owned=new Set(db.prepare('SELECT frame_id FROM frame_inventory WHERE player_id=?').all(id).map(item=>item.frame_id));
   const available=frames.filter(frame=>!owned.has(frame));
   if(!available.length)throw Object.assign(Error('У тебя уже есть все новогодние рамки.'),{status:409});
   const frame=available[randomInt(available.length)];
   db.prepare('INSERT INTO frame_inventory(player_id,frame_id,granted_by,created_at) VALUES(?,?,?,?)').run(id,frame,'new-year-2027',now);
   db.prepare('UPDATE new_year_case_2027 SET frame_id=? WHERE player_id=?').run(frame,id);
   return {frame,label:frameCatalog[frame]};
  });
 }

 return {distribute,status,open};
}
