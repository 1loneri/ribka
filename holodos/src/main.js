import {spinCreditText} from './debts.js';
import {titlePreview} from './title-preview.js';
import {createAdminPlayer} from './admin-player.js';
import {adminSections} from './admin-sections.js';
import {createDuelFees} from './duel-fees.js';
import {renderBotCommands} from './bot-command-list.js';
import {renderCaseEditor,renderRewardGroups} from './case-admin.js';
import {createChannelConnections} from './channel-connections.js';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,existsSync,readFileSync} from 'node:fs';
import {createSite} from './site-server.js';
import {createStreamStatus} from './stream-status.js';
import {renderAdminPage} from './admin-page.js';
import {dirname} from 'node:path';
import {randomInt,randomBytes,scryptSync,createCipheriv,createDecipheriv,createHmac,timingSafeEqual} from 'node:crypto';
import tmi from 'tmi.js';

const channel=(process.env.TWITCH_CHANNEL||'war1ouss').toLowerCase();
const botLogin=(process.env.BOT_USERNAME||'bot_leha_ai').toLowerCase();
const publicUrl=(process.env.PUBLIC_URL||'http://localhost:3000').replace(/\/$/,'');
const port=Number(process.env.PORT||3000);
const pass=process.env.ADMIN_PASSWORD||'';
const secret=process.env.APP_SECRET||'';
const dbPath=process.env.DB_PATH||'/data/leha.sqlite';
const duelsEnabled=process.env.ENABLE_DUELS==='true';
const ECONOMY=JSON.parse(readFileSync(new URL('./economy-v1.1.json',import.meta.url),'utf8'));
const SHOP_PRICES=Object.freeze(ECONOMY.shopPricesW);
const invalidConfig=[];
if(!/^[a-z0-9_]{1,25}$/.test(channel))invalidConfig.push('TWITCH_CHANNEL');
if(!/^[a-z0-9_]{1,25}$/.test(botLogin))invalidConfig.push('BOT_USERNAME');
if(pass.length<16)invalidConfig.push('ADMIN_PASSWORD length must be >= 16');
if(secret.length<32)invalidConfig.push('APP_SECRET length must be >= 32');
if(!Number.isInteger(port)||port<1||port>65535)invalidConfig.push('PORT');
if(!/^https:\/\//.test(publicUrl)&&!/^http:\/\/localhost(?::\d+)?$/.test(publicUrl))invalidConfig.push('PUBLIC_URL needs HTTPS');
if(invalidConfig.length)throw Error('Invalid startup setting(s): '+invalidConfig.join(', '));
mkdirSync(dirname(dbPath),{recursive:true});
const db=new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
db.exec("CREATE TABLE IF NOT EXISTS players(id TEXT PRIMARY KEY,login TEXT NOT NULL,balance INTEGER NOT NULL DEFAULT 0,last_opened INTEGER NOT NULL DEFAULT 0,opens INTEGER NOT NULL DEFAULT 0,wins INTEGER NOT NULL DEFAULT 0,jackpots INTEGER NOT NULL DEFAULT 0);");
db.exec("CREATE TABLE IF NOT EXISTS seen(message_id TEXT PRIMARY KEY,created_at INTEGER NOT NULL);");
db.exec("CREATE TABLE IF NOT EXISTS duels(id INTEGER PRIMARY KEY AUTOINCREMENT,initiator_id TEXT NOT NULL,initiator_login TEXT NOT NULL,opponent_login TEXT NOT NULL,opponent_id TEXT,wager INTEGER NOT NULL CHECK(wager>0),status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined','expired','cancelled')),created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,resolved_at INTEGER,winner_id TEXT,fee INTEGER NOT NULL DEFAULT 0);");
db.exec('CREATE TABLE IF NOT EXISTS duel_rehab(player_id TEXT PRIMARY KEY NOT NULL,expires_at INTEGER NOT NULL)');
if(!db.prepare('PRAGMA table_info(duel_rehab)').all().some(column=>column.name==='manual_release'))db.exec('ALTER TABLE duel_rehab ADD COLUMN manual_release INTEGER NOT NULL DEFAULT 0');
db.prepare('UPDATE duel_rehab SET expires_at=expires_at-?,manual_release=1 WHERE manual_release=0 AND expires_at>?').run(23*60*60*1000,Date.now());
db.exec('CREATE TABLE IF NOT EXISTS duel_recipient_blocks(login TEXT PRIMARY KEY NOT NULL)');
db.exec("CREATE INDEX IF NOT EXISTS idx_duels_pending ON duels(status,opponent_login,expires_at);");
db.exec("CREATE TABLE IF NOT EXISTS shop_orders(id INTEGER PRIMARY KEY AUTOINCREMENT,player_id TEXT NOT NULL,login TEXT NOT NULL,vp INTEGER NOT NULL CHECK(vp IN (240,475,1000)),price INTEGER NOT NULL CHECK(price>0),status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','fulfilled','cancelled')),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);");
db.exec("CREATE INDEX IF NOT EXISTS idx_shop_user_orders ON shop_orders(player_id,id DESC);");
db.exec("CREATE INDEX IF NOT EXISTS idx_shop_pending ON shop_orders(status,id);");
db.exec("CREATE TABLE IF NOT EXISTS twitch_app(id INTEGER PRIMARY KEY CHECK(id=1),client_id TEXT NOT NULL,client_secret TEXT NOT NULL);");
db.exec("CREATE TABLE IF NOT EXISTS twitch_token(id INTEGER PRIMARY KEY CHECK(id=1),login TEXT NOT NULL,user_id TEXT NOT NULL,access TEXT NOT NULL,refresh TEXT NOT NULL,expires_at INTEGER NOT NULL);");
const key=scryptSync(secret,'leha-holodos-v1',32);
function encrypt(str){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);const enc=Buffer.concat([cipher.update(str,'utf8'),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),enc]).toString('base64');}
function decrypt(str){const b=Buffer.from(str,'base64'),dec=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));dec.setAuthTag(b.subarray(12,28));return Buffer.concat([dec.update(b.subarray(28)),dec.final()]).toString('utf8');}
function app(){const r=db.prepare('SELECT * FROM twitch_app WHERE id=1').get();return r?{id:r.client_id,secret:decrypt(r.client_secret)}:null;}
function current(){const r=db.prepare('SELECT * FROM twitch_token WHERE id=1').get();return r?{...r,access:decrypt(r.access),refresh:decrypt(r.refresh)}:null;}
function saveToken(data,user){db.prepare('INSERT INTO twitch_token(id,login,user_id,access,refresh,expires_at) VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET login=excluded.login,user_id=excluded.user_id,access=excluded.access,refresh=excluded.refresh,expires_at=excluded.expires_at').run(user.login,user.user_id,encrypt(data.access_token),encrypt(data.refresh_token),Date.now()+Number(data.expires_in)*1000);}
async function tokenRequest(values){const a=app();if(!a)throw Error('Twitch-приложение ещё не настроено');const r=await fetch('https://id.twitch.tv/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:a.id,client_secret:a.secret,...values}),signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error('Twitch OAuth: '+r.status);return r.json();}
async function validate(access){const r=await fetch('https://id.twitch.tv/oauth2/validate',{headers:{Authorization:'OAuth '+access},signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error('Twitch отклонил токен: '+r.status);return r.json();}
async function refresh(){const old=current();if(!old)return null;const data=await tokenRequest({grant_type:'refresh_token',refresh_token:old.refresh});const user=await validate(data.access_token);if(user.user_id!==old.user_id||user.login.toLowerCase()!==botLogin)throw Error('Токен от другого Twitch-аккаунта');saveToken(data,user);return data.access_token;}
async function access(){const r=current();if(!r)return null;return r.expires_at<Date.now()+30*60*1000?refresh():r.access;}
function transaction(fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
db.exec('CREATE TABLE IF NOT EXISTS kiss_cooldowns(player_id TEXT PRIMARY KEY NOT NULL,next_at INTEGER NOT NULL)');
function seen(msg,now){return db.prepare('INSERT OR IGNORE INTO seen(message_id,created_at) VALUES(?,?)').run(msg,now).changes===1;}
const duelFees=createDuelFees(db,transaction);
function player(id,login){db.prepare('INSERT OR IGNORE INTO players(id,login) VALUES(?,?)').run(id,login);db.prepare('UPDATE players SET login=? WHERE id=? AND login<>?').run(login,id,login);return db.prepare('SELECT * FROM players WHERE id=?').get(id);}
const regularCans=['⚪','🟢','🥭','🌸','🔵','⚫','🍉','🟡'];
const cans=[...regularCans,'👑'];
const wEditionIndex=cans.length-1;
function randomRegularCan(){return randomInt(regularCans.length);}
function chooseExcluding(excluded){const a=regularCans.map((_,i)=>i).filter(i=>!excluded.includes(i));return a[randomInt(a.length)];}
function shuffle(a){for(let i=a.length-1;i>0;i--){const j=randomInt(i+1);[a[i],a[j]]=[a[j],a[i]];}return a;}
function draw(){
 // Exactly 2000 equally likely outcomes:
 // 1 rare W jackpot (0.05%), 10 standard jackpots (0.5%),
 // 540 pairs (27%), 1449 three-different (72.45%).
 // W Edition never appears in ordinary outcomes.
 const n=randomInt(2000);
 if(n===0)return {cans:[wEditionIndex,wEditionIndex,wEditionIndex],gain:400,description:'W EDITION! РЕДКИЙ ДЖЕКПОТ!'};
 if(n<11){const c=randomRegularCan();return {cans:[c,c,c],gain:100,description:'ДЖЕКПОТ!'};}
 if(n<551){const c=randomRegularCan();return {cans:shuffle([c,c,chooseExcluding([c])]),gain:5,description:'ПАРА!'};}
 const a=randomRegularCan(),b=chooseExcluding([a]),c=chooseExcluding([a,b]);
 return {cans:shuffle([a,b,c]),gain:0,description:'не повезло.'};
}
let client=null,connected=false,starting=false,ending=false,sending=false;
const queue=[];
function say(text,onSent){if(!text||queue.length>=25)return false;queue.push({text:text.slice(0,450),onSent});void drain();return true;}
async function drain(){if(sending||!connected||!client)return;sending=true;try{while(queue.length&&connected&&client){const message=queue.shift();try{await client.say('#'+channel,message.text);message.onSent?.(true,Date.now());}catch(e){message.onSent?.(false);console.error('chat send:',e.message);}if(queue.length)await new Promise(r=>setTimeout(r,3100));}}finally{sending=false;}}

const DUEL_COOLDOWN_MS=150*1000;
function duelCooldownMs(playerId,now){
 const result=db.prepare("SELECT MAX(resolved_at) AS last_finished FROM duels WHERE status='accepted' AND (initiator_id=? OR opponent_id=?)").get(playerId,playerId);
 return result?.last_finished?Math.max(0,result.last_finished+DUEL_COOLDOWN_MS-now):0;
}
function duelCooldownByLogin(login,now){
 const target=db.prepare("SELECT id FROM players WHERE login=? LIMIT 1").get(login);
 return target?duelCooldownMs(target.id,now):0;
}
function duelCooldownTime(ms){
 const seconds=Math.ceil(ms/1000);
 return Math.floor(seconds/60)+' мин '+(seconds%60)+' сек.';
}
function duelFee(wager){
 if(wager<30)return 0;
 const rate=wager<100?2:wager<500?5:wager<2000?8:12;
 return Math.floor(wager*2*rate/100);
}
function expireDuels(now,announce=false){
 if(!duelsEnabled)return;
 const rows=db.prepare("UPDATE duels SET status='expired',resolved_at=? WHERE status='pending' AND expires_at<=? RETURNING initiator_login,opponent_login,wager").all(now,now);
 if(announce)for(const d of rows)say('@'+d.initiator_login+', дуэль с @'+d.opponent_login+' на '+d.wager+' W отменена: время вышло.');
}
function duelChallenge(login,id,target,wager,mid,now){
 return transaction(()=>{
  if(!seen(mid,now))return null;
  expireDuels(now);
  if(target===login)return '@'+login+', нельзя вызвать себя.';
  if(target===botLogin)return '@'+login+', Лёха в дуэли не участвует.';
  if(!Number.isSafeInteger(wager)||wager<1||wager>100000000)return '@'+login+', ставка должна быть от 1 до 100 000 000 W.';
  if(db.prepare('SELECT 1 FROM duel_recipient_blocks WHERE login=?').get(target))return '@'+login+', входящие дуэли для @'+target+' закрыты.';
  if(db.prepare('SELECT 1 FROM duel_rehab WHERE player_id=? AND (manual_release=1 OR expires_at>?)').get(id,now))return '@'+login+', у тебя ещё действует пауза в дуэлях.';
  if(db.prepare('SELECT 1 FROM duel_rehab JOIN players ON players.id=duel_rehab.player_id WHERE players.login=? COLLATE NOCASE AND (duel_rehab.manual_release=1 OR duel_rehab.expires_at>?)').get(target,now))return '@'+login+', у @'+target+' сейчас пауза в дуэлях.';
  const sender=player(id,login);
  const ownCooldown=duelCooldownMs(id,now);
  if(ownCooldown>0)return '@'+login+', после дуэли подожди ещё '+duelCooldownTime(ownCooldown)+'.';
  const opponentCooldown=duelCooldownByLogin(target,now);
  if(opponentCooldown>0)return '@'+login+', у @'+target+' кулдаун после дуэли ещё '+duelCooldownTime(opponentCooldown)+'.';
  if(sender.balance<wager)return '@'+login+', не хватает W-монет: у тебя '+sender.balance+' W.';
  const active=db.prepare("SELECT id FROM duels WHERE status='pending' AND expires_at>? AND (initiator_id=? OR initiator_login=? OR opponent_login=? OR opponent_login=?) LIMIT 1").get(now,id,login,login,target);
  if(active)return '@'+login+', у тебя или у @'+target+' уже есть незавершённая дуэль.';
  db.prepare("INSERT INTO duels(initiator_id,initiator_login,opponent_login,wager,created_at,expires_at) VALUES(?,?,?,?,?,?)").run(id,login,target,wager,now,now+60000);
  return '@'+target+', тебя вызывает @'+login+' на дуэль: '+wager+' W! Напиши !принять или !отказ за 60 сек.';
 });
}
function duelRespond(login,id,answer,mid,now){
 return transaction(()=>{
  if(!seen(mid,now))return null;
  expireDuels(now);
  const d=db.prepare("SELECT * FROM duels WHERE status='pending' AND opponent_login=? AND expires_at>? ORDER BY created_at LIMIT 1").get(login,now);
  if(!d)return null;
  if(answer==='!отказ'){
   db.prepare("UPDATE duels SET status='declined',resolved_at=?,opponent_id=? WHERE id=? AND status='pending'").run(now,id,d.id);
   return '@'+login+' отказался от дуэли с @'+d.initiator_login+'.';
  }
  const challenger=db.prepare('SELECT * FROM players WHERE id=?').get(d.initiator_id);
  const recipient=player(id,login);
  const challengerCooldown=duelCooldownMs(d.initiator_id,now);
  const recipientCooldown=duelCooldownMs(id,now);
  if(challengerCooldown>0||recipientCooldown>0){
   db.prepare("UPDATE duels SET status='cancelled',resolved_at=?,opponent_id=? WHERE id=? AND status='pending'").run(now,id,d.id);
   const who=challengerCooldown>0?'@'+d.initiator_login:'@'+login;
   return 'Дуэль отменена: у '+who+' кулдаун ещё '+duelCooldownTime(Math.max(challengerCooldown,recipientCooldown))+'.';
  }
  if(!challenger||challenger.balance<d.wager||recipient.balance<d.wager){
   db.prepare("UPDATE duels SET status='cancelled',resolved_at=?,opponent_id=? WHERE id=? AND status='pending'").run(now,id,d.id);
   return 'Дуэль @'+d.initiator_login+' и @'+login+' отменена: кому-то не хватает W-монет.';
  }
  const winner=randomInt(2)===0?d.initiator_id:id;
  const winnerName=winner===id?login:d.initiator_login;
  const loserName=winner===id?d.initiator_login:login;
  const pot=d.wager*2,fee=duelFee(d.wager);
  db.prepare('UPDATE players SET balance=balance-? WHERE id=?').run(d.wager,d.initiator_id);
  db.prepare('UPDATE players SET balance=balance-? WHERE id=?').run(d.wager,id);
  db.prepare('UPDATE players SET balance=balance+? WHERE id=?').run(pot-fee,winner);
  db.prepare("UPDATE duels SET status='accepted',resolved_at=?,opponent_id=?,winner_id=?,fee=? WHERE id=? AND status='pending'").run(now,id,winner,fee,d.id);
  duelFees.record(d.id,now);
  return '💥 Банка @'+loserName+' взорвалась, он проиграл! Победил @'+winnerName+' — выигрыш '+(pot-fee).toLocaleString('ru-RU')+' W (банк '+pot.toLocaleString('ru-RU')+' W, комиссия '+fee.toLocaleString('ru-RU')+' W).';
 });
}


function shopText(){
 return 'Магазин VP: 240 VP - 25 000 W; 475 VP - 55 000 W; 1000 VP - 115 000 W. Заказать: !купить 240. Проверить: !заказ.';
}
function buyVp(login,id,vp,mid,now){
 return transaction(()=>{
  if(!seen(mid,now))return null;
  const price=SHOP_PRICES[vp];
  if(!price)return '@'+login+', доступны 240, 475 и 1000 VP. Напиши !магазин.';
  const playerRow=player(id,login);
  const prior=db.prepare("SELECT id,vp FROM shop_orders WHERE player_id=? AND status='pending' LIMIT 1").get(id);
  if(prior)return '@'+login+', у тебя уже есть заявка №'+prior.id+' на '+prior.vp+' VP. Статус: !заказ.';
  if(playerRow.balance<price)return '@'+login+', не хватает W: '+vp+' VP стоят '+price.toLocaleString('ru-RU')+' W, у тебя '+playerRow.balance.toLocaleString('ru-RU')+' W.';
  const debit=db.prepare('UPDATE players SET balance=balance-? WHERE id=? AND balance>=?').run(price,id,price);
  if(debit.changes!==1)throw Error('Не получилось списать W');
  const order=db.prepare("INSERT INTO shop_orders(player_id,login,vp,price,status,created_at,updated_at) VALUES(?,?,?,?,'pending',?,?)").run(id,login,vp,price,now,now);
  return '@'+login+', заявка №'+order.lastInsertRowid+' на '+vp+' VP принята. Списано '+price.toLocaleString('ru-RU')+' W. VP выдаются вручную, статус: !заказ.';
 });
}
function orderStatus(login,id,mid,now){
 return transaction(()=>{
  if(!seen(mid,now))return null;
  const order=db.prepare('SELECT id,vp,price,status FROM shop_orders WHERE player_id=? ORDER BY id DESC LIMIT 1').get(id);
  if(!order)return '@'+login+', у тебя ещё нет заказов. Напиши !магазин.';
  const state={pending:'ожидает ручной выдачи',fulfilled:'выдан вручную',cancelled:'отменён, W возвращены'}[order.status]||'неизвестен';
  return '@'+login+', заказ №'+order.id+': '+order.vp+' VP, '+order.price.toLocaleString('ru-RU')+' W. Статус: '+state+'.';
 });
}
function resolveOrder(orderId,action,now){
 return transaction(()=>{
  const order=db.prepare("SELECT * FROM shop_orders WHERE id=? AND status='pending'").get(orderId);
  if(!order)throw Error('Заявка уже обработана или не найдена');
  if(action!=='fulfilled'&&action!=='cancelled')throw Error('Неверная операция');
  if(action==='cancelled'){
   const refund=db.prepare('UPDATE players SET balance=balance+? WHERE id=?').run(order.price,order.player_id);
   if(refund.changes!==1)throw Error('Не получилось вернуть W');
  }
  db.prepare("UPDATE shop_orders SET status=?,updated_at=? WHERE id=? AND status='pending'").run(action,now,order.id);
  return order;
 });
}

async function handle(login,id,msg,mid,now){
 const cmd=msg.trim().toLowerCase();let output=null;
 if(cmd==='!холодос'&&!site.isAdminIdentity({player_id:id,login})){const status=await streamStatus.get();if(!status.live){say('@'+login+(status.known?', открывать Холодос можно во время стрима. Вне эфира доступ есть только у администраторов.':', сейчас не удалось проверить эфир. Попробуй немного позже.'));return;}now=Date.now();}
 if(duelsEnabled&&(cmd==='!принять'||cmd==='!отказ'))output=duelRespond(login,id,cmd,mid,now);
 else if(duelsEnabled&&/^!дуэль\s+@?[a-z0-9_]{1,25}\s+[1-9]\d{0,8}$/.test(cmd)){
  const [,target,amount]=/^!дуэль\s+@?([a-z0-9_]{1,25})\s+([1-9]\d{0,8})$/.exec(cmd);
  output=duelChallenge(login,id,target,Number(amount),mid,now);
 }
 else if(cmd==='!холодос')output=transaction(()=>{
  if(!seen(mid,now))return null;
  const p=player(id,login);
  if(now-p.last_opened<120000)return '@'+login+', холодос можно открыть через '+Math.ceil((120000-now+p.last_opened)/1000)+' сек.';
  const d=draw();
  const credit=site.debts.creditSpin(id,d.gain,'chat:'+mid);
  db.prepare('UPDATE players SET last_opened=?,opens=opens+1,wins=wins+?,jackpots=jackpots+? WHERE id=?').run(now,Number(d.gain>0),Number(d.gain===400),id);
  site.recordSpin(id,login,d,now,'chat:'+mid,'chat');
  return '@'+login+' открыл холодос: '+d.cans.map(i=>cans[i]).join(' ')+' - '+d.description+' '+spinCreditText(credit);
 });
 else if(cmd==='!баланс'||/^!баланс\s/.test(cmd))output=transaction(()=>{
  if(!seen(mid,now))return null;
  const match=/^!баланс(?:\s+@?([a-z0-9_]{1,25}))?$/.exec(cmd);
  if(!match)return '@'+login+', используй !баланс или !баланс @игрок.';
  const target=match[1];
  if(!target||target===login.toLowerCase())return '@'+login+', у тебя '+player(id,login).balance.toLocaleString('ru-RU')+' W-монет.';
  const other=db.prepare('SELECT login,balance FROM players WHERE login=? COLLATE NOCASE LIMIT 1').get(target);
  if(!other)return '@'+login+', игрок @'+target+' не найден в Холодосе.';
  return 'У @'+other.login+' '+other.balance.toLocaleString('ru-RU')+' W-монет.';
 });
 else if((cmd==='!дать'||/^!дать\s/.test(cmd))&&['lick0ver','war1ouss'].includes(login.toLowerCase()))output=transaction(()=>{
  if(!seen(mid,now))return null;
  const match=/^!дать\s+@?([a-z0-9_]{1,25})\s+([1-9]\d*)$/.exec(cmd);
  const amount=Number(match?.[2]);
  if(!Number.isSafeInteger(amount))return '@'+login+', используй !дать @игрок количество. Количество должно быть целым положительным числом.';
  const target=match[1];
  if(target===login.toLowerCase())return '@'+login+', выбери другого игрока.';
  const recipient=db.prepare('SELECT id,login,balance FROM players WHERE login=? COLLATE NOCASE LIMIT 1').get(target);
  if(!recipient)return '@'+login+', игрок @'+target+' не найден в Холодосе.';
  if(recipient.id===id)return '@'+login+', выбери другого игрока.';
  if(!Number.isSafeInteger(recipient.balance+amount))return '@'+login+', сумма слишком большая для этого перевода.';
  const debit=db.prepare('UPDATE players SET balance=balance-? WHERE id=? AND balance>=?').run(amount,id,amount);
  if(debit.changes!==1)return '@'+login+', у тебя недостаточно W-монет.';
  db.prepare('UPDATE players SET balance=balance+? WHERE id=?').run(amount,recipient.id);
  return '@'+login+' перевёл '+amount.toLocaleString('ru-RU')+' W игроку @'+recipient.login+'.';
 });
 else if(/^!(?:закрыть|открыто)(?:\s|$)/.test(cmd)&&['lick0ver','war1ouss'].includes(login.toLowerCase()))output=transaction(()=>{
  if(!seen(mid,now))return null;
  const match=/^!(закрыть|открыто)\s+@?([a-z0-9_]{1,25})$/.exec(cmd);
  if(!match)return '@'+login+', используй !закрыть @ник или !открыто @ник.';
  const [,action,target]=match;
  if(action==='открыто'){
   db.prepare('DELETE FROM duel_recipient_blocks WHERE login=?').run(target);
   return 'Входящие дуэли для @'+target+' открыты.';
  }
  db.prepare('INSERT OR IGNORE INTO duel_recipient_blocks(login) VALUES(?)').run(target);
  expireDuels(now);
  db.prepare("UPDATE duels SET status='cancelled',resolved_at=? WHERE opponent_login=? AND status='pending'").run(now,target);
  return 'Входящие дуэли для @'+target+' закрыты до команды !открыто @'+target+'.';
 });
 else if(cmd==='!топ')output=transaction(()=>{
  if(!seen(mid,now))return null;
  const top=db.prepare('SELECT login,balance FROM players ORDER BY balance DESC,login ASC LIMIT 5').all();
  return top.length?'Топ W-монет: '+top.map((p,i)=>(i+1)+'. @'+p.login+' '+p.balance+' W').join(' · '):'Топ W-монет пуст. Открой !холодос.';
 });
 else if(cmd==='!статмонет')output=transaction(()=>{
  if(!seen(mid,now))return null;
  const p=player(id,login);
  return '@'+login+': открытий '+p.opens+', выигрышей '+p.wins+', W-джекпотов '+p.jackpots+', баланс '+p.balance+' W.';
 });
 else if(cmd==='!рехаб'||cmd==='!анрехаб'||/^!анрехаб\s/.test(cmd))output=transaction(()=>{
  if(!seen(mid,now))return null;
  let targetId=id,targetLogin=login;
  if(/^!анрехаб\s/.test(cmd)){
   if(!site.isAdminIdentity({player_id:id,login}))return '@'+login+', снимать чужой рехаб могут только администраторы.';
   const match=/^!анрехаб\s+@?([a-z0-9_]{1,25})$/.exec(cmd);
   if(!match)return '@'+login+', используй !анрехаб @ник.';
   const target=db.prepare('SELECT id,login FROM players WHERE login=? COLLATE NOCASE LIMIT 1').get(match[1]);
   if(!target)return '@'+login+', игрок @'+match[1]+' не найден.';
   targetId=target.id;
   targetLogin=target.login;
  }
  const rehab=db.prepare('SELECT expires_at,manual_release FROM duel_rehab WHERE player_id=?').get(targetId);
  if(rehab?.expires_at>now&&(cmd==='!рехаб'||(cmd==='!анрехаб'&&!site.isAdminIdentity({player_id:id,login}))))return '@'+login+', до конца рехаба @'+targetLogin+' ещё '+Math.ceil((rehab.expires_at-now)/60000)+' мин.';
  if(cmd!=='!рехаб'){
   if(!rehab)return '@'+login+', у @'+targetLogin+' нет активного рехаба.';
   db.prepare('DELETE FROM duel_rehab WHERE player_id=?').run(targetId);
   return '@'+targetLogin+', рехаб снят. Можно снова дуэлиться!';
  }
  if(rehab?.manual_release)return '@'+login+', срок рехаба истёк. Напиши !анрехаб, чтобы снова дуэлиться.';
  const minutes=randomInt(10,61);
  player(id,login);
  db.prepare('INSERT INTO duel_rehab(player_id,expires_at,manual_release) VALUES(?,?,1) ON CONFLICT(player_id) DO UPDATE SET expires_at=excluded.expires_at,manual_release=1').run(id,now+minutes*60000);
  expireDuels(now);
  db.prepare("UPDATE duels SET status='cancelled',resolved_at=? WHERE status='pending' AND (initiator_id=? OR opponent_login=?)").run(now,id,login);
  return 'В холодосе пусто, мама еще не принесла с работы. Дуэли на паузе '+minutes+' мин. После паузы напиши !анрехаб.';
 });
 else if(cmd==='!чмок'||/^!чмок\s/.test(cmd))output=transaction(()=>{
  if(!seen(mid,now))return null;
  const cooldown=db.prepare('INSERT INTO kiss_cooldowns(player_id,next_at) VALUES(?,?) ON CONFLICT(player_id) DO UPDATE SET next_at=excluded.next_at WHERE kiss_cooldowns.next_at<=?').run(id,now+10000,now);
  if(!cooldown.changes)return null;
  if(cmd==='!чмок')return 'Чмок, @'+login+'!';
  const match=/^!чмок\s+@?([a-z0-9_]{1,25})$/.exec(cmd);
  if(!match)return '@'+login+', используй !чмок @ник.';
  const target=match[1];
  if(target===login.toLowerCase())return 'Чмок, @'+login+'!';
  const recipient=db.prepare('SELECT id,login,balance FROM players WHERE login=? COLLATE NOCASE LIMIT 1').get(target);
  if(!recipient)return '@'+login+', игрок @'+target+' не найден в Холодосе.';
  if(recipient.id===id)return 'Чмок, @'+login+'!';
  const amount=5;
  if(!Number.isSafeInteger(recipient.balance+amount))return '@'+login+', баланс получателя достиг предела.';
  const debit=db.prepare('UPDATE players SET balance=balance-? WHERE id=? AND balance>=?').run(amount,id,amount);
  if(debit.changes!==1)return '@'+login+', для чмока нужно 5 W.';
  db.prepare('UPDATE players SET balance=balance+? WHERE id=?').run(amount,recipient.id);
  return '@'+login+' чмокает @'+recipient.login+' и передаёт 5 W!';
 });
 else if(cmd==='!кейсы')output=transaction(()=>seen(mid,now)?"Проверь свой кейсы готовые к открытию! https://wariouss.up.railway.app/cases":null);
 else if(cmd==='!магазин')output=transaction(()=>seen(mid,now)?shopText():null);
 else if(/^!купить\s+(240|475|1000)(?:\s*vp)?$/.test(cmd)){
  const vp=Number(/^!купить\s+(240|475|1000)/.exec(cmd)[1]);
  output=buyVp(login,id,vp,mid,now);
 }
 else if(cmd==='!заказ'||cmd==='!заказы')output=orderStatus(login,id,mid,now);
 if(output)say(output);
}
async function stop(){if(!client)return;const old=client;client=null;connected=false;try{await old.disconnect();}catch{}}
async function start(){
 if(starting||ending||!app()||!current())return;
 starting=true;
 try{
  await stop();const token=await access();if(!token)return;
  const conn=new tmi.Client({options:{skipMembership:true},connection:{reconnect:true,secure:true},identity:{username:botLogin,password:'oauth:'+token},channels:[channel]});
  client=conn;
  conn.on('connected',()=>{connected=true;console.log('Connected to #'+channel+' as '+botLogin);void drain();});
  conn.on('disconnected',reason=>{connected=false;console.warn('Twitch IRC disconnected:',reason);});
  conn.on('message',async (_room,tags,msg,self)=>{
   if(self||!msg.trim())return;
   const login=String(tags.username||'').toLowerCase(),id=String(tags['user-id']||''),mid=String(tags.id||'');
   if(login===botLogin||!/^[a-z0-9_]{1,25}$/.test(login)||!/^\d+$/.test(id)||!mid||mid.length>200)return;
   try{const now=Date.now();site.trackChat(id,login,now,tags,msg);if(msg.trim().startsWith('!'))await handle(login,id,msg,mid,now);}catch(e){console.error('chat message:',e.message);}
  });
  await conn.connect();
 }catch(e){connected=false;console.error('Could not connect to Twitch:',e.message);}finally{starting=false;}
}
const states=new Map();
// Keep a consistent pre-site snapshot of the existing W balances on the persistent volume.
const siteBackupPath=dirname(dbPath)+'/leha-pre-war1ouss-site.sqlite';
if(!existsSync(siteBackupPath)){
 db.prepare('VACUUM INTO ?').run(siteBackupPath);
 console.log('Pre-website SQLite backup created on persistent volume');
}
const channelConnections=createChannelConnections({db,app,tokenRequest,validate,encrypt,decrypt,channel,publicUrl,states});
const streamStatus=createStreamStatus({app,tokenRequest,channel});
const site=createSite({db,publicUrl,app,tokenRequest,validate,player,transaction,draw,cans,duelChallenge,duelRespond,say,channel,duelsEnabled,states,secret,streamStatus,channelConnections});
function equal(a,b){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
function escape(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
const adminPlayer=createAdminPlayer(db,transaction,site);
function page(body,path='/admin'){return renderAdminPage(body,{path});}
async function formData(req){let text='';for await(const chunk of req){text+=chunk;if(text.length>16384)throw Error('Слишком большая форма');}return new URLSearchParams(text);}
function setupForm(token){
 const a=app();
 return '<form method="post" action="/configure"><input type="hidden" name="csrf" value="'+token+'"><label>Client ID<input name="client_id" required maxlength="100" autocomplete="off" value="'+escape(a?.id||'')+'"></label><label>Client Secret<input type="password" name="client_secret" required maxlength="200" autocomplete="off" placeholder="Secret из Twitch Developer Console"></label><p><button type="submit">Сохранить настройки Twitch</button></p></form>';
}
const server=http.createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost');
 const html=(status,body,headers={})=>{res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; font-src 'self'; img-src 'self' blob: https://static-cdn.jtvnw.net; frame-src 'self' blob:; form-action 'self'; base-uri 'none'",...headers});res.end(page(body,url.pathname));};
 const redirect=(target='/admin')=>{res.writeHead(303,{Location:target,"Cache-Control":"no-store"});res.end();};
 if(url.pathname==='/health'){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({ok:true,twitch_connected:connected}));return;}
 if(url.pathname==='/oauth/callback'){
  const state=url.searchParams.get('state')||'',until=states.get(state);states.delete(state);
  if(until&&typeof until==='object'&&until.type==='channel'){
   try{const result=await channelConnections.callback(req,url,until);html(200,'<h2>Разрешение канала сохранено</h2><p>'+(result.ok?'Доступ к Twitch проверен.':'Разрешение сохранено, но проверка Twitch пока не прошла. Повтори её в панели.')+'</p><a href="/admin/twitch#channel-connections">Вернуться к подключениям</a>');}catch(e){html(e.status||400,'<h2>Подключение не завершено</h2><p>'+escape(e.status?e.message:'Не удалось подключиться к Twitch. Попробуй позже.')+'</p><a href="/admin/twitch#channel-connections">Вернуться</a>');}return;
  }
  if(until&&typeof until==='object'&&until.type==='site'){await site.oauthCallback(req,res,url,state,until);return;}
  if(!until||until<Date.now()){html(403,'Подключение истекло. Начни заново в панели.');return;}
  if(url.searchParams.has('error')){html(400,'Twitch отменил подключение.');return;}
  try{
   const data=await tokenRequest({grant_type:'authorization_code',code:url.searchParams.get('code')||'',redirect_uri:publicUrl+'/oauth/callback'});
   const user=await validate(data.access_token),a=app();
   if(user.client_id!==a.id||user.login.toLowerCase()!==botLogin)throw Error('Войти нужно именно в аккаунт @'+botLogin);
   if(!user.scopes?.includes('chat:read')||!user.scopes?.includes('chat:edit'))throw Error('Не получены разрешения Twitch chat:read и chat:edit');
   saveToken(data,user);await start();
   html(200,'<h2>Аккаунт @'+escape(user.login)+' авторизован!</h2><p>Бот подключается к #'+escape(channel)+'.</p><a href="/admin">Панель</a>');
  }catch(e){html(400,'Ошибка Twitch: '+escape(e.message));}
  return;
 }
 if(await site.handle(req,res,url))return;
 // A normal HTML sign-in works in Twitch's and ChatGPT's in-app browsers; Basic Auth prompts often do not.
 const cookieName='leha_admin';
 const authAge=7*24*60*60*1000;
 const signed=(expiry)=>createHmac('sha256',key).update('admin-session:'+expiry).digest('base64url');
 const authenticated=()=>{
  const token=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1);
  if(!token)return false;
  const [expiry,signature]=token.split('.');
  if(!/^\d{13}$/.test(expiry||'')||!signature||Number(expiry)<Date.now()||Number(expiry)>Date.now()+authAge)return false;
  return equal(signature,signed(expiry));
 };
 let basicPassword='';
 try{const hdr=req.headers.authorization||'';if(hdr.startsWith('Basic '))basicPassword=Buffer.from(hdr.slice(6),'base64').toString('utf8').split(':').slice(1).join(':');}catch{}
 const isAdmin=site.isAdminRequest(req)||authenticated()||(basicPassword.length>0&&equal(basicPassword,pass));
 // Signed, form-specific CSRF tokens work even when a browser or proxy omits Origin.
 const csrf=(purpose)=>{
  const session=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1)||(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('war_session='))?.slice('war_session='.length)||'';
  return createHmac('sha256',key).update('csrf:v3:'+purpose+':'+(purpose==='login'?'guest':session)).digest('base64url');
 };
 const validCsrf=(form,purpose)=>equal(String(form.get('csrf')||''),csrf(purpose));
 const loginPage=(error='')=>'<h2>Вход в Холодос</h2><p>Панель работает. Для настройки Twitch нужен пароль администратора.</p>'+(error?'<p style="color:#ffb9b9">'+escape(error)+'</p>':'')+'<form action="/login" method="post"><input type="hidden" name="csrf" value="'+csrf('login')+'"><label>Пароль панели<input type="password" name="password" required autocomplete="current-password"></label><p><button type="submit">Войти</button></p></form><p><small>Пароль находится в Railway: holodos-bot → Variables → ADMIN_PASSWORD. Не присылай его в чат.</small></p>';
 if(!isAdmin){
  if(req.method==='POST'&&url.pathname==='/login'){
   try{
    const form=await formData(req),candidate=String(form.get('password')||'');
    if(!validCsrf(form,'login')){html(403,loginPage('Обнови страницу и попробуй ещё раз.'));return;}
    if(candidate.length>1024||!equal(candidate,pass)){html(401,loginPage('Неверный пароль.'));return;}
    const expiry=String(Date.now()+authAge),value=expiry+'.'+signed(expiry);
    res.writeHead(303,{Location:'/admin',"Cache-Control":"no-store",'Set-Cookie':cookieName+'='+value+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800'});res.end();
   }catch{html(400,loginPage('Не получилось обработать форму.'));}
   return;
  }
  html(req.method==='GET'&&url.pathname==='/admin'?200:401,loginPage()+'<p><a href="/auth/twitch">Войти через Twitch</a></p>');return;
 }
 if(req.method==='POST'&&url.pathname==='/logout'){
  const form=await formData(req);
  if(!validCsrf(form,'disconnect')){html(403,'Форма устарела, обнови страницу.');return;}
  res.writeHead(303,{Location:'/',"Cache-Control":"no-store",'Set-Cookie':cookieName+'=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'});res.end();return;
 }
 if(req.method==='POST'&&url.pathname==='/admin/player-change'){
  try{const f=await formData(req);if(!validCsrf(f,'player-manager')){html(403,'Форма устарела. Обнови страницу.');return;}adminPlayer.change(f,site.adminIdentity(req).player_id);redirect('/admin/players?player_login='+encodeURIComponent(f.get('login')));}catch(e){html(e.status||400,'<h2>Изменение не выполнено</h2><p>'+escape(e.status?e.message:'Проверь данные и повтори попытку.')+'</p><a href="/admin/players">Вернуться к игрокам</a>');}return;
 }
 if(req.method==='POST'&&url.pathname==='/admin/extension-save'){try{const f=await formData(req);if(!validCsrf(f,'extension-settings')){html(403,'Форма устарела. Обнови страницу.');return;}await site.extensionAuth.save(f);res.writeHead(303,{Location:'/admin/twitch#twitch-widget','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Расширение не подключено</h2><p>'+escape(e.status?e.message:'Проверь настройки и повтори.')+'</p><a href="/admin/twitch#twitch-widget">Вернуться</a>');}return;}
 if(req.method==='POST'&&['/admin/debt-create','/admin/debt-cancel'].includes(url.pathname)){try{const f=await formData(req);if(!validCsrf(f,'debts')){html(403,'Форма устарела. Обнови страницу.');return;}const actor=site.adminIdentity(req).player_id;if(url.pathname.endsWith('create'))site.debts.create(f,actor);else site.debts.cancel(f.get('id'),actor);redirect('/admin/violations');}catch(e){html(e.status||400,'<h2>Долг не изменён</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p><a href="/admin/violations">Вернуться к долгам</a>');}return;}
 if(req.method==='GET'&&url.pathname==='/admin/players'){html(200,adminPlayer.render(escape,csrf('player-manager'),url.searchParams.get('player_login')));return;}
 if(req.method==='POST'){
  if(['/feature-save','/twitch-sync','/twitch-create-reward','/asset-upload','/asset-toggle','/asset-delete','/asset-profile-style'].includes(url.pathname)){
   try{const parsed=url.pathname==='/asset-upload'?await site.uploads.parse(req):{form:await formData(req)},f=parsed.form;if(!validCsrf(f,'site-control')){html(403,'Форма устарела. Обнови страницу.');return;}const actor=site.adminIdentity(req).player_id;if(url.pathname==='/feature-save')site.controls.save(f,actor);else if(url.pathname==='/twitch-sync')await site.twitchRewards.syncAll(true);else if(url.pathname==='/twitch-create-reward')await site.twitchRewards.createReward();else if(url.pathname==='/asset-upload')site.uploads.upload(f,parsed.file,actor);else if(url.pathname==='/asset-profile-style')site.uploads.saveStyle(f);else if(url.pathname==='/asset-delete')site.uploads.remove(f.get('id'));else site.uploads.toggle(f.get('id'),f.get('enabled'),actor);res.writeHead(303,{Location:url.pathname.startsWith('/twitch')?'/admin/twitch#twitch-rewards':url.pathname.startsWith('/asset')?'/admin/cosmetics#asset-uploads':'/admin/settings#feature-control','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Настройки не обновлены</h2><p>'+escape(e.status?e.message:'Проверь форму и попробуй ещё раз.')+'</p><a href="/admin">Вернуться в админку</a>');}return;
  }
  if(url.pathname==='/wallet-change'){
   try{const f=await formData(req);if(!validCsrf(f,'wallet-change')){html(403,'Форма устарела. Обнови страницу.');return;}site.adminWallet.change(f,site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/balances?wallet_login='+encodeURIComponent(String(f.get('login')||''))+'#balances','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Баланс не изменён</h2><p>'+escape(e.status?e.message:'Не получилось изменить баланс. Повтори попытку.')+'</p><a href="/admin/balances#balances">Вернуться к балансам</a>');}return;
  }
  if(url.pathname==='/case-revoke'){
   try{const f=await formData(req);if(!validCsrf(f,'case-revoke')){html(403,'Форма устарела. Обнови страницу.');return;}site.caseManagement.revoke(f,site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/cases?case_login='+encodeURIComponent(String(f.get('login')||''))+'#case-management','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Кейсы не списаны</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p><a href="/admin/cases#case-management">Вернуться</a>');}return;
  }
  if(url.pathname==='/case-purchase-confirm'){
   try{const f=await formData(req);if(!validCsrf(f,'case-purchase')){html(403,'Форма устарела. Обнови страницу.');return;}site.chatCases.purchases.grant(f.get('login'),f.get('receipt'),f.get('request_id'),site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/cases#case-purchases','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Покупка не подтверждена</h2><p>'+escape(e.status?e.message:'Не удалось подтвердить покупку. Повтори попытку.')+'</p><a href="/admin/cases#case-purchases">Вернуться</a>');}return;
  }
  if(url.pathname==='/vp-shop-prices'){
   try{const f=await formData(req);if(!validCsrf(f,'vp-prices')){html(403,'Форма устарела. Обнови страницу.');return;}site.vpShop.updatePrices(f,site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/vp#vp-stock','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Цены VP не обновлены</h2><p>'+escape(e.status?e.message:'Проверь цены и попробуй ещё раз.')+'</p><a href="/admin/vp#vp-stock">Вернуться</a>');}return;
  }
  if(['/vp-stock-upload','/vp-stock-disable'].includes(url.pathname)){
   try{const f=await formData(req);if(!validCsrf(f,'vp-stock')){html(403,'Форма устарела. Обнови страницу.');return;}const actor=site.adminIdentity(req).player_id;if(url.pathname==='/vp-stock-upload')site.vpShop.upload(f.get('vp'),f.get('codes'),actor);else site.vpShop.disable(f.get('code_id'),actor);res.writeHead(303,{Location:'/admin/vp#vp-stock','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Коды не обновлены</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p><a href="/admin/vp#vp-stock">Вернуться</a>');}return;
  }
  if(['/vp-manual-create','/vp-manual-resolve'].includes(url.pathname)){
   try{const f=await formData(req);if(!validCsrf(f,'vp-manual')){html(403,'Форма устарела. Обнови страницу.');return;}const actor=site.adminIdentity(req).player_id;if(url.pathname==='/vp-manual-create')site.manualVp.create(f,actor);else site.manualVp.resolve(f.get('issuance_id'),f.get('action'),actor);res.writeHead(303,{Location:'/admin/vp#vp-manual','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Выдача VP не обновлена</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p><a href="/admin/vp#vp-manual">Вернуться</a>');}return;
  }
  if(['/vip-shop-price','/vip-shop-order'].includes(url.pathname)){
   try{const f=await formData(req);if(!validCsrf(f,'vip-shop')){html(403,'Форма устарела. Обнови страницу.');return;}const actor=site.adminIdentity(req).player_id;if(url.pathname==='/vip-shop-price')site.vipShop.savePrice(f.get('price'),f.get('revision'),actor);else site.vipShop.resolve(f.get('order_id'),f.get('action'),actor);res.writeHead(303,{Location:'/admin/vp#vip-shop','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>VIP не обновлён</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p><a href="/admin/vp#vip-shop">Вернуться</a>');}return;
  }
  if(url.pathname==='/case-prize-cancel'){
   try{const f=await formData(req);if(!validCsrf(f,'case-prizes')){html(403,'Форма устарела. Обнови страницу.');return;}site.chatCases.cancel(f.get('claim_id'),site.adminIdentity(req).player_id);res.writeHead(303,{Location:f.get('return_section')==='vp'?'/admin/vp#case-vp-prizes':'/admin/cases#case-prizes','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Выдача не отменена</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p><a href="/admin/vp">Вернуться к призам VP</a>');}return;
  }
  if(url.pathname==='/case-prize-fulfill'){
   try{const f=await formData(req);if(!validCsrf(f,'case-prizes')){html(403,'Форма устарела. Обнови страницу.');return;}site.chatCases.fulfill(f.get('claim_id'),site.adminIdentity(req).player_id);res.writeHead(303,{Location:f.get('return_section')==='vp'?'/admin/vp#case-vp-prizes':'/admin/cases#case-prizes','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Приз не отмечен</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p>');}return;
  }
  if(['/admin/new-year-save','/admin/new-year-grant'].includes(url.pathname)){
   try{const form=await formData(req);if(!validCsrf(form,'new-year-case')){html(403,'Форма устарела. Обнови страницу.');return;}
    if(url.pathname.endsWith('-save'))site.newYearCase.save(form);else site.newYearCase.grant(form.get('login'));
    redirect('/admin/cases#new-year-editor');
   }catch(e){html(e.status||400,'<h2>Изменение не выполнено</h2><p>'+escape(e.status?e.message:'Повтори попытку.')+'</p><a href="/admin/cases#new-year-editor">Вернуться</a>');}return;
  }
  if(['/admin/secret-case-save','/admin/secret-case-grant'].includes(url.pathname)){
   try{
    const form=await formData(req);
    if(!validCsrf(form,'secret-case')){html(403,'Форма устарела. Обнови страницу.');return;}
    if(url.pathname.endsWith('-save'))site.secretCases.save(form);
    else site.secretCases.grant(form.get('login'));
    redirect('/admin/cases#secret-case');
   }catch(e){html(e.status||400,'<h2>Изменение не выполнено</h2><p>'+escape(e.status?e.message:'Попробуй ещё раз.')+'</p><a href="/admin/cases#secret-case">Вернуться к кейсу</a>');}
   return;
  }
  if(url.pathname==='/case-save'){
   try{const form=await formData(req);if(!validCsrf(form,'case-settings')){html(403,'Форма устарела. Обнови страницу.');return;}site.cases.save(form,site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/cases#cases-editor','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Кейс не сохранён</h2><p>'+escape(e.status?e.message:'Не удалось сохранить настройки. Повтори попытку.')+'</p><a href="/admin/cases#cases-editor">Вернуться к редактору</a>');}return;
  }
  if(['/channel-connect','/channel-check','/channel-disconnect'].includes(url.pathname)){
   try{const f=await formData(req);if(!validCsrf(f,'channel-connections')){html(403,'Форма устарела. Обнови страницу.');return;}const id=String(f.get('feature')||'');if(url.pathname==='/channel-connect'){const flow=channelConnections.begin(id),target=escape(flow.url);html(200,'<meta http-equiv="refresh" content="0;url='+target+'"><h2>Подключение Twitch</h2><p>Переходим в Twitch. Подтверди доступ к баллам, подпискам и VIP от аккаунта @'+escape(channel)+'.</p><p><a class="admin-button" href="'+target+'">Перейти в Twitch</a></p>',{'Set-Cookie':flow.cookie});return;}if(url.pathname==='/channel-check')await channelConnections.check(id);else channelConnections.disconnect(id);res.writeHead(303,{Location:'/admin/twitch#channel-connections','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Не получилось выполнить действие</h2><p>'+escape(e.status?e.message:'Повтори попытку позже.')+'</p><a href="/admin/twitch#channel-connections">Вернуться</a>');}return;
  }
  if(url.pathname==='/cosmetic-name-save'){
   try{
    const form=await formData(req);
    if(!validCsrf(form,'cosmetic-name-save')){html(403,'Форма устарела. Обнови страницу.');return;}
    site.cosmeticNames.save(form);
    res.writeHead(303,{Location:'/admin/cosmetics#cosmetic-names','Cache-Control':'no-store'});res.end();
   }catch(e){html(e.status||400,'<h2>Название не сохранено</h2><p>'+escape(e.status?e.message:'Попробуй ещё раз.')+'</p><a href="/admin/cosmetics#cosmetic-names">Вернуться к названиям</a>');}
   return;
  }
  if(url.pathname==='/cosmetic-grant'){
   try{const f=await formData(req);if(!validCsrf(f,'cosmetic-grant')){html(403,'Форма устарела. Обнови страницу.');return;}const [kind,id]=String(f.get('item')||'').split(':');site.cosmetics.grant(f.get('login'),kind,id,site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/cosmetics#appearance','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Косметика не выдана</h2><p>'+escape(e.message)+'</p><a href="/admin/cosmetics#appearance">Вернуться</a>');}return;
  }
  if(url.pathname==='/frame-grant'){
   try{const f=await formData(req);if(!validCsrf(f,'frame-grant')){html(403,'Форма устарела. Обнови страницу.');return;}site.frames.grant(f.get('login'),f.get('frame'),site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/cosmetics#frames','Cache-Control':'no-store'});res.end();}catch(e){html(e.status||400,'<h2>Рамка не выдана</h2><p>'+escape(e.message)+'</p><a href="/admin/cosmetics#frames">Вернуться</a>');}return;
  }
  if(url.pathname==='/duel-cosmetic'){
   try{const f=await formData(req);if(!validCsrf(f,'duel-cosmetic')){html(403,'Форма устарела. Обнови страницу.');return;}site.duelVisuals.grant(f.get('login'),f.get('can'),site.adminIdentity(req).player_id);res.writeHead(303,{Location:'/admin/cosmetics#cosmetics','Cache-Control':'no-store'});res.end();}
   catch(e){html(e.status||400,'<h2>Банка не выдана</h2><p>'+escape(e.message)+'</p><a href="/admin/cosmetics#cosmetics">Вернуться</a>');}return;
  }
  if(url.pathname==='/review-add'){
   try{const f=await formData(req);if(!validCsrf(f,'reviews')){html(403,'Форма устарела. Обнови страницу.');return;}
    site.reviews.addByAdmin({author:f.get('author'),rating:f.get('rating'),body:f.get('body')});res.writeHead(303,{Location:'/admin/vp#reviews','Cache-Control':'no-store'});res.end();
   }catch(e){html(e.status||400,'<h2>Отзыв не добавлен</h2><p>'+escape(e.message)+'</p><a href="/admin/vp#reviews">Вернуться</a>');}return;
  }
  if(url.pathname==='/support-reply'){
   try{const f=await formData(req);if(!validCsrf(f,'support')){html(403,'Форма устарела. Обнови страницу.');return;}
    const actor=site.adminIdentity(req);site.support.reply(actor,f.get('ticket_id'),f.get('body'),true);res.writeHead(303,{Location:'/admin/support#support','Cache-Control':'no-store'});res.end();
   }catch(e){html(e.status||400,'Не удалось отправить ответ: '+escape(e.message));}return;
  }
  if(url.pathname==='/order'){
   try{
    const f=await formData(req);
    if(!validCsrf(f,'shop-order')){html(403,'Форма устарела, обнови страницу.');return;}
    const id=String(f.get('order_id')||'');
    const action=String(f.get('action')||'');
    if(!/^\d{1,12}$/.test(id)||!['fulfilled','cancelled'].includes(action)){html(400,'Неверный заказ или действие.');return;}
    resolveOrder(Number(id),action,Date.now());
    redirect('/admin/vp');
   }catch(err){html(400,'Не удалось обработать заказ: '+escape(err.message));}
   return;
  }
  if(url.pathname==='/configure'){
   try{
    const f=await formData(req);
    if(!validCsrf(f,'configure')){html(403,'Форма устарела, обнови страницу.');return;}
    const id=(f.get('client_id')||'').trim(),s=(f.get('client_secret')||'').trim();
    if(!/^[a-z0-9]{10,100}$/i.test(id)||s.length<10||s.length>200)throw Error('Неверный Client ID или Secret');
    await stop();
    db.prepare('DELETE FROM twitch_token WHERE id=1').run();
    db.prepare('INSERT INTO twitch_app(id,client_id,client_secret) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET client_id=excluded.client_id,client_secret=excluded.client_secret').run(id,encrypt(s));
    redirect('/admin/twitch');
   }catch(e){html(400,'Не получилось сохранить: '+escape(e.message));}
   return;
  }
  if(url.pathname==='/disconnect'){await stop();db.prepare('DELETE FROM twitch_token WHERE id=1').run();redirect('/admin/twitch');return;}
  html(404,'Не найдено');return;
 }
 if(url.pathname==='/connect'){
  const a=app();if(!a){html(400,'Сначала сохрани Twitch Client ID и Secret.');return;}
  const state=randomBytes(24).toString('hex');states.set(state,Date.now()+10*60*1000);
  for(const [k,v] of states)if(v<Date.now())states.delete(k);
  const u=new URL('https://id.twitch.tv/oauth2/authorize');
  u.search=new URLSearchParams({client_id:a.id,redirect_uri:publicUrl+'/oauth/callback',response_type:'code',scope:'chat:read chat:edit',state,force_verify:'true'}).toString();
  res.writeHead(302,{Location:u.toString(),'Cache-Control':'no-store'});res.end();return;
 }
 if(!adminSections.some(s=>s.path===url.pathname)){html(404,'Не найдено');return;}
 const a=app(),linked=current();
 const stats=db.prepare('SELECT COUNT(*) AS users,COALESCE(SUM(balance),0) AS balance,COALESCE(SUM(opens),0) AS opens FROM players').get();
 const orders=db.prepare("SELECT id,login,vp,price,created_at FROM shop_orders WHERE status='pending' ORDER BY id ASC LIMIT 40").all();
 const pendingCount=db.prepare("SELECT COUNT(*) AS n FROM shop_orders WHERE status='pending'").get().n;
 const number=n=>Number(n||0).toLocaleString('ru-RU');
 let content='<header class="admin-heading" id="overview"><div><div class="admin-eyebrow">WAR1OUSS / ПАНЕЛЬ УПРАВЛЕНИЯ</div><h1>Всё под контролем.</h1><p>Баланс сообщества, заявки и подключение Twitch.</p></div><span class="admin-badge '+(connected?'online':'')+'">'+(connected?'● Бот в сети':'○ Бот не подключён')+'</span></header>';
 content+='<div class="admin-kpis"><div class="admin-stat"><span>ИГРОКИ</span><strong>'+number(stats.users)+'</strong><small>В общей базе</small></div><div class="admin-stat"><span>W В ОБРАЩЕНИИ</span><strong>'+number(stats.balance)+'</strong><small>Сумма текущих балансов</small></div><div class="admin-stat"><span>ОТКРЫТИЯ ХОЛОДОСА</span><strong>'+number(stats.opens)+'</strong><small>Сайт и Twitch</small></div><div class="admin-stat"><span>ОЖИДАЮТ ВЫДАЧИ</span><strong>'+number(pendingCount)+'</strong><small>Заявки магазина VP</small></div></div>';
 content+='<section class="admin-panel" id="orders"><h2>Заявки на VP</h2><p class="admin-note">W уже списаны при заказе. Отмечай выдачу только после передачи кода игроку. Отмена возвращает W.</p>';
 if(!orders.length)content+='<div class="admin-empty">Все заявки обработаны. Новые заказы появятся здесь.</div>';
 for(const o of orders){
  content+='<article class="admin-order"><div class="admin-order-head"><b>№'+o.id+' · @'+escape(o.login)+'</b><strong>'+o.vp+' VP</strong></div><small>'+number(o.price)+' W · '+escape(new Date(o.created_at).toLocaleString('ru-RU',{timeZone:'Europe/Tallinn'}))+'</small><div class="admin-actions">'+
   '<form method="post" action="/order"><input type="hidden" name="csrf" value="'+csrf('shop-order')+'"><input type="hidden" name="order_id" value="'+o.id+'"><input type="hidden" name="action" value="fulfilled"><button type="submit">Код выдан</button></form>'+
   '<form method="post" action="/order"><input type="hidden" name="csrf" value="'+csrf('shop-order')+'"><input type="hidden" name="order_id" value="'+o.id+'"><input type="hidden" name="action" value="cancelled"><button class="danger" type="submit">Отменить и вернуть W</button></form></div></article>';
 }
 content+='</section><div class="admin-grid"><section class="admin-panel" id="economy"><h2>Цены магазина VP</h2><p class="admin-note">Текущие цены магазина. Уже созданные заявки сохраняют свою стоимость.</p>';
 for(const [vp,price] of Object.entries(SHOP_PRICES))content+='<div class="admin-row"><span>'+vp+' VP</span><b>'+number(price)+' W</b></div>';
 content+='<div class="admin-row"><span>Версия настроек</span><b>'+escape(ECONOMY.version)+'</b></div></section>';
 content+='<section class="admin-panel" id="channel-status"><h2>Twitch-канал</h2><div class="admin-row"><span>Канал</span><b>#'+escape(channel)+'</b></div><div class="admin-row"><span>Аккаунт бота</span><b>@'+escape(linked?.login||botLogin)+'</b></div><div class="admin-row"><span>Подключение</span><b>'+(linked?'Авторизован':'Требуется вход')+'</b></div><p class="admin-note">Команды: !холодос · !баланс · !магазин · !заказ</p></section></div>';
 const extSettings=site.extensionAuth.settings();content+='<section class="admin-panel" id="twitch-widget"><h2>Виджет под плеером Twitch</h2><p>Три вкладки: Холодос, Кейсы, Профиль. Вход и действия работают внутри расширения.</p><p>Подключение: '+(extSettings.configured?'настроено':'ожидает настроек расширения')+'</p><form method="post" action="/admin/extension-save"><input type="hidden" name="csrf" value="'+csrf('extension-settings')+'"><label>Client ID расширения<input name="client_id" value="'+escape(extSettings.clientId)+'" required autocomplete="off"></label><label>Секрет расширения (Base64)<input type="password" name="extension_secret" autocomplete="new-password" placeholder="'+(extSettings.configured?'Сохранён; оставь пустым, чтобы не менять':'Из Twitch Developer Console')+'"></label><button type="submit">Подключить виджет</button></form><p>Секрет вводится только здесь и хранится зашифрованным. Это отдельный секрет расширения, а не Twitch OAuth-приложения.</p><a href="/assets/twitch-panel.zip">Скачать обновлённый архив</a><details><summary>Настройки в Twitch</summary><ol><li>Panel Viewer Path: panel.html; Panel Height: 496.</li><li>Capabilities → Request Identity Link: Yes.</li><li>Добавь https://wariouss.up.railway.app в Connect Sources и https://static-cdn.jtvnw.net в Image Sources.</li><li>Загрузи архив в версию расширения и проверь Hosted Test.</li></ol></details></section>';

 content+=site.debts.render(escape,csrf('debts'),randomBytes(16).toString('hex'),url.searchParams.get('debt_login')||'');
 content+=site.adminWallet.render(escape,csrf('wallet-change'),randomBytes(16).toString('hex'),url.searchParams.get('wallet_login')||'');
 const secret=site.secretCases.settings();
 const secretToken=escape(csrf('secret-case'));
 const secretRewardIds=[...new Set([...Object.keys(site.cases.rewardOptions),...secret.items.map(r=>site.frames.catalog[r.id]?'frame-'+r.id:r.id)])];
 const secretFrameOptions=renderRewardGroups(secretRewardIds.map(id=>{
  const selected=secret.items.find(r=>r.id===id||'frame-'+r.id===id),money=id.startsWith('w-'),reward=site.cases.rewardOptions[id];
  return {id,reward,selected,category:reward?.kind||(money?'W-монеты':'Рамка')};
 }),escape,(id,reward,selected)=>{
  const money=id.startsWith('w-'),frame=reward?.frame,label=escape(reward?.label||site.secretCases.label(id)),ext=['signal-ring','mercury-ring','hud-ring'].includes(frame)?'webp':'png';
  return '<div class="case-editor-drop">'+(money?'<span class="admin-reward-token">W</span>':frame?'<img class="admin-reward-thumb" src="/assets/frame-'+escape(frame)+'.'+ext+'" alt="">':'<span class="admin-reward-token">'+escape(reward?.symbol||'✧')+'</span>')+'<label><input type="checkbox" name="rewards" value="'+escape(id)+'" '+(selected?'checked':'')+'><span>'+label+'<small>'+escape(reward?.kind||(money?'W-монеты':'Рамка'))+'</small></span></label><label class="case-editor-weight"><input type="number" name="weight_'+escape(id)+'" min="0" max="100" step="any" value="'+(selected?Number(selected.weight.toFixed(8)):0)+'" aria-label="Шанс '+label+'">%</label></div>';
 });
 const secretHistory=site.secretCases.history().map(row=>'<li>@'+escape(row.login)+' · '+escape(new Date(row.awarded_at).toLocaleString('ru-RU',{timeZone:'Europe/Tallinn'}))+' · '+escape(row.frame_id?site.secretCases.label(row.frame_id):'Не открыт')+'</li>').join('');
 const secretCaseEditor='<details class="case-editor" id="secret-case"><summary><img class="admin-case-thumb" src="/assets/case-permafrost.webp" alt="">Вечная мерзлота <small>Случайная выдача</small></summary><p class="admin-note">'+(secret.enabled?'Следующая автоматическая выдача не раньше '+escape(new Date(secret.nextAt).toLocaleString('ru-RU',{timeZone:'Europe/Tallinn'}))+' (Таллин).':'Автовыдача на паузе.')+'</p><form method="post" action="/admin/secret-case-save"><input type="hidden" name="csrf" value="'+secretToken+'"><label><input type="checkbox" name="enabled" '+(secret.enabled?'checked':'')+'> Автоматическая выдача</label><label>Интервал в часах<input type="number" name="hours" min="1" max="8760" value="'+secret.hours+'" required></label><label>Описание<textarea name="description" rows="3" maxlength="500">'+escape(secret.description)+'</textarea></label><div class="case-editor-fields"><label>Цена<input type="number" name="price_amount" min="0" max="10000000" value="'+secret.cost+'"></label><label>Единица стоимости<select name="price_unit"><option value="free" '+(!secret.cost?'selected':'')+'>Бесплатно</option><option value="w" '+(secret.cost?'selected':'')+'>W-монеты</option></select></label></div><h3>Дроп</h3><p class="admin-note">Раскрой категорию, чтобы выбрать награды и указать шансы. Счётчик показывает количество выбранных наград. При сохранении шансы пропорционально приводятся к 100%.</p><div class="case-editor-drops">'+secretFrameOptions+'</div><div class="case-editor-fields"><label>Другая сумма W<input name="custom_w_amount" type="number" min="1" max="10000000" placeholder="Например 35000"></label><label>Шанс, %<input name="custom_w_weight" type="number" min="0" max="100" step="any" placeholder="0"></label></div><button type="submit">Сохранить кейс</button></form><form method="post" action="/admin/secret-case-grant"><input type="hidden" name="csrf" value="'+secretToken+'"><label>Twitch-ник<input name="login" required maxlength="26" placeholder="@игрок"></label><button type="submit">Выдать кейс</button></form><h3>Последние выдачи</h3>'+(secretHistory?'<ul>'+secretHistory+'</ul>':'<p class="admin-note">Выдач пока нет.</p>')+'</details>';
 const ny=site.newYearCase.settings(),nyToken=escape(csrf('new-year-case'));
 const moscowInput=ms=>new Date(ms+3*3600000).toISOString().slice(0,16);
 const nyRewards=renderRewardGroups(Object.entries(site.cases.rewardOptions).map(([id,reward])=>({id,reward,selected:ny.rewards.find(r=>r.id===id||'frame-'+r.id===id)})),escape,(id,reward,selected)=>{
  const frame=reward.frame,ext=['signal-ring','mercury-ring','hud-ring'].includes(frame)?'webp':'png';
  return '<div class="case-editor-drop">'+(frame?'<img class="admin-reward-thumb" src="/assets/frame-'+escape(frame)+'.'+ext+'" alt="">':'<span class="admin-reward-token">'+escape(reward.symbol)+'</span>')+'<label><input type="checkbox" name="rewards" value="'+escape(id)+'" '+(selected?'checked':'')+'>'+escape(reward.label)+'<small>'+escape(reward.kind)+'</small></label><label class="case-editor-weight"><input type="number" name="weight_'+escape(id)+'" min="0" max="100" step="any" value="'+(selected?Number(selected.weight.toFixed(8)):0)+'">%</label></div>';
 });
 const nyHistory=site.newYearCase.history().map(r=>'<li>@'+escape(r.login)+' · '+escape(new Date(r.awarded_at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'}))+' · '+escape(r.frame_id?(site.cases.rewardOptions[r.frame_id]?.label||site.frames.catalog[r.frame_id]):'Не открыт')+'</li>').join('');
 const newYearEditor='<details class="case-editor" id="new-year-editor"><summary><img class="admin-case-thumb" src="'+escape(ny.art)+'" alt="">'+escape(ny.title)+' <small>Подарок</small></summary><form method="post" action="/admin/new-year-save"><input type="hidden" name="csrf" value="'+nyToken+'"><label>Название<input name="title" maxlength="100" required value="'+escape(ny.title)+'"></label><label>Описание<textarea name="description" rows="3" maxlength="500">'+escape(ny.description)+'</textarea></label><label>Адрес обложки<input name="art" required value="'+escape(ny.art)+'"></label><div class="case-editor-fields"><label>Начало выдачи, МСК<input type="datetime-local" name="starts" required value="'+moscowInput(ny.start)+'"></label><label>Окончание выдачи, МСК<input type="datetime-local" name="ends" required value="'+moscowInput(ny.end)+'"></label></div><p class="admin-note">Один кейс на аккаунт. Выдача идёт в выбранный период. Открыть полученный кейс можно позже.</p><div class="case-editor-fields"><label>Цена<input type="number" min="0" max="10000000" name="price_amount" value="'+ny.cost+'"></label><label>Единица стоимости<select name="price_unit"><option value="free" '+(!ny.cost?'selected':'')+'>Бесплатно</option><option value="w" '+(ny.cost?'selected':'')+'>W-монеты</option></select></label></div><h3>Дроп</h3><p class="admin-note">Раскрой категорию, чтобы выбрать награды и указать шансы. Счётчик показывает количество выбранных наград.</p><div class="case-editor-drops">'+nyRewards+'</div><p class="admin-note">При сохранении шансы пропорционально приводятся к 100%.</p><button>Сохранить кейс</button></form><form method="post" action="/admin/new-year-grant"><input type="hidden" name="csrf" value="'+nyToken+'"><label>Twitch-ник<input name="login" maxlength="26" placeholder="@игрок" required></label><button>Выдать кейс</button></form><h3>Последние выдачи</h3>'+(nyHistory?'<ul>'+nyHistory+'</ul>':'<p>Выдач пока нет.</p>')+'</details>';
 content+=renderCaseEditor(site.cases,csrf('case-settings'),escape,secretCaseEditor+newYearEditor);
 content+='<section class="admin-panel" id="player-shortcut"><h2>Удобная выдача и списание</h2><p>Баланс, кейсы, VP и аксессуары — в одной карточке.</p><a href="/admin/players">Найти игрока и открыть инвентарь ↗</a></section>';
 content+=site.caseManagement.renderAdmin(escape,csrf('case-revoke'),randomBytes(16).toString('hex'),url.searchParams.get('case_login'));
 content+=site.chatCases.purchases.renderAdmin(escape,csrf('case-purchase'),randomBytes(16).toString('hex'));
 content+=site.chatCases.renderAdmin(escape,csrf('case-prizes'),'vp');
 content+=site.vipShop.renderAdmin(escape,csrf('vip-shop'));
 content+=site.vpShop.renderAdmin(escape,csrf('vp-stock'),csrf('vp-prices'));
 content+=site.controls.renderAdmin(escape,csrf('site-control'));
 content+=site.cosmeticNames.render(escape,csrf('cosmetic-name-save'));
 content+=site.uploads.renderAdmin(escape,csrf('site-control'));
 content+=site.twitchRewards.renderAdmin(escape,csrf('site-control'));
 content+=site.manualVp.renderAdmin(escape,csrf('vp-manual'),randomBytes(16).toString('hex'));
 content+=site.chatCases.renderAdmin(escape,csrf('case-prizes'),'other');
 content+=renderBotCommands(escape,duelsEnabled);
 const connections=channelConnections.list(),hasConnection=connections.some(c=>c.status!=='disconnected');
 content+='<section class="admin-panel" id="channel-connections"><h2>Баллы, подписки и VIP</h2><p class="admin-note">Одно подключение для трёх разделов. Подтверждает владелец канала @'+escape(channel)+'. Бот подключается отдельно.</p><div class="channel-unified-actions"><form method="post" action="/channel-connect"><input type="hidden" name="csrf" value="'+csrf('channel-connections')+'"><input type="hidden" name="feature" value="all"><button type="submit" '+(!a?'disabled':'')+'>'+(hasConnection?'Переподключить Twitch':'Подключить Twitch')+'</button></form>';
 if(hasConnection)for(const [action,label] of [['check','Проверить подключение'],['disconnect','Отключить']])content+='<form method="post" action="/channel-'+action+'"><input type="hidden" name="csrf" value="'+csrf('channel-connections')+'"><input type="hidden" name="feature" value="all"><button type="submit">'+label+'</button></form>';
 content+='</div><div class="channel-connection-grid">';
 for(const c of connections)content+='<article class="channel-connection-card"><h3>'+escape(c.label)+'</h3><span class="admin-badge '+(c.status==='ready'?'online':'')+'">'+escape(({disconnected:'Не подключено',authorized:'Разрешение получено',ready:'Подключено',error:'Нужна проверка'})[c.status]||c.status)+'</span><p>'+escape(c.detail||'Подключается общей кнопкой Twitch.')+'</p>'+(c.login?'<p class="admin-note">Канал: @'+escape(c.login)+(c.checked_at?' · Проверено: '+escape(new Date(c.checked_at).toLocaleString('ru-RU',{timeZone:'Europe/Tallinn'})):'')+'</p>':'')+'</article>';
 content+='</div><p class="admin-note">Баллы канала подключаются через награды Twitch и их погашения. Это не W-монеты сайта. Подписки и VIP проверяются для этого канала. После переподключения с правами управления наградами создай награду за 10 000 баллов в блоке «Twitch → кейсы». VIP и подписки обновляются автоматически и кнопкой проверки.</p></section>';
 content+='<section class="admin-panel" id="settings"><h2>Настройки Twitch</h2>';
 if(!a)content+='<p>Создай приложение в <a class="link" href="https://dev.twitch.tv/console/apps" target="_blank" rel="noopener">Twitch Developer Console</a>. OAuth Redirect URL:</p><p><code>'+escape(publicUrl)+'/oauth/callback</code></p>'+setupForm(csrf('configure'));
 else{
  content+=linked?'<p>Бот авторизован. Отключение остановит его работу в чате.</p><form method="post" action="/disconnect"><input type="hidden" name="csrf" value="'+csrf('disconnect')+'"><button type="submit">Отключить бота</button></form>':'<p>Авторизуй аккаунт @'+escape(botLogin)+', чтобы бот мог работать в чате.</p><a class="admin-button" href="/connect">Подключить Twitch</a>';
  content+='<details style="margin-top:20px"><summary>Изменить Client ID и Client Secret</summary><p class="admin-note">OAuth Redirect: <code>'+escape(publicUrl)+'/oauth/callback</code></p>'+setupForm(csrf('configure'))+'</details>';
 }
 content+='</section>';
 content+='<section class="admin-panel" id="support"><h2>Обращения пользователей</h2><p class="admin-note">Последние 30 обращений. Время указано по Таллину.</p>';
 const tickets=db.prepare('SELECT * FROM support_tickets ORDER BY updated_at DESC LIMIT 30').all();
 if(!tickets.length)content+='<p>Новых обращений пока нет.</p>';
 for(const t of tickets){content+='<details class="admin-order"><summary>№'+t.id+' · @'+escape(t.login)+' · '+escape(new Date(t.updated_at).toLocaleString('ru-RU',{timeZone:'Europe/Tallinn'}))+'</summary>';
 const messages=db.prepare('SELECT * FROM (SELECT * FROM support_messages WHERE ticket_id=? ORDER BY id DESC LIMIT 100) ORDER BY id').all(t.id);
 for(const m of messages)content+='<article class="admin-support-message"><b>'+escape(m.role==='system'?'Автоматическое сообщение':m.role==='admin'?'Администратор · '+m.author:m.author)+'</b> <small>'+escape(new Date(m.created_at).toLocaleString('ru-RU',{timeZone:'Europe/Tallinn'}))+'</small><p>'+escape(m.body)+'</p></article>';
 content+='<form method="post" action="/support-reply"><input type="hidden" name="csrf" value="'+csrf('support')+'"><input type="hidden" name="ticket_id" value="'+t.id+'"><label>Ответ пользователю<textarea name="body" rows="4" minlength="2" maxlength="2000" required></textarea></label><button type="submit">Отправить ответ</button></form></details>';
 }content+='</section>';
 content+='<section class="admin-panel" id="reviews"><h2>Отзывы магазина</h2><p class="admin-note">Отзывы пользователей доступны после выдачи VP. Внесённые вручную отзывы помечаются как добавленные администрацией.</p><form method="post" action="/review-add"><input type="hidden" name="csrf" value="'+csrf('reviews')+'"><label>Имя автора<input name="author" minlength="2" maxlength="60" required></label><label>Оценка<select name="rating"><option value="5">5 из 5</option><option value="4">4 из 5</option><option value="3">3 из 5</option><option value="2">2 из 5</option><option value="1">1 из 5</option></select></label><label>Текст отзыва<textarea name="body" minlength="5" maxlength="1200" rows="4" required></textarea></label><button type="submit">Добавить отзыв</button></form>';
 for(const r of site.reviews.list())content+='<article class="admin-support-message"><b>'+escape(r.author_name)+'</b> · '+r.rating+'/5 <small>'+escape(r.source==='verified'?'VP получены на сайте':'Добавлено администрацией')+' · '+escape(new Date(r.created_at).toLocaleString('ru-RU',{timeZone:'Europe/Tallinn'}))+'</small><p>'+escape(r.body)+'</p></article>';
 content+='</section>';
 let titlePreviewPlayer=null;try{if(url.searchParams.get('preview_login'))titlePreviewPlayer=site.adminWallet.lookup(url.searchParams.get('preview_login'));}catch{}
 const titlePreviewLook=titlePreviewPlayer?site.cosmetics.summary(titlePreviewPlayer.id).active:null;
 content+='<section class="admin-panel" id="title-previews"><h2>Как выглядят титулы</h2><form method="get" action="/admin/cosmetics#title-previews"><label>Ник игрока<input name="preview_login" value="'+escape(titlePreviewPlayer?.login||'')+'" placeholder="@ник" maxlength="26" required></label><button>Показать с ником игрока</button></form><p>'+(titlePreviewPlayer?'Показан текущий цвет ника игрока.':'Пока показан пример с переливающимся ником. Для своего предпросмотра укажи ник игрока.')+'</p><div class="inventory-strip">'+Object.entries(site.cosmetics.catalog.title).map(([id,label])=>'<article class="inventory-card">'+titlePreview(escape,id,label,{login:titlePreviewPlayer?.login||'пример',nameStyle:titlePreviewLook?.name_color??'aurora'})+'<b>'+escape(label)+'</b></article>').join('')+'</div></section>';
 content+='<section class="admin-panel" id="appearance"><h2>Титулы, ники и темы</h2><p class="admin-note">Выдача в коллекцию игрока. Игрок сам выбирает оформление в профиле. Повторная выдача не создаёт дубликат.</p><form method="post" action="/cosmetic-grant"><input type="hidden" name="csrf" value="'+csrf('cosmetic-grant')+'"><label>Twitch-ник<input name="login" maxlength="26" required placeholder="@игрок"></label><label>Косметика<select name="item">'+Object.entries(site.cosmetics.catalog).map(([kind,items])=>'<optgroup label="'+({title:'Титулы',name_color:'Оформление ника',theme:'Темы сайта',profile:'Оформление профиля',highlight:'Выделение профиля',effect:'Эффекты сайта',name_font:'Шрифты ника'})[kind]+'">'+Object.entries(items).map(([id,label])=>'<option value="'+kind+':'+id+'">'+escape(label)+'</option>').join('')+'</optgroup>').join('')+'</select></label><button type="submit">Выдать косметику</button></form></section>';
 content+='<section class="admin-panel" id="frames"><h2>Выдача рамок</h2><p class="admin-note">Рамка сохраняется в коллекции игрока. Первая рамка надевается автоматически. Повторная выдача не создаёт дубликат.</p><form method="post" action="/frame-grant"><input type="hidden" name="csrf" value="'+csrf('frame-grant')+'"><label>Twitch-ник<input name="login" maxlength="26" required placeholder="@игрок"></label><label>Рамка<select name="frame">'+Object.entries(site.frames.catalog).map(([id,label])=>'<option value="'+id+'">'+escape(label)+'</option>').join('')+'</select></label><button type="submit">Выдать рамку</button></form></section>';
 content+='<section class="admin-panel" id="cosmetics"><h2>Банки для дуэлей</h2><p class="admin-note">Ручная выдача косметики существующему игроку. Не меняет баланс и шансы победы. Обычные цветные банки взрываются обычным всплеском. Пять эпических вариантов — радужным.</p><form method="post" action="/duel-cosmetic"><input type="hidden" name="csrf" value="'+csrf('duel-cosmetic')+'"><label>Twitch-ник<input name="login" maxlength="26" required placeholder="@игрок"></label><label>Косметическая банка<select name="can">'+Object.entries(site.duelVisuals.catalog).map(([id,label])=>'<option value="'+id+'">'+escape(label)+'</option>').join('')+'</select></label><button type="submit">Выдать косметическую банку</button></form></section>';
 html(200,content);
});
server.listen(port,'0.0.0.0',()=>{console.log('Holodos panel listening on '+port+' for #'+channel);void (async()=>{try{const local='http://127.0.0.1:'+port,fetchJson=async path=>{const r=await fetch(local+path,{signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error('HTTP '+r.status+' '+path);return r.json();};const catalog=await fetchJson('/api/cases'),features=await fetchJson('/api/site-features'),history=await fetchJson('/api/case-history'),widget=await fetch(local+'/widget',{signal:AbortSignal.timeout(10000)});const coins=catalog.cases.find(c=>c.id==='coins');console.log('Release readiness '+JSON.stringify({cases:catalog.cases.length,featureSwitches:Object.keys(features.features).length,caseHistory:history.openings.length,widget:widget.status,wCaseVip:coins.rewards.find(r=>r.id==='vip-month')?.weight,wCaseTicket:coins.rewards.find(r=>r.id==='case-donation')?.weight,wCaseVp:coins.rewards.find(r=>r.id==='vp-240')?.weight}));}catch(e){console.error('Release readiness failed:',e.message);}})();});
if(current()&&app())void start();
let giveawayTickBusy=false;const giveawayTimer=setInterval(async()=>{if(ending||giveawayTickBusy)return;giveawayTickBusy=true;try{await site.giveaways.tick((text,onSent)=>connected?say(text,onSent):false)}catch(e){console.error('Giveaway tick:',e.message)}finally{giveawayTickBusy=false}},1000);
const secretCaseTimer=setInterval(()=>{try{site.secretCases.draw();}catch(e){console.error('Secret case:',e.message);}},60000);
const newYearCaseTimer=setInterval(()=>{try{site.newYearCase.distribute();}catch(e){console.error('New Year case:',e.message);}},60000);
const duelTimer=setInterval(()=>{try{expireDuels(Date.now(),true);duelFees.settle(Date.now());}catch(e){console.error('Duel expiration:',e.message);}},5000);
const twitchRewardsTimer=setInterval(()=>{void site.twitchRewards.syncAll(false).catch(e=>console.error('Twitch rewards sync failed'));},10000);
const heartbeat=setInterval(async()=>{if(ending||starting)return;try{if(!current()||!app())return;if(current().expires_at<Date.now()+30*60*1000){await refresh();await start();}else if(!connected)await start();db.prepare('DELETE FROM seen WHERE created_at<?').run(Date.now()-7*86400000);}catch(e){console.error('Twitch heartbeat:',e.message);}},60000);
async function shutdown(){ending=true;clearInterval(giveawayTimer);clearInterval(heartbeat);clearInterval(twitchRewardsTimer);clearInterval(duelTimer);clearInterval(secretCaseTimer);clearInterval(newYearCaseTimer);await stop();server.close();db.close();}
process.once('SIGINT',()=>void shutdown().then(()=>process.exit(0)));
process.once('SIGTERM',()=>void shutdown().then(()=>process.exit(0)));
