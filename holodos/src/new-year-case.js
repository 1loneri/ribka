import {randomInt} from 'node:crypto';
import {frameCatalog} from './frames.js';

const start=Date.parse('2027-01-01T00:00:00+03:00');
const end=start+24*60*60*1000;
const frames=["new-year-deer","new-year-frost","new-year-maiden","new-year-snowman","new-year-garland"];

export function createNewYearCase(db,transaction,enabled=()=>true,awardEvent,rewardOptions={}){
 db.exec('CREATE TABLE IF NOT EXISTS new_year_case_2027(player_id TEXT PRIMARY KEY NOT NULL,awarded_at INTEGER NOT NULL,frame_id TEXT)');

 db.exec('CREATE TABLE IF NOT EXISTS new_year_settings(id INTEGER PRIMARY KEY CHECK(id=1),config TEXT NOT NULL)');
 db.prepare('INSERT OR IGNORE INTO new_year_settings VALUES(1,?)').run(JSON.stringify({title:'Новогодний кейс',description:'Внутри одна из пяти праздничных рамок.',art:'/assets/case-new-year.webp',cost:0,start,end,rewards:frames.map(id=>({id,weight:20}))}));
 function rewardId(id){return frameCatalog[id]?'frame-'+id:id;}
 function settings(){return JSON.parse(db.prepare('SELECT config FROM new_year_settings WHERE id=1').get().config);}
 function save(form){
  const title=String(form.get('title')||'').trim(),description=String(form.get('description')||'').trim(),art=String(form.get('art')||'').trim();
  const cost=form.get('price_unit')==='free'?0:Number(form.get('price_amount'));
  const begins=Date.parse(String(form.get('starts'))+':00+03:00'),ends=Date.parse(String(form.get('ends'))+':00+03:00');
  const rewards=form.getAll('rewards').map(id=>({id,weight:Number(form.get('weight_'+id))}));
  if(!title||title.length>100||description.length>500||!/^\/(?:assets\/[a-z0-9._-]+|api\/cosmetic-assets\/custom_[a-f0-9]{16})$/.test(art))throw Object.assign(Error('Проверь название, описание и адрес обложки.'),{status:400});
  if(!['free','w'].includes(form.get('price_unit'))||!Number.isSafeInteger(cost)||cost<0||cost>10000000||(form.get('price_unit')==='w'&&!cost)||!Number.isFinite(begins)||!Number.isFinite(ends)||ends<=begins)throw Object.assign(Error('Проверь цену и даты по МСК.'),{status:400});
  if(!rewards.length||new Set(rewards.map(r=>r.id)).size!==rewards.length||rewards.some(r=>!rewardOptions[r.id]&&!frames.includes(r.id)||!Number.isFinite(r.weight)||r.weight<=0||r.weight>100))throw Object.assign(Error('Выбери награды и положительные шансы.'),{status:400});
  const total=rewards.reduce((a,r)=>a+r.weight,0);
  db.prepare('UPDATE new_year_settings SET config=? WHERE id=1').run(JSON.stringify({title,description,art,cost,start:begins,end:ends,rewards:rewards.map(r=>({...r,weight:r.weight/total*100}))}));
 }
 function grant(login,now=Date.now()){
  const nick=String(login||'').trim().replace(/^@/,'').toLowerCase();
  if(!/^[a-z0-9_]{1,25}$/.test(nick))throw Object.assign(Error('Укажи Twitch-ник.'),{status:400});
  return transaction(()=>{
   const player=db.prepare('SELECT id FROM players WHERE login=? COLLATE NOCASE LIMIT 1').get(nick);
   if(!player)throw Object.assign(Error('Игрок не найден.'),{status:404});
   if(!db.prepare('INSERT OR IGNORE INTO new_year_case_2027(player_id,awarded_at) VALUES(?,?)').run(player.id,now).changes)throw Object.assign(Error('Этот аккаунт уже получил новогодний кейс.'),{status:409});
   db.prepare("INSERT OR IGNORE INTO account_notifications(event_key,owner_id,kind,title,body,url,created_at) VALUES(?,?,'prize',?,'Твой кейс ждёт на странице кейсов.','/cases',?)").run('new-year-case-2027:'+player.id,player.id,settings().title,now);
  });
 }
 function history(){return db.prepare('SELECT p.login,a.awarded_at,a.frame_id FROM new_year_case_2027 a JOIN players p ON p.id=a.player_id ORDER BY a.awarded_at DESC LIMIT 20').all();}

 function distribute(now=Date.now()){
  const config=settings();
  if(!enabled('case:new-year')||now<config.start||now>=config.end)return;
  transaction(()=>{
   db.prepare('INSERT OR IGNORE INTO new_year_case_2027(player_id,awarded_at) SELECT v.player_id,? FROM site_visitors v JOIN players p ON p.id=v.player_id').run(now);
   db.prepare(`INSERT OR IGNORE INTO account_notifications(event_key,owner_id,kind,title,body,url,created_at)
    SELECT 'new-year-case-2027:'||player_id,player_id,'prize','Новогодний кейс','Твой новогодний кейс ждёт на странице кейсов.','/cases',awarded_at
    FROM new_year_case_2027 WHERE awarded_at=?`).run(now);
  });
 }

 function status(id){
  const row=db.prepare('SELECT frame_id FROM new_year_case_2027 WHERE player_id=?').get(id);
  return row?{available:!row.frame_id&&enabled('case:new-year'),cost:settings().cost,label:row.frame_id?(rewardOptions[rewardId(row.frame_id)]?.label||frameCatalog[row.frame_id]):null}:null;
 }

 function open(id,now=Date.now()){
  return transaction(()=>{
   const row=db.prepare('SELECT frame_id FROM new_year_case_2027 WHERE player_id=?').get(id);
   if(!row)throw Object.assign(Error('Новогодний кейс ещё не выдан.'),{status:404});
   if(row.frame_id){const previous=db.prepare('SELECT reward_json FROM case_openings WHERE request_id=? AND player_id=?').get('new-year-2027:'+id,id);const result=previous?JSON.parse(previous.reward_json):rewardOptions[rewardId(row.frame_id)];return {frame:result?.frame||null,label:result?.label||frameCatalog[row.frame_id]};}
   if(!enabled('case:new-year'))throw Object.assign(Error('Кейс выключен администратором.'),{status:409});
   const config=settings();
   const owned=new Set(db.prepare('SELECT frame_id FROM frame_inventory WHERE player_id=?').all(id).map(item=>item.frame_id));
   const available=config.rewards.filter(r=>(!rewardOptions[rewardId(r.id)]?.frame||!owned.has(rewardOptions[rewardId(r.id)].frame))&&enabled('reward:'+rewardId(r.id)));
   if(!available.length)throw Object.assign(Error('У тебя уже есть все новогодние рамки.'),{status:409});
   if(config.cost&&!db.prepare('UPDATE players SET balance=balance-? WHERE id=? AND balance>=?').run(config.cost,id,config.cost).changes)throw Object.assign(Error('Не хватает W для открытия.'),{status:409});
   let point=randomInt(1000000000)/1000000000*available.reduce((sum,r)=>sum+r.weight,0);
   const frame=(available.find(r=>(point-=r.weight)<0)||available.at(-1)).id;
   const result=awardEvent(id,rewardId(frame),'new-year','new-year-2027:'+id,now);
   db.prepare('UPDATE new_year_case_2027 SET frame_id=? WHERE player_id=?').run(frame,id);
   return {frame:result.frame||null,label:result.label};
  });
 }

 return {distribute,status,open,settings,save,grant,history,frames};
}
