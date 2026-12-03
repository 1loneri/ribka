import {randomInt} from 'node:crypto';
import {frameCatalog,frameRarity} from './frames.js';

const hour = 60 * 60 * 1000;
const choices = Object.keys(frameRarity).filter(id=>frameRarity[id].label!=='Обычная');
const rewards = ['signal-ring', 'mercury-ring', 'hud-ring', 'ultra', 'thorn', 'shy'];

const wAmounts=[1000,2000,3000,5000,8000,10000];
const isW=id=>/^w-[1-9]\d{0,7}$/.test(id);
const label=id=>isW(id)?Number(id.slice(2)).toLocaleString('ru-RU')+' W':frameCatalog[id];
const switchKey=id=>'reward:'+(isW(id)?id:'frame-'+id);
function unpack(value){
 const data=typeof value==='string'?JSON.parse(value):value;
 return Array.isArray(data)?{cost:0,items:data.map(id=>({id,weight:100/data.length}))}:data;
}

export function createSecretCases(db, transaction, start = Date.now(), enabled = () => true, awardEvent, rewardOptions = {}) {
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
 if(!db.prepare('PRAGMA table_info(secret_case_settings)').all().some(column=>column.name==='description')){
  db.exec("ALTER TABLE secret_case_settings ADD COLUMN description TEXT NOT NULL DEFAULT 'Раз в 3 дня выпадает одному случайному игроку. Награду можно получить при открытии кейса.'");
 }
 db.prepare('INSERT OR IGNORE INTO secret_case_settings(id,enabled,hours,rewards) VALUES(1,1,72,?)').run(JSON.stringify(rewards));
 db.exec('CREATE TABLE IF NOT EXISTS secret_case_content_updates(key TEXT PRIMARY KEY,created_at INTEGER NOT NULL)');
 const fontMarker='rare-name-font-rewards-20261203';
 if(!db.prepare('SELECT 1 FROM secret_case_content_updates WHERE key=?').get(fontMarker))transaction(()=>{
  const row=db.prepare('SELECT rewards FROM secret_case_settings WHERE id=1').get(),config=unpack(row.rewards),items=config.items||[];
  const existing=new Set(items.map(item=>item.id)),missing=Object.keys(rewardOptions).filter(id=>id.startsWith('name_font-')&&!existing.has(id));
  if(missing.length&&items.length){
   const added=missing.length*.1,total=items.reduce((sum,item)=>sum+item.weight,0),remaining=100-added;
   const adjusted=items.map(item=>({...item,weight:item.weight/total*remaining}));
   db.prepare('UPDATE secret_case_settings SET rewards=? WHERE id=1').run(JSON.stringify({...config,items:[...adjusted,...missing.map(id=>({id,weight:.1}))]}));
  }
  db.prepare('INSERT INTO secret_case_content_updates VALUES(?,?)').run(fontMarker,Date.now());
 });

 function notify(key, id, title, body, url, now) {
  db.prepare("INSERT INTO account_notifications(event_key,owner_id,kind,title,body,url,created_at) VALUES(?,?,'prize',?,?,?,?)").run(key,id,title,body,url,now);
 }

 function rewardId(id){return frameCatalog[id]?'frame-'+id:id;}
 function option(id){return rewardOptions[rewardId(id)];}
 function title(id){return option(id)?.label||label(id);}
 function availableReward(id,owned){return !option(id)?.frame||!owned.has(option(id).frame);}
 function settings() {
  const row=db.prepare('SELECT enabled,hours,rewards,description FROM secret_case_settings WHERE id=1').get();
  const nextAt=db.prepare('SELECT next_at FROM secret_case_schedule WHERE id=1').get().next_at;
  return {...row,...unpack(row.rewards),nextAt};
 }

 function save(form, now=Date.now()) {
  const hours=Number(form.get('hours'));
  const description=String(form.get('description')??'').trim();
  if(description.length>500)throw Object.assign(Error('Описание должно быть не длиннее 500 символов.'),{status:400});
  const unit=form.get('price_unit');
  const cost=unit==='free'?0:Number(form.get('price_amount'));
  const pool=[...new Set(form.getAll('rewards'))].map(id=>({id,weight:Number(form.get('weight_'+id))}));
  const custom=String(form.get('custom_w_amount')||'').trim();
  if(custom){
   const amount=Number(custom);
   if(!Number.isSafeInteger(amount)||amount<1||amount>10000000)throw Object.assign(Error('Укажи сумму награды от 1 до 10 000 000 W.'),{status:400});
   const id='w-'+amount;
   if(pool.some(row=>row.id===id))throw Object.assign(Error('Такая сумма W уже выбрана в списке.'),{status:400});
   pool.push({id,weight:Number(form.get('custom_w_weight'))});
  }
  if(!Number.isInteger(hours)||hours<1||hours>8760)throw Object.assign(Error('Укажи интервал от 1 до 8760 часов.'),{status:400});
  if(!['free','w'].includes(unit)||!Number.isSafeInteger(cost)||cost<0||cost>10000000||(unit==='w'&&!cost))throw Object.assign(Error('Выбери бесплатное открытие или положительную цену в W.'),{status:400});
  if(!pool.length||pool.some(({id,weight})=>(!option(id)&&(!isW(id)||Number(id.slice(2))>10000000))||!Number.isFinite(weight)||weight<=0||weight>100))throw Object.assign(Error('Выбери награды и укажи для каждой шанс больше 0 и до 100%.'),{status:400});
  const total=pool.reduce((sum,row)=>sum+row.weight,0);
  const items=pool.map(({id,weight})=>({id,weight:weight/total*100}));
  transaction(()=>{
   const before=settings();
   db.prepare('UPDATE secret_case_settings SET enabled=?,hours=?,rewards=?,description=? WHERE id=1').run(Number(form.has('enabled')),hours,JSON.stringify({cost,items}),form.has('description')?description:before.description);
   if(hours!==before.hours)db.prepare('UPDATE secret_case_schedule SET next_at=? WHERE id=1').run(now+hours*hour);
  });
 }

 function award(id, config, now) {
  const row=db.prepare('INSERT INTO secret_case_awards(player_id,awarded_at,reward_pool) VALUES(?,?,?)').run(id,now,JSON.stringify({cost:config.cost,items:config.items}));
  notify('secret-case:'+row.lastInsertRowid,id,'Вечная мерзлота','Тебе выпал секретный кейс. Открой его на странице кейсов.','/cases',now);
 }

 function grant(login, now=Date.now()) {
  const nick=String(login||'').trim().replace(/^@/,'').toLowerCase();
  if(!/^[a-z0-9_]{1,25}$/.test(nick))throw Object.assign(Error('Укажи Twitch-ник.'),{status:400});
  return transaction(()=>{
   const player=db.prepare('SELECT id FROM players WHERE login=? COLLATE NOCASE LIMIT 1').get(nick);
   if(!player)throw Object.assign(Error('Игрок не найден.'),{status:404});
   if(status(player.id))throw Object.assign(Error('У игрока уже есть неоткрытый кейс.'),{status:409});
   const config=settings();
   const pool=config.items.filter(row=>enabled('reward:'+rewardId(row.id)));
   const owned=new Set(db.prepare('SELECT frame_id FROM frame_inventory WHERE player_id=?').all(player.id).map(row=>row.frame_id));
   if(pool.every(({id})=>!availableReward(id,owned)))throw Object.assign(Error('У игрока уже есть все рамки из кейса.'),{status:409});
   award(player.id,{...config,items:pool},now);
  });
 }

 function draw(now = Date.now()) {
  return transaction(() => {
   const config=settings();
   if(!config.enabled||!enabled('case:permafrost')||config.nextAt>now)return;
   const pool=config.items.filter(row=>enabled(switchKey(row.id)));
   const frames=pool.map(row=>option(row.id)?.frame).filter(Boolean);
   if(!pool.length)return;
   const winner=db.prepare(`
    SELECT p.id FROM players p JOIN site_visitors v ON v.player_id=p.id
    WHERE NOT EXISTS (SELECT 1 FROM secret_case_awards a WHERE a.player_id=p.id AND a.frame_id IS NULL)
    AND (? OR (SELECT COUNT(*) FROM frame_inventory f WHERE f.player_id=p.id AND f.frame_id IN (${frames.map(()=>'?').join(',')})) < ?)
    ORDER BY random() LIMIT 1
   `).get(Number(pool.some(row=>!option(row.id)?.frame)),...frames,frames.length);
   if(!winner)return;
   award(winner.id,{...config,items:pool},now);
   db.prepare('UPDATE secret_case_schedule SET next_at=? WHERE id=1').run(now+config.hours*hour);
  });
 }

 function status(id) {
  const row=db.prepare('SELECT id,reward_pool FROM secret_case_awards WHERE player_id=? AND frame_id IS NULL').get(id);
  return row?{id:row.id,cost:unpack(row.reward_pool||rewards).cost}:null;
 }

 function open(id, awardId, now = Date.now()) {
  return transaction(() => {
   const award = db.prepare('SELECT frame_id,reward_pool FROM secret_case_awards WHERE id=? AND player_id=?').get(awardId,id);
   if (!award) throw Object.assign(Error('Секретный кейс не найден.'),{status:404});
   if (award.frame_id) return {label:title(award.frame_id),frame:option(award.frame_id)?.frame||null};
   if(!enabled('case:permafrost'))throw Object.assign(Error('Кейс временно выключен.'),{status:409});
   const owned = new Set(db.prepare('SELECT frame_id FROM frame_inventory WHERE player_id=?').all(id).map(row=>row.frame_id));
   const {cost,items}=unpack(award.reward_pool||rewards);
   const available=items.filter(({id})=>availableReward(id,owned)&&enabled('reward:'+rewardId(id)));
   if(!available.length)throw Object.assign(Error('Сейчас в кейсе нет доступных наград.'),{status:409});
   if(cost){
    const paid=db.prepare('UPDATE players SET balance=balance-? WHERE id=? AND balance>=?').run(cost,id,cost);
    if(!paid.changes)throw Object.assign(Error('Не хватает W для открытия кейса.'),{status:409});
   }
   const total=available.reduce((sum,row)=>sum+row.weight,0);
   let drawAt=randomInt(1000000000)/1000000000*total;
   const reward=(available.find(row=>(drawAt-=row.weight)<0)||available.at(-1)).id;
   const result=awardEvent(id,rewardId(reward),'permafrost','permafrost:'+awardId,now);
   db.prepare('UPDATE secret_case_awards SET frame_id=? WHERE id=?').run(reward,awardId);
   notify('secret-case-reward:'+awardId,id,'Награда из «Вечной мерзлоты»','Твой приз: '+result.label+'.','/profile',now);
   return {label:result.label,frame:result.frame||null};
  });
 }

 function history(){
  return db.prepare('SELECT p.login,a.awarded_at,a.frame_id FROM secret_case_awards a JOIN players p ON p.id=a.player_id ORDER BY a.id DESC LIMIT 20').all();
 }

 return {draw,status,open,settings,save,grant,history,choices,wAmounts,label:title};
}
