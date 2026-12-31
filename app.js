'use strict';

const APP_ID='2026-goals';
const APP_VERSION='0.4.5';
const BACKUP_VERSION=2;
const DB_NAME='2026GoalsDB';
const DB_VERSION=4;
const SETTINGS_KEY='2026GoalsSettings_v3';
const LEGACY_V2_KEY='goalTracker2026_v2';
const MONTH_DAYS=[31,28,31,30,31,30,31,31,30,31,30,31];

let db=null;
let state={config:null,daily:{},events:[],monthMemos:Array(12).fill(''),manualProgress:{},lastTouched:{},legacyLists:{},challenges:[],snapshots:{},meta:{}};
let settings=loadSettings();
let YEAR=2026;
let DAILY={};
let GOALS=[];
let EVENT_TYPES={};
let QUICK_TYPES=[];
let calCursor=new Date(2026,new Date().getFullYear()===2026?new Date().getMonth():(new Date().getFullYear()>2026?11:0),1);
let selectedDate='';
let storyImage=null;
let storyMode='square';
let swRegistration=null;
let waitingWorker=null;
let controllerReloading=false;

function clone(x){return JSON.parse(JSON.stringify(x));}
function loadSettings(){
  try{return Object.assign({lastBackupAt:null,lastBackupFile:null,lastView:'today',legacyV2Migrated:false,backupWarnDays:30,backupUrgentDays:60},JSON.parse(localStorage.getItem(SETTINGS_KEY)||'{}'));}
  catch(e){return {lastBackupAt:null,lastBackupFile:null,lastView:'today',legacyV2Migrated:false,backupWarnDays:30,backupUrgentDays:60};}
}
function saveSettings(){localStorage.setItem(SETTINGS_KEY,JSON.stringify(settings));}
function isoLocal(d){const y=d.getFullYear(),m=String(d.getMonth()+1).padStart(2,'0'),day=String(d.getDate()).padStart(2,'0');return `${y}-${m}-${day}`;}
function dateFromIso(s){const [y,m,d]=String(s).split('-').map(Number);return new Date(y,m-1,d,12);}
function fmtDate(s,opt={month:'long',day:'numeric',weekday:'short'}){return new Intl.DateTimeFormat('ja-JP',opt).format(dateFromIso(s));}
function esc(s){return String(s??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));}
function clamp(v,a=0,b=100){return Math.max(a,Math.min(b,v));}
function uuid(){return crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2);}
function dayOfYear(d){const start=new Date(d.getFullYear(),0,0);return Math.floor((d-start)/86400000);}
function daysInYear(y){return ((y%4===0&&y%100!==0)||y%400===0)?366:365;}
// This app is a 2026-specific archive, not a 2027 journal. When the real
// calendar moves past YEAR, use its final day for *reading* the 2026 totals.
// Never silently route 2027 TODAY actions into a fabricated 2026 date.
function isArchivedYear(){return new Date().getFullYear()>YEAR;}
function nowForYear(){
  const n=new Date();
  if(n.getFullYear()>YEAR)return new Date(YEAR,11,31,12);
  if(n.getFullYear()<YEAR)return new Date(YEAR,0,1,12);
  return n;
}
function daysBetween(a,b){return Math.floor((b-a)/86400000);}
function hasConfig(){return !!(state.config&&Array.isArray(state.config.goals)&&state.config.goals.length);}
function applyConfig(){
  const c=state.config||{};
  YEAR=+c.year||2026;
  DAILY=c.daily||{};
  GOALS=Array.isArray(c.goals)?c.goals:[];
  EVENT_TYPES=c.eventTypes||{};
  QUICK_TYPES=Array.isArray(c.quickTypes)?c.quickTypes:[];
  const n=nowForYear();
  if(!selectedDate)selectedDate=isoLocal(n);
  if(calCursor.getFullYear()!==YEAR)calCursor=new Date(YEAR,n.getMonth(),1);
  if(!calCursor||!Number.isFinite(calCursor.getTime()))calCursor=new Date(YEAR,n.getMonth(),1);
  document.title=c.appTitle||'2026 GOALS';
  document.querySelector('.brand h1').textContent=c.appTitle||'2026 GOALS';
  document.querySelector('.brand-mark').textContent=String(YEAR).slice(-2);
  document.getElementById('goalsHeading').textContent=`${GOALS.length} GOALS`;
}

// ---------- IndexedDB ----------
function openDatabase(){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(DB_NAME,DB_VERSION);
    req.onupgradeneeded=e=>{
      const d=req.result,old=e.oldVersion;
      if(old<1){
        d.createObjectStore('config',{keyPath:'key'});
        d.createObjectStore('daily',{keyPath:'date'});
        const ev=d.createObjectStore('events',{keyPath:'id'});
        ev.createIndex('date','date',{unique:false});
        ev.createIndex('goalId','goalId',{unique:false});
        d.createObjectStore('monthMemos',{keyPath:'month'});
        d.createObjectStore('meta',{keyPath:'key'});
      }
      if(old>=1&&old<2){
        const ev=req.transaction.objectStore('events');
        if(!ev.indexNames.contains('date'))ev.createIndex('date','date',{unique:false});
        if(!ev.indexNames.contains('goalId'))ev.createIndex('goalId','goalId',{unique:false});
      }
      if(old<3){
        const ev=req.transaction.objectStore('events');
        if(!ev.indexNames.contains('type'))ev.createIndex('type','type',{unique:false});
      }
      if(old<4){
        // v4 stores challenge / snapshot data in the existing meta store.
        // No destructive object-store change is required.
      }
    };
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
    req.onblocked=()=>reject(new Error('データベース更新がブロックされています。古いタブやPWAを閉じてください。'));
  });
}
function reqPromise(req){return new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
function txPromise(tx){return new Promise((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('transaction aborted'));});}
async function loadStateFromDb(){
  const tx=db.transaction(['config','daily','events','monthMemos','meta'],'readonly');
  // Queue all reads before awaiting so Safari does not auto-close the transaction between requests.
  const configReq=tx.objectStore('config').getAll();
  const dailyReq=tx.objectStore('daily').getAll();
  const eventsReq=tx.objectStore('events').getAll();
  const memoReq=tx.objectStore('monthMemos').getAll();
  const metaReq=tx.objectStore('meta').getAll();
  const [configRows,dailyRows,events,memoRows,metaRows]=await Promise.all([configReq,dailyReq,eventsReq,memoReq,metaReq].map(reqPromise));
  const meta=Object.fromEntries(metaRows.map(x=>[x.key,x.value]));
  const daily={}; dailyRows.forEach(r=>daily[r.date]=r.values||{});
  const monthMemos=Array(12).fill('');memoRows.forEach(r=>{if(r.month>=0&&r.month<12)monthMemos[r.month]=r.text||'';});
  return {
    config:configRows.find(x=>x.key==='main')?.value||null,
    daily,
    events:Array.isArray(events)?events:[],
    monthMemos,
    manualProgress:meta.manualProgress||{},
    lastTouched:meta.lastTouched||{},
    legacyLists:meta.legacyLists||{},
    challenges:Array.isArray(meta.challenges)?meta.challenges:[],
    snapshots:meta.snapshots||{},
    meta:meta.appMeta||{}
  };
}
function persistAllState(){
  const tx=db.transaction(['config','daily','events','monthMemos','meta'],'readwrite');
  const cs=tx.objectStore('config'),ds=tx.objectStore('daily'),es=tx.objectStore('events'),ms=tx.objectStore('monthMemos'),meta=tx.objectStore('meta');
  cs.clear();ds.clear();es.clear();ms.clear();meta.clear();
  if(state.config)cs.put({key:'main',value:clone(state.config)});
  Object.entries(state.daily||{}).forEach(([date,values])=>ds.put({date,values:clone(values)}));
  (state.events||[]).forEach(e=>es.put(clone(e)));
  (state.monthMemos||[]).forEach((text,month)=>ms.put({month,text:text||''}));
  meta.put({key:'manualProgress',value:clone(state.manualProgress||{})});
  meta.put({key:'lastTouched',value:clone(state.lastTouched||{})});
  meta.put({key:'legacyLists',value:clone(state.legacyLists||{})});
  meta.put({key:'challenges',value:clone(state.challenges||[])});
  meta.put({key:'snapshots',value:clone(state.snapshots||{})});
  meta.put({key:'appMeta',value:Object.assign({},state.meta||{},{schemaVersion:DB_VERSION,updatedAt:new Date().toISOString()})});
  return txPromise(tx);
}
async function saveState(msg){
  try{await persistAllState();if(msg)toast(msg);}
  catch(e){console.error(e);alert('保存に失敗しました。バックアップを取り、アプリを再起動してください。');}
}
async function wipeDatabase(){
  state={config:null,daily:{},events:[],monthMemos:Array(12).fill(''),manualProgress:{},lastTouched:{},legacyLists:{},challenges:[],snapshots:{},meta:{}};
  await persistAllState();
}

// ---------- Backup / restore ----------
function backupObject(kind='backup'){
  return {
    app:APP_ID,
    kind,
    backupVersion:BACKUP_VERSION,
    appVersion:APP_VERSION,
    schemaVersion:DB_VERSION,
    exportedAt:new Date().toISOString(),
    payload:{
      config:clone(state.config),
      daily:clone(state.daily),
      events:clone(state.events),
      monthMemos:clone(state.monthMemos),
      manualProgress:clone(state.manualProgress),
      lastTouched:clone(state.lastTouched),
      legacyLists:clone(state.legacyLists),
      challenges:clone(state.challenges),
      snapshots:clone(state.snapshots),
      meta:clone(state.meta)
    },
    settings:{backupWarnDays:settings.backupWarnDays,backupUrgentDays:settings.backupUrgentDays}
  };
}
function backupFilename(obj){const d=new Date(obj.exportedAt);const p=n=>String(n).padStart(2,'0');return `2026-goals-backup-${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}.json`;}
async function saveBackupFile({forUpdate=false}={}){
  if(!hasConfig()){toast('先に初期データを読み込んでください');return false;}
  const obj=backupObject('backup');
  const name=backupFilename(obj);
  const file=new File([JSON.stringify(obj,null,2)],name,{type:'application/json'});
  let saved=false;
  try{
    if(navigator.canShare&&navigator.canShare({files:[file]})){
      await navigator.share({files:[file],title:'2026 GOALS バックアップ',text:'「ファイルに保存」からiCloud Driveへ保存できます。'});
      saved=true;
    }else{
      const a=document.createElement('a');a.href=URL.createObjectURL(file);a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1200);saved=true;
      if(forUpdate)alert('バックアップJSONを保存しました。ファイルアプリ / ダウンロード先に残っていることを確認してください。');
    }
  }catch(e){if(e?.name!=='AbortError')console.error(e);return false;}
  if(saved){settings.lastBackupAt=obj.exportedAt;settings.lastBackupFile=name;saveSettings();renderBackupNotices();toast('バックアップを保存しました');}
  return saved;
}
function validateImport(obj){
  if(!obj||obj.app!==APP_ID||!obj.payload)throw new Error('2026 GOALS用のJSONではありません');
  if(obj.kind==='patch')return obj;
  if(!obj.payload.config||!Array.isArray(obj.payload.config.goals))throw new Error('目標設定が含まれていません');
  return obj;
}
async function applyPatchObject(obj){
  if(!hasConfig())throw new Error('先に初期データを読み込んでください');
  const p=obj.payload||{};
  if(p.config&&Array.isArray(p.config.goals))state.config=clone(p.config);
  if(Array.isArray(p.challenges)){
    const map=new Map((state.challenges||[]).map(x=>[x.id,x]));p.challenges.forEach(x=>map.set(x.id,clone(x)));state.challenges=[...map.values()];
  }
  if(p.snapshots)state.snapshots=Object.assign({},state.snapshots||{},clone(p.snapshots));
  if(p.legacyLists)state.legacyLists=Object.assign({},state.legacyLists||{},clone(p.legacyLists));
  state.meta=Object.assign({},state.meta||{},clone(p.meta||{}),{lastPatchAt:new Date().toISOString(),lastPatchVersion:obj.appVersion||null});
  await persistAllState();applyConfig();renderAll();toast('設定パッチを適用しました');
}
async function restoreObject(obj,{initial=false}={}){
  validateImport(obj);
  state={
    config:clone(obj.payload.config),
    daily:clone(obj.payload.daily||{}),
    events:clone(obj.payload.events||[]),
    monthMemos:Array.isArray(obj.payload.monthMemos)?clone(obj.payload.monthMemos).slice(0,12):Array(12).fill(''),
    manualProgress:clone(obj.payload.manualProgress||{}),
    lastTouched:clone(obj.payload.lastTouched||{}),
    legacyLists:clone(obj.payload.legacyLists||{}),
    challenges:clone(obj.payload.challenges||[]),
    snapshots:clone(obj.payload.snapshots||{}),
    meta:Object.assign({},clone(obj.payload.meta||{}),{restoredAt:new Date().toISOString(),sourceKind:obj.kind||'backup'})
  };
  while(state.monthMemos.length<12)state.monthMemos.push('');
  await persistAllState();
  applyConfig();
  if(obj.kind==='backup'){settings.lastBackupAt=obj.exportedAt||new Date().toISOString();settings.lastBackupFile='復元したバックアップ';saveSettings();}
  document.getElementById('setupOverlay').classList.remove('open');
  renderAll();
  renderBackupNotices();
  if(initial)await offerLegacyV2Migration();
}
async function readJsonFile(file){return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>{try{resolve(JSON.parse(r.result));}catch(e){reject(e);}};r.onerror=()=>reject(r.error);r.readAsText(file);});}
async function handleImportFile(file,{initial=false}={}){
  try{
    const obj=validateImport(await readJsonFile(file));
    if(obj.kind==='patch'){
      if(initial)throw new Error('設定パッチだけでは初期セットアップできません');
      if(!confirm('設定・チェック項目を更新します。日次ログやイベントログは残ります。\nよろしいですか？'))return;
      await applyPatchObject(obj);return;
    }
    const msg=obj.kind==='seed'?'初期データを読み込みます。':'現在のデータをバックアップ内容で置き換えます。';
    if(!initial&&!confirm(`${msg}\nよろしいですか？`))return;
    await restoreObject(obj,{initial});
    toast(obj.kind==='seed'?'初期データを読み込みました':'バックアップから復元しました');
  }catch(e){console.error(e);alert(`読み込めませんでした。\n${e.message||'JSON形式を確認してください。'}`);}
}
function backupAgeDays(){if(!settings.lastBackupAt)return Infinity;return Math.max(0,Math.floor((Date.now()-new Date(settings.lastBackupAt).getTime())/86400000));}
function backupStatusText(){
  const age=backupAgeDays();
  if(!Number.isFinite(age))return {level:'urgent',title:'バックアップ未作成',detail:'最初のバックアップをiCloud Driveへ保存しておくと安心です。'};
  if(age>=settings.backupUrgentDays)return {level:'urgent',title:`最終バックアップから${age}日`,detail:'更新前にバックアップ推奨。'};
  if(age>=settings.backupWarnDays)return {level:'warn',title:`最終バックアップから${age}日`,detail:'そろそろ月次バックアップを保存しましょう。'};
  return {level:'good',title:`バックアップ ${age}日前`,detail:settings.lastBackupFile||'保存済み'};
}
function renderBackupNotices(){
  ['todayBackupNotice','monthlyBackupNotice'].forEach(id=>{
    const el=document.getElementById(id);if(!el)return;
    if(!hasConfig()){el.innerHTML='';return;}
    const s=backupStatusText();
    if(s.level==='good'){el.innerHTML='';return;}
    el.innerHTML=`<div class="backup-notice ${s.level==='urgent'?'urgent':''}"><div><b>${esc(s.title)}</b>${esc(s.detail)}</div><button class="backup-now">保存</button></div>`;
    el.querySelector('.backup-now').onclick=()=>saveBackupFile();
  });
}

// ---------- Legacy v0.2 migration ----------
function getLegacyV2(){try{const x=JSON.parse(localStorage.getItem(LEGACY_V2_KEY)||'null');return x&&x.version===2?x:null;}catch(e){return null;}}
async function offerLegacyV2Migration(){
  const old=getLegacyV2();if(!old||settings.legacyV2Migrated||!hasConfig())return;
  const hasUseful=(old.events&&old.events.length)||Object.keys(old.daily||{}).length||(old.monthMemos||[]).some(Boolean);
  if(!hasUseful)return;
  if(confirm('同じPWA内にv0.2の追加記録が見つかりました。IndexedDBへ移行しますか？\n基準値は増やさず、日次・イベント・月次メモだけを引き継ぎます。'))await migrateLegacyV2();
}
async function migrateLegacyV2(){
  const old=getLegacyV2();if(!old){toast('v0.2データは見つかりません');return;}
  Object.entries(old.daily||{}).forEach(([date,rec])=>state.daily[date]=Object.assign({},state.daily[date]||{},rec));
  const ids=new Set(state.events.map(e=>e.id));(old.events||[]).forEach(e=>{if(!ids.has(e.id))state.events.push(e);});
  (old.monthMemos||[]).forEach((m,i)=>{if(m&&!state.monthMemos[i])state.monthMemos[i]=m;});
  state.manualProgress=Object.assign({},state.manualProgress,old.manualProgress||{});
  state.lastTouched=Object.assign({},state.lastTouched,old.lastTouched||{});
  state.legacyLists=Object.assign({},state.legacyLists,old.legacyLists||{});
  settings.legacyV2Migrated=true;saveSettings();await saveState('v0.2の記録をIndexedDBへ移行しました');renderAll();
}

// ---------- Domain logic ----------
function goalById(id){return GOALS.find(g=>g.id===id);}
function eventsForGoal(id){return state.events.filter(e=>+e.goalId===+id);}
function eventsOn(date){return state.events.filter(e=>e.date===date).sort((a,b)=>(a.createdAt||'').localeCompare(b.createdAt||''));}
function dailyState(date,key){return state.daily[date]?.[key]||null;}
async function setDaily(date,key,val){state.daily[date]=state.daily[date]||{};if(val)state.daily[date][key]=val;else delete state.daily[date][key];state.lastTouched[date]=new Date().toISOString();await saveState();renderAll();}
function cycleDaily(date,key){const cur=dailyState(date,key),next=cur===null?'yes':cur==='yes'?'no':null;setDaily(date,key,next);}
function hasLegacyMonthValue(value){return value!==null&&value!==undefined&&value!==''&&Number.isFinite(Number(value));}
function legacyMonthTotal(key,throughMonth=11){const legacy=DAILY[key]?.legacy||[];let success=0,total=0;for(let i=0;i<=throughMonth;i++){if(hasLegacyMonthValue(legacy[i])){success+=Number(legacy[i]);total+=MONTH_DAYS[i];}}return {success,total};}
function firstLogMonth(key){const legacy=DAILY[key]?.legacy||[];let i=0;while(i<12&&hasLegacyMonthValue(legacy[i]))i++;return i;}
function habitResumeDate(key){
  const raw=DAILY[key]?.resumeFrom;
  if(!raw)return null;
  try{return dateFromIso(raw);}catch(e){return null;}
}
function habitCounts(key,throughDate=isoLocal(nowForYear())){
  const through=dateFromIso(throughDate),throughMi=through.getMonth();
  const legacy=legacyMonthTotal(key,throughMi);
  let success=legacy.success,total=legacy.total;
  const startMi=firstLogMonth(key);
  if(throughMi<startMi)return {success,total,rate:total?success/total*100:0};
  const naturalStart=new Date(YEAR,startMi,1,12);
  const resume=habitResumeDate(key);
  const start=resume&&resume>naturalStart?resume:naturalStart;
  const end=new Date(Math.min(through.getTime(),new Date(YEAR,11,31,12).getTime()));
  if(end>=start)total+=daysBetween(start,end)+1;
  for(const [date,rec] of Object.entries(state.daily)){const d=dateFromIso(date);if(d>=start&&d<=end&&rec[key]==='yes')success++;}
  return {success,total,rate:total?success/total*100:0};
}
function monthHabitAggregate(key,mi){
  const legacy=DAILY[key]?.legacy||[];
  if(hasLegacyMonthValue(legacy[mi])){const success=Number(legacy[mi]),total=MONTH_DAYS[mi];return {success,total,rate:success/total*100,source:'legacy'};}
  const now=nowForYear();
  let monthStart=new Date(YEAR,mi,1,12),monthEnd=new Date(YEAR,mi,MONTH_DAYS[mi],12);
  if(mi>now.getMonth())return {success:0,total:0,rate:0,source:'daily'};
  if(mi===now.getMonth()&&now<monthEnd)monthEnd=new Date(now.getFullYear(),now.getMonth(),now.getDate(),12);
  const resume=habitResumeDate(key);
  if(resume&&resume>monthStart)monthStart=resume;
  if(monthEnd<monthStart)return {success:0,total:0,rate:0,source:resume?'resume':'daily'};
  let success=0;
  for(let d=new Date(monthStart);d<=monthEnd;d.setDate(d.getDate()+1)){const iso=isoLocal(d);if(dailyState(iso,key)==='yes')success++;}
  const total=daysBetween(monthStart,monthEnd)+1;
  return {success,total,rate:total?success/total*100:0,source:resume?'resume':'daily'};
}
function latestEvent(id){return eventsForGoal(id).slice().sort((a,b)=>(b.date+(b.createdAt||'')).localeCompare(a.date+(a.createdAt||'')))[0]||null;}
function challengesForGoal(id,category=null){return (state.challenges||[]).filter(c=>+c.goalId===+id&&(!category||c.category===category));}
function challengeSummary(id,category='bonus'){const xs=challengesForGoal(id,category),done=xs.filter(x=>x.done).length;return {items:xs,done,total:xs.length};}
function goalMetric(g){
  if(!g)return {pct:0,text:'-'};
  if(g.kind==='count'){const add=eventsForGoal(g.id).filter(e=>e.counted!==false).length,current=(g.base||0)+add;return {current,target:g.target,pct:g.target?clamp(current/g.target*100):0,text:`${current}/${g.target}${g.unit||''}`};}
  if(g.kind==='one'){const done=eventsForGoal(g.id).some(e=>e.complete===true);const current=(g.base||0)+(done?1:0);return {current,target:g.target,pct:g.target?clamp(current/g.target*100):0,text:`${current}/${g.target}${g.unit||''}`};}
  if(g.kind==='escape'){const es=eventsForGoal(g.id).filter(e=>e.counted!==false);const success=(g.baseSuccess||0)+es.filter(e=>e.result==='success').length,total=(g.baseTotal||0)+es.length,rate=total?success/total*100:0;return {current:rate,target:g.target,pct:g.target?clamp(rate/g.target*100):0,text:`${success}/${total} · ${rate.toFixed(1)}%`};}
  if(g.kind==='habit'){const h=habitCounts(g.habit);return {current:h.rate,target:g.target,pct:g.target?clamp(h.rate/g.target*100):0,text:`${h.success}/${h.total} · ${h.rate.toFixed(0)}%`};}
  if(g.kind==='lower'){const vals=eventsForGoal(g.id).filter(e=>Number.isFinite(+e.value)).map(e=>+e.value);if(Number.isFinite(+g.baseBest))vals.push(+g.baseBest);if(!vals.length)return {current:null,target:g.target,pct:0,text:'未記録'};const best=Math.min(...vals);return {current:best,target:g.target,pct:clamp(g.target/best*100),text:`BEST ${best}${g.unit||''}`};}
  if(g.kind==='range'){const e=latestEvent(g.id);const raw=e&&Number.isFinite(+e.value)?+e.value:(Number.isFinite(+g.baseValue)?+g.baseValue:null);if(raw===null)return {current:null,pct:0,text:'未記録'};const v=raw,pct=v>=g.min&&v<=g.max?100:clamp(100-Math.min(Math.abs(v-g.min),Math.abs(v-g.max))*20);return {current:v,pct,text:`${v.toFixed(1)}${g.unit||''}`};}
  if(g.kind==='checklist'){
    const xs=challengesForGoal(g.id,'main'),done=xs.filter(x=>x.done).length,target=+g.checkTarget||Math.max(1,xs.length);
    return {current:done,target,pct:clamp(done/target*100),text:g.checkLabel?`${g.checkLabel} ${done}/${target}`:`${done}/${target}項目`};
  }
  if(g.kind==='status'){
    const e=latestEvent(g.id),status=e?.status||g.baseStatus||'good';
    const labels={good:'健康継続中',attention:'要注意',recovered:'回復'};const text=e?.title||labels[status]||g.baseStatusText||'継続中';
    return {current:status,pct:status==='attention'?50:100,text};
  }
  if(g.kind==='manual'){const es=eventsForGoal(g.id).filter(e=>Number.isFinite(+e.progress));const latest=es.slice().sort((a,b)=>(b.date+(b.createdAt||'')).localeCompare(a.date+(a.createdAt||'')))[0];const p=latest?+latest.progress:+(state.manualProgress[g.id]??g.baseProgress??0);return {current:p,pct:clamp(p),text:`進捗 ${p}%`};}
  return {pct:0,text:'-'};
}
function goalAchieved(g,m=goalMetric(g),mi=null){
  if(typeof m?.onTrack==='boolean')return m.onTrack;
  if(g.onTrackMode==='monthlyPublished'){
    const month=mi===null?nowForYear().getMonth():mi,required=month+1,current=Number(m.current??0);
    return current>=required;
  }
  return m.pct>=100;
}
// MONTHLY: one cutoff for metrics, checklists, text, Story and snapshots.
// The imported 2026 seed contains authoritative cumulative bases through September 30.
// Months before that baseline can only be reconstructed from the preserved historical snapshots.
const SNAPSHOT_FORMAT=2;
function monthEndIso(mi){return `${YEAR}-${String(mi+1).padStart(2,'0')}-${String(MONTH_DAYS[mi]).padStart(2,'0')}`;}
function monthCutoffIso(mi){const today=isoLocal(nowForYear());return today<monthEndIso(mi)?today:monthEndIso(mi);}
function historicalBaselineIso(){return state.meta?.initialBaselineThrough||state.meta?.habitBaselineThrough||`${YEAR}-09-30`;}
function baselineMonthIndex(){const m=Number(historicalBaselineIso().slice(5,7));return Number.isInteger(m)&&m>=1&&m<=12?m-1:8;}
function snapshotKey(mi){return `${YEAR}-${String(mi+1).padStart(2,'0')}`;}
function snapshotIsVerified(mi,snap){return !!(snap?.metrics&&snap.cutoffFormat===SNAPSHOT_FORMAT&&snap.cutoffDate===monthEndIso(mi));}
function snapshotForOutput(mi){
  const snap=state.snapshots?.[snapshotKey(mi)];
  // Historical imported snapshots are the only source for months before the baseline.
  if(mi<baselineMonthIndex())return snap?.metrics?snap:null;
  // A previous v0.4.1 snapshot may include entries from subsequent months: never use it.
  // In-progress months always use the current date-limited live calculation.
  return monthEndIso(mi)<=isoLocal(nowForYear())&&snapshotIsVerified(mi,snap)?snap:null;
}
function cutoffEvents(id,cutoff){return eventsForGoal(id).filter(e=>typeof e.date==='string'&&e.date.slice(0,10)<=cutoff);}
function challengeStateAt(c,cutoff){
  if(c.createdAt&&c.createdAt.slice(0,10)>cutoff)return null;
  const log=(c.history||[]).slice().sort((a,b)=>String(a.at).localeCompare(String(b.at)));
  const past=log.filter(h=>String(h.at).slice(0,10)<=cutoff);
  if(past.length)return !!past[past.length-1].after;
  if(log.length)return !!log[0].before;
  return !!(c.done&&c.completedAt&&String(c.completedAt).slice(0,10)<=cutoff);
}
function challengeSummaryAt(id,category,cutoff){
  const items=challengesForGoal(id,category).map(c=>({label:c.label,done:challengeStateAt(c,cutoff)})).filter(c=>c.done!==null);
  return {items,done:items.filter(x=>x.done).length,total:items.length};
}
function goalMetricAt(g,cutoff){
  const events=cutoffEvents(g.id,cutoff);
  if(g.kind==='count'){const current=(g.base||0)+events.filter(e=>e.counted!==false).length;return {current,target:g.target,pct:g.target?clamp(current/g.target*100):0,text:`${current}/${g.target}${g.unit||''}`};}
  if(g.kind==='one'){const current=(g.base||0)+(events.some(e=>e.complete===true)?1:0);return {current,target:g.target,pct:g.target?clamp(current/g.target*100):0,text:`${current}/${g.target}${g.unit||''}`};}
  if(g.kind==='escape'){const es=events.filter(e=>e.counted!==false);const success=(g.baseSuccess||0)+es.filter(e=>e.result==='success').length,total=(g.baseTotal||0)+es.length,rate=total?success/total*100:0;return {current:rate,target:g.target,pct:g.target?clamp(rate/g.target*100):0,text:`${success}/${total} · ${rate.toFixed(1)}%`};}
  if(g.kind==='habit'){const h=habitCounts(g.habit,cutoff);return {current:h.rate,target:g.target,pct:g.target?clamp(h.rate/g.target*100):0,text:`${h.success}/${h.total} · ${h.rate.toFixed(0)}%`};}
  if(g.kind==='lower'){const vals=events.filter(e=>e.value!==null&&e.value!==undefined&&e.value!==''&&Number.isFinite(+e.value)).map(e=>+e.value);if(g.baseBest!==null&&g.baseBest!==undefined&&Number.isFinite(+g.baseBest))vals.push(+g.baseBest);if(!vals.length)return {current:null,target:g.target,pct:0,text:'未記録'};const best=Math.min(...vals);return {current:best,target:g.target,pct:clamp(g.target/best*100),text:`BEST ${best}${g.unit||''}`};}
  if(g.kind==='range'){const latest=events.slice().sort((a,b)=>(b.date+(b.createdAt||'')).localeCompare(a.date+(a.createdAt||'')))[0];const raw=latest?.value!==null&&latest?.value!==undefined&&latest?.value!==''&&Number.isFinite(+latest.value)?+latest.value:(g.baseValue!==null&&g.baseValue!==undefined&&Number.isFinite(+g.baseValue)?+g.baseValue:null);if(raw===null)return {current:null,pct:0,text:'未記録'};const pct=raw>=g.min&&raw<=g.max?100:clamp(100-Math.min(Math.abs(raw-g.min),Math.abs(raw-g.max))*20);return {current:raw,pct,text:`${raw.toFixed(1)}${g.unit||''}`};}
  if(g.kind==='checklist'){const c=challengeSummaryAt(g.id,'main',cutoff),target=+g.checkTarget||Math.max(1,c.total);return {current:c.done,target,pct:clamp(c.done/target*100),text:g.checkLabel?`${g.checkLabel} ${c.done}/${target}`:`${c.done}/${target}項目`};}
  if(g.kind==='status'){const latest=events.slice().sort((a,b)=>(b.date+(b.createdAt||'')).localeCompare(a.date+(a.createdAt||'')))[0],status=latest?.status||g.baseStatus||'good',labels={good:'健康継続中',attention:'要注意',recovered:'回復'};return {current:status,pct:status==='attention'?50:100,text:latest?.title||labels[status]||g.baseStatusText||'継続中'};}
  if(g.kind==='manual'){const latest=events.filter(e=>e.progress!==null&&e.progress!==undefined&&Number.isFinite(+e.progress)).sort((a,b)=>(b.date+(b.createdAt||'')).localeCompare(a.date+(a.createdAt||'')))[0],pct=latest?+latest.progress:+(g.baseProgress??0);return {current:pct,pct:clamp(pct),text:`進捗 ${pct}%`};}
  return {current:null,pct:0,text:'未記録'};
}
function metricForOutput(g,mi){
  const snap=snapshotForOutput(mi);if(snap?.metrics?.[g.id])return snap.metrics[g.id];
  if(mi<baselineMonthIndex())return {current:null,pct:0,text:'当時の保存データなし',unavailable:true};
  return goalMetricAt(g,monthCutoffIso(mi));
}
function bonusForOutput(g,mi){
  const snap=snapshotForOutput(mi);if(snap?.bonus?.[g.id])return snap.bonus[g.id];
  if(mi<baselineMonthIndex())return {done:0,total:0,items:[]};
  return challengeSummaryAt(g.id,'bonus',monthCutoffIso(mi));
}
function outputAchievedCount(mi){return GOALS.filter(g=>!metricForOutput(g,mi).unavailable&&goalAchieved(g,metricForOutput(g,mi),mi)).length;}
async function captureSnapshot(mi){
  const key=snapshotKey(mi),cutoff=monthEndIso(mi),today=isoLocal(nowForYear());
  if(cutoff>today){toast('未来の月末は確定保存できません');return;}
  const previous=state.snapshots?.[key];let metrics={},bonus={},source='dated-logs';
  if(mi<baselineMonthIndex()){
    // The import only retains aggregates for pre-baseline months. Never invent dates.
    if(!previous?.metrics){toast('この月の過去データがありません。再現できません');return;}
    metrics=clone(previous.metrics);bonus=clone(previous.bonus||{});source='imported-historical-snapshot';
  }else{
    GOALS.forEach(g=>{metrics[g.id]=clone(goalMetricAt(g,cutoff));bonus[g.id]=clone(challengeSummaryAt(g.id,'bonus',cutoff));});
  }
  const saved={capturedAt:new Date().toISOString(),cutoffDate:cutoff,cutoffFormat:SNAPSHOT_FORMAT,metrics,bonus,memo:state.monthMemos[mi]||'',source};
  state.snapshots=state.snapshots||{};state.snapshots[key]=saved;
  await saveState(`${mi+1}月末のデータを保存しました`);
  renderMonthly();
}
function eventLabel(e){const t=EVENT_TYPES[e.type]||{label:'記録',emoji:'•'};let detail='';if(t.fields==='escape')detail=e.result==='success'?'成功':'失敗';else if(['score','minutes','weight'].includes(t.fields))detail=`${e.value}${t.valueUnit||''}`;else if(t.fields==='health')detail=({good:'健康',attention:'要注意',recovered:'回復'}[e.status]||'健康メモ');else if(e.complete)detail='完了';else if(Number.isFinite(+e.progress))detail=`${e.progress}%`;else detail=e.title||e.name||'';return {emoji:t.emoji||'•',label:t.label||'記録',detail};}

function remainingText(g,m=goalMetric(g)){
  if(goalAchieved(g,m))return '達成';
  if(g.kind==='count'||g.kind==='one'||g.kind==='checklist'){
    const left=Math.max(0,(+m.target||+g.target||0)-(+m.current||0));return left?`あと${Number.isInteger(left)?left:left.toFixed(1)}${g.unit||''}`:'あと少し';
  }
  if(g.kind==='escape')return `あと${Math.max(0,(+g.target||0)-(+m.current||0)).toFixed(1)}pt`;
  if(g.kind==='lower')return m.current===null?'まず記録':`${m.current}${g.unit||''} → ${g.target}${g.unit||''}`;
  return `${Math.round(m.pct)}%`;
}
function listKeyForGoal(g){if(!g?.eventType)return null;return ({friend:'friendGroups',escape:'escapeRaw'}[g.eventType]||g.eventType);}
function legacyListForGoal(g){const key=listKeyForGoal(g);const xs=key&&Array.isArray(state.legacyLists?.[key])?state.legacyLists[key]:[];return xs;}
function isListGoal(g){return !!(g?.eventType&&(legacyListForGoal(g).length||eventsForGoal(g.id).length)&&['friend','escape','game','anime','manga','movie','boardgame','publish'].includes(g.eventType));}
function listButtonLabel(g){const xs=legacyListForGoal(g),ev=eventsForGoal(g.id);if(['game','anime','manga','movie','boardgame'].includes(g.eventType))return `${xs.length+ev.length}${g.unit||'件'}を一覧で見る`;return 'これまでの記録を見る';}
function openHistoryList(goalId){
  const g=goalById(goalId);if(!g)return;const legacy=legacyListForGoal(g),events=eventsForGoal(goalId).slice().sort((a,b)=>(a.date+(a.createdAt||'')).localeCompare(b.date+(b.createdAt||'')));
  const oldRows=legacy.map((x,i)=>`<div class="history-item history-filter-item" data-search="${esc(String(x).toLowerCase())}"><div class="history-index">${i+1}</div><div class="history-main"><b>${esc(x)}</b><small>これまでの記録</small></div></div>`).join('');
  const newRows=events.map((e,i)=>{const l=eventLabel(e),name=e.title||e.name||l.label,search=`${name} ${e.note||''}`.toLowerCase();return `<div class="history-item history-filter-item" data-search="${esc(search)}"><div class="history-index">＋</div><div class="history-main"><b>${esc(name)}</b><small>${esc(e.date)}${l.detail?` · ${esc(l.detail)}`:''}${e.note?` · ${esc(e.note)}`:''}</small></div><button class="mini-btn edit-event" data-id="${esc(e.id)}">修正</button></div>`;}).join('');
  const total=legacy.length+events.length,badge=['game','anime','manga','movie','boardgame'].includes(g.eventType)?`${total}件の記録`:goalMetric(g).text;openSheet(`<div class="sheet-title"><div><h2>${EVENT_TYPES[g.eventType]?.emoji||'📋'} ${esc(g.shortTitle||g.title)}</h2><span class="badge">${esc(badge)}</span></div><button class="sheet-close" data-close>×</button></div><div class="history-search"><input id="historySearchInput" placeholder="一覧を検索"></div><div id="historyList" class="history-list">${oldRows}${newRows||''}${total?'':'<div class="card empty">まだ記録がありません</div>'}</div>`);
  const inp=document.getElementById('historySearchInput');if(inp)inp.oninput=()=>{const q=inp.value.trim().toLowerCase();document.querySelectorAll('.history-filter-item').forEach(x=>x.style.display=!q||x.dataset.search.includes(q)?'':'none');};bindEventEdit('#historyList');
}
function focusGoalIds(){const preferred=[15,17,10,5];return preferred.map(goalById).filter(Boolean).filter(g=>!goalAchieved(g)).slice(0,3);}
function recentQuickTypes(){const seen=[];state.events.slice().sort((a,b)=>(b.date+(b.createdAt||'')).localeCompare(a.date+(a.createdAt||''))).forEach(e=>{if(EVENT_TYPES[e.type]&&!seen.includes(e.type))seen.push(e.type);});for(const k of QUICK_TYPES)if(EVENT_TYPES[k]&&!seen.includes(k))seen.push(k);return seen.slice(0,6);}
function renderCalendarMonthSummary(){const el=document.getElementById('calendarMonthSummary');if(!el)return;const mi=calCursor.getMonth(),now=nowForYear();const rows=Object.entries(DAILY).map(([key,x])=>({key,x,a:monthHabitAggregate(key,mi)}));const allLegacy=rows.length&&rows.every(r=>r.a.source==='legacy');const anyData=rows.some(r=>r.a.total>0);if(!anyData){el.innerHTML='';return;}let title,detail;if(allLegacy){title=`${mi+1}月は月次集計で記録済み`;detail='日別ログは復元せず、確定した合計値を正として保持しています。';}else if(mi===now.getMonth()&&!isArchivedYear()){title=`${mi+1}月は日別ログから集計中`;detail='今日までに入力した日別記録をリアルタイム集計しています。';}else{title=`${mi+1}月は日別ログから集計`;detail='保存された日別記録から集計しています。';}el.innerHTML=`<div class="install-note"><div><b>${title}</b><br>${detail}</div></div><div class="legacy-month">${rows.map(({x,a})=>`<div class="legacy-box"><b>${x.emoji||'✓'} ${a.success}/${a.total}</b><small>${Math.round(a.rate)}%</small></div>`).join('')}</div>`;}
function goalGroups(){const rows=GOALS.map(g=>({g,m:goalMetric(g)}));const done=rows.filter(x=>goalAchieved(x.g,x.m));const active=rows.filter(x=>!goalAchieved(x.g,x.m));const near=active.filter(x=>x.m.pct>=60).sort((a,b)=>b.m.pct-a.m.pct);const nearIds=new Set(near.map(x=>x.g.id));const steady=active.filter(x=>!nearIds.has(x.g.id));return {near,steady,done};}

// ---------- Rendering ----------
function renderAll(){
  if(!hasConfig())return;
  renderHeader();
  renderToday();
  renderCalendar();
  renderGoals();
  renderMonthly();
  renderBackupNotices();
}
function renderHeader(){
  const d=nowForYear(),age=backupAgeDays();
  const backup=Number.isFinite(age)?`バックアップ ${age}日前`:'バックアップ未作成';
  document.getElementById('headerSub').textContent=isArchivedYear()?`${YEAR}年の記録 · ${backup}`:`${d.getMonth()+1}月${d.getDate()}日 · ${backup}`;
}
function renderToday(){
  const today=isoLocal(nowForYear()),d=dateFromIso(today);
  selectedDate=selectedDate||today;
  document.getElementById('todayDateLabel').textContent=new Intl.DateTimeFormat('ja-JP',{year:'numeric',month:'long',day:'numeric',weekday:'long'}).format(d);
  const archived=isArchivedYear();
  document.getElementById('todayGreeting').textContent=archived?`${YEAR} YEAR REVIEW`:'TODAY';
  document.querySelector('#todayView .hero p').textContent=archived?`${YEAR}年の記録を振り返る画面です。新年の日次入力はこのアプリでは行いません。`:'毎日系だけチェック。イベントが何もない日も、そのまま記録できます。';
  document.getElementById('yearDays').textContent=archived?`${YEAR}年 ${daysInYear(YEAR)} / ${daysInYear(YEAR)}日`:`今年 ${dayOfYear(d)} / ${daysInYear(YEAR)}日`;
  const archiveNotice=document.getElementById('yearArchiveNotice');if(archiveNotice)archiveNotice.hidden=!archived;
  const firstHead=document.querySelector('#todayView .section-head h2');if(firstHead)firstHead.textContent=archived?'12月31日の記録（閲覧専用）':'今日のチェック';
  const heads=document.querySelectorAll('#todayView .section-head h2');if(heads[1])heads[1].textContent=archived?'年末最終週の記録':'今週あとどれくらい？';
  if(heads[4])heads[4].textContent=archived?'12月31日のイベント':'今日のイベント';
  const autosave=document.querySelector('#todayView .auto-save-note');if(autosave)autosave.textContent=archived?'年越し後はTODAYの操作を無効化しています。2026年の過去日修正はカレンダーから行えます。':'タップした瞬間に自動保存。あとからカレンダーで修正できます。';
  let yes=0;
  const entries=Object.entries(DAILY);
  document.getElementById('todayDaily').innerHTML=entries.map(([key,x])=>{
    const st=dailyState(today,key);
    if(st==='yes')yes++;
    return dailyRowHtml(today,key,x,st);
  }).join('');
  document.getElementById('todayDone').textContent=`${archived?'年末':'今日'} ○ ${yes}/${entries.length}`;
  document.querySelectorAll('#todayDaily .state-toggle').forEach(b=>{b.disabled=archived;if(!archived)b.onclick=()=>cycleDaily(today,b.dataset.key);});
  const addBtn=document.getElementById('todayAddBtn');if(addBtn){addBtn.disabled=archived;addBtn.title=archived?'2026年分の追記はカレンダーで日付を選択してください':'';}
  renderWeek();
  renderQuick();
  renderFocusGoals();
  renderTodayEvents();
}
function dailyRowHtml(date,key,x,st){const label=st==='yes'?'○':st==='no'?'×':'未';return `<div class="daily-row"><div class="emoji">${x.emoji||'✓'}</div><div><b>${esc(x.label||key)}</b><small>${st==='yes'?'記録済み':st==='no'?'やってない':'まだ未記録'}</small></div><button class="state-toggle ${st||''}" data-key="${esc(key)}" data-date="${date}">${label}</button></div>`;}
function renderWeek(){
  const now=nowForYear(),dow=now.getDay(),diff=dow===0?-6:1-dow,start=new Date(now);start.setDate(now.getDate()+diff);start.setHours(12,0,0,0);
  document.getElementById('weekProgress').innerHTML=Object.entries(DAILY).map(([key,x])=>{let n=0;for(let i=0;i<7;i++){const d=new Date(start);d.setDate(start.getDate()+i);if(d<=now&&dailyState(isoLocal(d),key)==='yes')n++;}const target=+x.weeklyTarget||4,left=Math.max(0,target-n),p=Math.min(n/target*100,100);return `<div class="week-card"><small>${x.emoji||'✓'} ${esc(x.label||key)}</small><div class="big">${n}/${target}</div><div class="bar"><i style="width:${p}%"></i></div><small>${left?`あと${left}回`:'達成 ✓'}</small></div>`;}).join('');
}
function renderQuick(){const candidates=GOALS.map(g=>({g,m:goalMetric(g)})).filter(x=>!goalAchieved(x.g,x.m)&&!['habit','status','range'].includes(x.g.kind)).sort((a,b)=>b.m.pct-a.m.pct).slice(0,4);document.getElementById('quickProgress').innerHTML=candidates.map(({g,m})=>`<button class="progress-card near quick-goal" data-goal="${g.id}"><div class="progress-top"><b>${esc(g.shortTitle||g.title)}</b><span class="progress-icon">${EVENT_TYPES[g.eventType]?.emoji||'🎯'}</span></div><div class="progress-val">${esc(m.text)}</div><div class="progress-remain">${esc(remainingText(g,m))}</div></button>`).join('')||'<div class="card empty">今年の主目標はかなり進んでいます 🎉</div>';document.querySelectorAll('.quick-goal').forEach(b=>b.onclick=()=>openGoalSheet(+b.dataset.goal));}
function renderFocusGoals(){const xs=focusGoalIds();document.getElementById('focusGoals').innerHTML=xs.map(g=>{const m=goalMetric(g);return `<button class="focus-card focus-goal" data-goal="${g.id}"><span>${EVENT_TYPES[g.eventType]?.emoji||'🎯'}</span><b>${esc(g.shortTitle||g.title)}</b><small>${esc(m.text)}</small></button>`;}).join('')||'<div class="card empty" style="grid-column:1/-1">いま強く動かしたい項目はなし</div>';document.querySelectorAll('.focus-goal').forEach(b=>b.onclick=()=>openGoalSheet(+b.dataset.goal));}
function renderTodayEvents(){const today=isoLocal(nowForYear()),es=eventsOn(today);document.getElementById('todayEvents').innerHTML=es.length?es.map(eventRowHtml).join(''):`<div class="card empty">${isArchivedYear()?'12月31日のイベント記録はありません。':'今日はまだイベント記録なし。<br>DAILYだけで終わってOK。'}</div>`;bindEventEdit('#todayEvents');}
function eventRowHtml(e){const l=eventLabel(e);return `<div class="event-row"><div class="ei">${l.emoji}</div><div class="main"><b>${esc(e.title||e.name||l.label)}</b><small>${esc(l.detail)}${e.note?` · ${esc(e.note)}`:''}</small></div><button class="mini-btn edit-event" data-id="${esc(e.id)}">修正</button></div>`;}
function bindEventEdit(scope){document.querySelectorAll(`${scope} .edit-event`).forEach(b=>b.onclick=()=>openEventForm(state.events.find(e=>e.id===b.dataset.id)?.type,undefined,b.dataset.id));}
function renderCalendar(){
  // Do not allow date navigation into 2027 within the 2026-only app.
  if(calCursor.getFullYear()!==YEAR)calCursor=new Date(YEAR,calCursor.getFullYear()>YEAR?11:0,1);
  const y=calCursor.getFullYear(),m=calCursor.getMonth();document.getElementById('calTitle').textContent=`${y}年 ${m+1}月`;
  document.getElementById('prevMonth').disabled=m===0;
  document.getElementById('nextMonth').disabled=m===11;
  document.getElementById('thisMonthBtn').textContent=isArchivedYear()?'12月へ':'今月';
  const first=new Date(y,m,1,12),start=new Date(y,m,1-first.getDay(),12),today=nowForYear();let html='';
  const dailyKeys=Object.keys(DAILY).slice(0,4);
  for(let i=0;i<42;i++){
    const d=new Date(start);d.setDate(start.getDate()+i);const iso=isoLocal(d),other=d.getMonth()!==m,st=state.daily[iso]||{},ev=eventsOn(iso).length,future=d>today;
    const dots=dailyKeys.map(k=>`<i class="dot ${st[k]==='yes'?'on':st[k]==='no'?'off':''}"></i>`).join('');
    html+=`<button class="day ${other?'other':''} ${iso===isoLocal(today)?'today':''} ${iso===selectedDate?'selected':''} ${future?'future':''}" data-date="${iso}" ${d.getFullYear()!==YEAR?'disabled':''}><span class="day-num">${d.getDate()}</span><span class="dots">${dots}${ev?'<i class="dot event"></i>':''}</span>${state.lastTouched[iso]?'<span class="touchmark">記録</span>':''}</button>`;
  }
  document.getElementById('calendarGrid').innerHTML=html;document.querySelectorAll('#calendarGrid .day:not(:disabled)').forEach(b=>b.onclick=()=>{selectedDate=b.dataset.date;const d=dateFromIso(selectedDate);calCursor=new Date(d.getFullYear(),d.getMonth(),1);renderCalendar();openDateSheet(selectedDate);});renderCalendarMonthSummary();
}
function openDateSheet(date){
  const future=dateFromIso(date)>nowForYear(),mi=dateFromIso(date).getMonth();const daily=Object.entries(DAILY).map(([key,x])=>dailyRowHtml(date,key,x,dailyState(date,key))).join(''),es=eventsOn(date);
  const legacyNote=Object.values(DAILY).some(x=>hasLegacyMonthValue(x.legacy?.[mi]))?'<div class="install-note">この月の習慣率は旧メモの月間集計値を基準にしています。ここで日次ログを追記しても、その月の既存集計値は二重計上防止のため変更しません。</div>':'';
  const html=`<div class="sheet-title"><div><h2>${fmtDate(date)}</h2><span class="badge ${state.lastTouched[date]?'good':''}">${state.lastTouched[date]?'記録済み':'未確定'}</span></div><button class="sheet-close" data-close>×</button></div>${future?'<div class="install-note">未来の日付です。予定ログは追加できますが、日次チェックは通常は当日に記録してください。</div>':''}${legacyNote}<div class="section-head"><div><h2>DAILY</h2><p>未記録・○・×を個別に変更できます。</p></div></div><div class="daily-list" id="sheetDaily">${daily}</div><div class="auto-save-note">変更はその場で自動保存されます。</div><div class="section-head"><div><h2>EVENT</h2><p>この日に起きたこと。</p></div><button class="link-btn" id="addToDate">＋追加</button></div><div id="sheetEvents" class="event-list">${es.length?es.map(eventRowHtml).join(''):'<div class="card empty">イベントなし</div>'}</div>`;
  openSheet(html);document.querySelectorAll('#sheetDaily .state-toggle').forEach(b=>b.onclick=async()=>{const cur=dailyState(date,b.dataset.key),next=cur===null?'yes':cur==='yes'?'no':null;state.daily[date]=state.daily[date]||{};if(next)state.daily[date][b.dataset.key]=next;else delete state.daily[date][b.dataset.key];state.lastTouched[date]=new Date().toISOString();await saveState();renderAll();openDateSheet(date);});
  document.getElementById('addToDate').onclick=()=>openAddChooser(date);bindEventEdit('#sheetEvents');
}
function goalCardHtml(g,m,cls=''){const done=goalAchieved(g,m),bonus=challengeSummary(g.id,'bonus');return `<button class="goal-card ${cls}" data-goal="${g.id}"><div class="goal-head"><div class="goal-num">${String(g.id).padStart(2,'0')}</div><div style="min-width:0"><div class="goal-title">${esc(g.title)}</div><div class="goal-detail">${esc(g.detail||'')}</div>${bonus.total?`<div class="bonus-mini">★ BONUS ${bonus.done}/${bonus.total}</div>`:''}</div><div class="goal-right"><div class="goal-value">${esc(m.text)}</div><div class="goal-pct">${done?'✓ 現状クリア':`${Math.round(m.pct)}%`}</div></div></div><div class="goal-bar"><i class="${done?'done':''}" style="width:${Math.min(m.pct,100)}%"></i></div></button>`;}
function renderGoals(){const {near,steady,done}=goalGroups();const group=(title,desc,rows,cls)=>rows.length?`<div><div class="goal-group-title"><h3>${title}</h3><span>${rows.length}</span></div><div class="goal-list">${rows.map(x=>goalCardHtml(x.g,x.m,cls)).join('')}</div></div>`:'';document.getElementById('goalsList').innerHTML=`<div class="goal-groups">${group('🔥 あと少し','',near,'near-card')}${group('🌱 継続・挑戦中','',steady,'steady-card')}${group('🎊 達成済み','',done,'done-card')}</div>`;document.querySelectorAll('.goal-card').forEach(b=>b.onclick=()=>openGoalSheet(+b.dataset.goal));}
function challengeRows(id,category){const xs=challengesForGoal(id,category);return xs.length?xs.map(c=>`<div class="challenge-row ${c.done?'done':''}"><button class="challenge-check" data-challenge="${esc(c.id)}">${c.done?'✓':'○'}</button><div class="challenge-label">${esc(c.label)}</div><button class="mini-btn edit-challenge" data-challenge="${esc(c.id)}">修正</button></div>`).join(''):'<div class="card empty">まだありません。好きな項目を追加できます。</div>';}
function openGoalSheet(id){
  const g=goalById(id);if(!g)return;const m=goalMetric(g),es=eventsForGoal(id).slice().sort((a,b)=>(b.date+(b.createdAt||'')).localeCompare(a.date+(a.createdAt||''))),legacy=g.eventType&&state.legacyLists[g.eventType];
  const main=(g.kind==='checklist')?`<div class="section-head"><div><h2>${g.checkSectionTitle||'CHECKLIST'}</h2><p>チェック項目は自分で追加・編集できます。</p></div><button class="link-btn" id="addMainChallenge">＋追加</button></div><div id="mainChallenges" class="challenge-list">${challengeRows(id,'main')}</div>`:'';
  const bonus=`<div class="section-head"><div><h2>★ BONUS CHALLENGE</h2><p>本目標とは別枠。達成しても主目標の進捗率は変わりません。</p></div><button class="link-btn" id="addBonusChallenge">＋追加</button></div><div id="bonusChallenges" class="challenge-list">${challengeRows(id,'bonus')}</div>`;
  const listBtn=isListGoal(g)?`<button class="list-open-btn" id="openGoalListBtn">${esc(listButtonLabel(g))}</button>`:'';
  const legacyDump=legacy&&!isListGoal(g)?`<div class="section-head"><div><h2>これまでのメモ</h2><p>旧メモから引き継いだ参考リスト。</p></div></div><div class="card small-text">${legacy.slice(0,80).map(x=>esc(x)).join('<br>')}</div>`:'';
  const html=`<div class="sheet-title"><div><h2>${String(id).padStart(2,'0')} ${esc(g.title)}</h2><span class="badge ${goalAchieved(g,m)?'good':''}">${esc(m.text)}</span></div><button class="sheet-close" data-close>×</button></div><div class="card"><div class="goal-detail">${esc(g.detail||'')}</div><div class="progress-val" style="font-size:30px">${goalAchieved(g,m)?'現状クリア ✓':`${Math.round(m.pct)}%`}</div><div class="bar"><i style="width:${Math.min(100,m.pct)}%"></i></div>${listBtn}</div>${main}${bonus}${g.eventType?'<button class="primary blue" id="goalAdd">＋ この目標のログを追加</button>':''}<div class="section-head"><div><h2>更新履歴</h2><p>PWAで追加したログ。</p></div></div><div id="goalEvents" class="event-list">${es.length?es.map(eventRowHtml).join(''):'<div class="card empty">新しいログはまだありません</div>'}</div>${legacyDump}`;
  openSheet(html);
  if(document.getElementById('goalAdd'))document.getElementById('goalAdd').onclick=()=>isArchivedYear()?openPastDateCalendar():openEventForm(g.eventType,isoLocal(nowForYear()));
  if(document.getElementById('openGoalListBtn'))document.getElementById('openGoalListBtn').onclick=()=>openHistoryList(id);
  if(document.getElementById('addMainChallenge'))document.getElementById('addMainChallenge').onclick=()=>openChallengeForm(id,'main');
  document.getElementById('addBonusChallenge').onclick=()=>openChallengeForm(id,'bonus');
  document.querySelectorAll('.challenge-check').forEach(b=>b.onclick=()=>toggleChallenge(b.dataset.challenge,id));
  document.querySelectorAll('.edit-challenge').forEach(b=>b.onclick=()=>openChallengeForm(id,null,b.dataset.challenge));
  bindEventEdit('#goalEvents');
}
function openChallengeForm(goalId,category='bonus',editId=null){
  const c=editId?(state.challenges||[]).find(x=>x.id===editId):null;category=c?.category||category||'bonus';const g=goalById(goalId);if(!g)return;
  openSheet(`<div class="sheet-title"><div><h2>${category==='bonus'?'★ BONUS':'✓ CHECKLIST'} ${c?'修正':'追加'}</h2><span class="badge">${String(goalId).padStart(2,'0')}</span></div><button class="sheet-close" data-close>×</button></div><div class="card"><div class="field"><label>項目名</label><input id="challengeLabel" value="${esc(c?.label||'')}" placeholder="例：アベレージ100切り"></div>${g.kind==='checklist'?`<div class="field"><label>種類</label><select id="challengeCategory"><option value="main" ${category==='main'?'selected':''}>メインCHECKLIST</option><option value="bonus" ${category==='bonus'?'selected':''}>BONUS CHALLENGE</option></select></div>`:''}<label class="check-row"><input id="challengeDone" type="checkbox" ${c?.done?'checked':''}><span>達成済みにする</span></label><div class="actions" style="margin-top:12px"><button class="secondary" id="saveChallengeBtn">${c?'更新':'追加'}</button>${c?'<button class="danger" id="deleteChallengeBtn">削除</button>':''}</div></div>`);
  document.getElementById('saveChallengeBtn').onclick=async()=>{const label=document.getElementById('challengeLabel').value.trim();if(!label){toast('項目名を入力してください');return;}const cat=document.getElementById('challengeCategory')?.value||category;const done=document.getElementById('challengeDone').checked;if(c){if(!!c.done!==done){c.history=c.history||[];c.history.push({at:new Date().toISOString(),before:!!c.done,after:done});}c.label=label;c.category=cat;c.done=done;c.updatedAt=new Date().toISOString();if(done&&!c.completedAt)c.completedAt=new Date().toISOString();if(!done)c.completedAt=null;}else{state.challenges.push({id:uuid(),goalId,label,category:cat,done,createdAt:new Date().toISOString(),completedAt:done?new Date().toISOString():null});}await saveState(c?'チェック項目を更新しました':'チェック項目を追加しました');renderAll();openGoalSheet(goalId);};
  if(c)document.getElementById('deleteChallengeBtn').onclick=async()=>{if(confirm('このチェック項目を削除しますか？')){state.challenges=state.challenges.filter(x=>x.id!==c.id);await saveState('削除しました');renderAll();openGoalSheet(goalId);}};
}
async function toggleChallenge(id,goalId){const c=(state.challenges||[]).find(x=>x.id===id);if(!c)return;c.history=c.history||[];c.history.push({at:new Date().toISOString(),before:!!c.done,after:!c.done});c.done=!c.done;c.updatedAt=new Date().toISOString();c.completedAt=c.done?new Date().toISOString():null;await saveState(c.done?'達成にしました':'未達に戻しました');renderAll();openGoalSheet(goalId);}
function openAddChooser(date=isoLocal(nowForYear())){const validQuick=recentQuickTypes();const quick=validQuick.map(k=>{const t=EVENT_TYPES[k];return `<button class="action-chip choose-type" data-type="${esc(k)}"><span>${t.emoji||'＋'}</span>${esc(t.label||k)}</button>`;}).join('');const rest=Object.keys(EVENT_TYPES).filter(k=>!validQuick.includes(k)).map(k=>{const t=EVENT_TYPES[k];return `<button class="action-chip choose-type" data-type="${esc(k)}"><span>${t.emoji||'＋'}</span>${esc(t.label||k)}</button>`;}).join('');openSheet(`<div class="sheet-title"><div><h2>＋ 記録を追加</h2><span class="badge">${fmtDate(date,{month:'numeric',day:'numeric'})}</span></div><button class="sheet-close" data-close>×</button></div><div class="section-head"><div><h2>最近・よく使う</h2></div></div><div class="action-grid">${quick||'<div class="small-text">設定なし</div>'}</div><div class="section-head"><div><h2>その他</h2></div></div><div class="action-grid">${rest}</div>`);document.querySelectorAll('.choose-type').forEach(b=>b.onclick=()=>openEventForm(b.dataset.type,date));}
function openEventForm(type,date=isoLocal(nowForYear()),editId=null){
  const t=EVENT_TYPES[type];if(!t)return;const e=editId?state.events.find(x=>x.id===editId):null;date=e?.date||date;let fields='';const titleVal=esc(e?.title||''),noteVal=esc(e?.note||'');
  if(t.fields==='title')fields=`<div class="field"><label>タイトル</label><input id="evTitle" value="${titleVal}" placeholder="作品名"></div>`;
  if(t.fields==='friend')fields=`<div class="field"><label>名前</label><input id="evName" value="${esc(e?.name||'')}" placeholder="名前"></div><div class="field"><label>きっかけ / グループ</label><input id="evGroup" value="${esc(e?.group||'')}" placeholder="きっかけ、グループなど"></div>`;
  if(t.fields==='escape')fields=`<div class="field"><label>公演名</label><input id="evTitle" value="${titleVal}" placeholder="公演名"></div><div class="field"><label>結果</label><select id="evResult"><option value="success" ${e?.result==='success'?'selected':''}>○ 成功</option><option value="fail" ${e?.result==='fail'?'selected':''}>× 失敗</option></select></div><label class="check-row"><input id="evCounted" type="checkbox" ${e?.counted===false?'':'checked'}><span>成功率にカウントする</span></label>`;
  if(t.fields==='score')fields=`<div class="field"><label>${esc(t.valueLabel||'スコア')}</label><input id="evValue" type="number" inputmode="numeric" value="${e?.value??''}" placeholder="${esc(t.placeholder||'')}" ></div>`;
  if(t.fields==='weight')fields=`<div class="field"><label>${esc(t.valueLabel||'体重')}</label><input id="evValue" type="number" inputmode="decimal" step="0.1" value="${e?.value??''}" placeholder="${esc(t.placeholder||'')}" ></div>`;
  if(t.fields==='minutes')fields=`<div class="field"><label>${esc(t.valueLabel||'タイム（分）')}</label><input id="evValue" type="number" inputmode="decimal" step="0.1" value="${e?.value??''}" placeholder="${esc(t.placeholder||'')}" ></div>`;
  if(t.fields==='progress')fields=`<div class="field"><label>今回のメモ / 内容</label><input id="evTitle" value="${titleVal}" placeholder="${esc(t.placeholder||'内容')}"></div><div class="field"><label>この時点の進捗 %</label><input id="evProgress" type="number" min="0" max="100" inputmode="numeric" value="${e?.progress??''}" placeholder="50"></div>`;
  if(t.fields==='health'||type==='health')fields=`<div class="field"><label>状態</label><select id="evStatus"><option value="good" ${!e||e?.status==='good'?'selected':''}>○ 健康 / 良好</option><option value="attention" ${e?.status==='attention'?'selected':''}>△ 要注意</option><option value="recovered" ${e?.status==='recovered'?'selected':''}>↗ 回復</option></select></div><div class="field"><label>ひとこと（任意）</label><input id="evTitle" value="${titleVal}" placeholder="例：人間ドック問題なし"></div>`;
  if(t.fields==='complete'){const actionLabel=type==='line_stamp'?'今回やったこと':type==='boardgame_make'?'今回進めたこと':'今回やったこと';const ph=type==='line_stamp'?'例：ラフ8個作成':type==='boardgame_make'?'例：ルール案を1ページ作成':'内容';fields=`<div class="field"><label>${actionLabel}</label><input id="evTitle" value="${titleVal}" placeholder="${ph}"></div><label class="check-row"><input id="evComplete" type="checkbox" ${e?.complete?'checked':''}><span>この記録で目標を達成にする</span></label>`;}
  const html=`<div class="sheet-title"><div><h2>${t.emoji||'＋'} ${editId?'記録を修正':esc(t.label||type)+'を追加'}</h2></div><button class="sheet-close" data-close>×</button></div><div class="card"><div class="field"><label>日付</label><input id="evDate" type="date" value="${date}" min="${YEAR}-01-01" max="${YEAR}-12-31"></div>${fields}<div class="field"><label>メモ（任意）</label><textarea id="evNote" placeholder="ひとこと">${noteVal}</textarea></div><div class="actions"><button class="secondary" id="saveEventBtn">${editId?'更新':'保存'}</button>${editId?'<button class="danger" id="deleteEventBtn">削除</button>':''}</div></div>`;openSheet(html);
  document.getElementById('saveEventBtn').onclick=async()=>{const formDate=document.getElementById('evDate').value;if(formDate<`${YEAR}-01-01`||formDate>`${YEAR}-12-31`){toast(`${YEAR}年の日付を選んでください`);return;}const obj=e||{id:uuid(),type,goalId:t.goalId,createdAt:new Date().toISOString()};obj.date=formDate;obj.note=document.getElementById('evNote').value.trim();if(document.getElementById('evTitle'))obj.title=document.getElementById('evTitle').value.trim();if(document.getElementById('evName'))obj.name=document.getElementById('evName').value.trim();if(document.getElementById('evGroup'))obj.group=document.getElementById('evGroup').value.trim();if(document.getElementById('evResult'))obj.result=document.getElementById('evResult').value;if(document.getElementById('evCounted'))obj.counted=document.getElementById('evCounted').checked;if(document.getElementById('evStatus'))obj.status=document.getElementById('evStatus').value;if(document.getElementById('evValue'))obj.value=+document.getElementById('evValue').value;if(document.getElementById('evProgress'))obj.progress=clamp(+document.getElementById('evProgress').value);if(document.getElementById('evComplete'))obj.complete=document.getElementById('evComplete').checked;if(!editId)state.events.push(obj);await saveState(editId?'更新しました':'追加しました');closeSheet();renderAll();};
  if(editId)document.getElementById('deleteEventBtn').onclick=async()=>{if(confirm('この記録を削除しますか？')){state.events=state.events.filter(x=>x.id!==editId);await saveState('削除しました');closeSheet();renderAll();}};
}
function renderMonthly(){
  const sel=document.getElementById('summaryMonth');if(!sel.options.length)sel.innerHTML=Array.from({length:12},(_,i)=>`<option value="${i}">${i+1}月まで</option>`).join('');if(sel.dataset.init!=='1'){sel.value=nowForYear().getMonth();sel.dataset.init='1';}const mi=+sel.value;
  document.getElementById('monthlyHabits').innerHTML=Object.entries(DAILY).map(([key,x])=>{const a=monthHabitAggregate(key,mi);return `<div class="month-habit"><div class="month-habit-top"><div><b>${x.emoji||'✓'} ${esc(x.label||key)}</b><br><small>${a.source==='legacy'?'既存の月間集計から':a.source==='resume'?'PWA記録開始日から':'日次ログから'}</small></div><strong>${a.total?Math.round(a.rate):0}%</strong></div><div class="bar" style="margin-top:9px"><i style="width:${Math.min(a.rate,100)}%"></i></div><small>${a.success}/${a.total||0}日</small></div>`;}).join('');
  const counts={};state.events.filter(e=>dateFromIso(e.date).getMonth()===mi).forEach(e=>counts[e.type]=(counts[e.type]||0)+1);const keys=state.config.monthlyEventTypes||QUICK_TYPES;const visible=keys.filter(k=>EVENT_TYPES[k]&&(counts[k]||0)>0);document.getElementById('monthlyEvents').innerHTML=visible.length?visible.map(k=>{const t=EVENT_TYPES[k];return `<div class="month-event"><b>${t.emoji||'•'} ${esc(t.label||k)}</b><div class="n">${counts[k]}</div><small>今月追加</small></div>`;}).join(''):'<div class="card empty" style="grid-column:1/-1">この月に追加したイベントはまだありません</div>';
  document.getElementById('monthMemo').value=state.monthMemos[mi]||'';
  const snap=state.snapshots?.[snapshotKey(mi)],status=document.getElementById('snapshotStatus'),cutoff=monthEndIso(mi),today=isoLocal(nowForYear());
  if(status){
    if(cutoff>today)status.innerHTML=`<span class="badge">暫定</span> ${mi+1}月は進行中。${esc(monthCutoffIso(mi))}までの記録で表示しています。`;
    else if(mi>=baselineMonthIndex()&&snap&&!snapshotIsVerified(mi,snap))status.innerHTML=`<span class="badge">要修復</span> 旧版の${mi+1}月保存データは月末以降の実績が混ざった可能性があります。「月末の進捗を確定保存」で正しく上書きしてください。`;
    else if(snapshotForOutput(mi))status.innerHTML=`<span class="badge good">月末保存済み</span> ${esc(cutoff)}時点（保存日 ${new Date(snap.capturedAt).toLocaleDateString('ja-JP')}）`;
    else if(mi<baselineMonthIndex())status.innerHTML='<span class="badge">要確認</span> この月の過去スナップショットがありません。';
    else status.innerHTML=`<span class="badge">未確定</span> ${esc(cutoff)}までの日付付きログから計算中。月末で確定保存できます。`;
  }
  const snapshotBtn=document.getElementById('snapshotBtn');if(snapshotBtn){snapshotBtn.disabled=cutoff>today||mi<baselineMonthIndex()&&!snap?.metrics;snapshotBtn.textContent=cutoff>today?'この月はまだ確定できません':` ${mi+1}月末の進捗を確定保存`;}

  const published=document.getElementById('markPublishedBtn');if(published){published.disabled=isArchivedYear();published.title=isArchivedYear()?'2026年の進捗公表はすでに確定。過去の公表情報は履歴から確認してください。':'';}
  const preview=document.getElementById('outputTextPreview');if(preview)preview.value=monthlyText(mi);
  renderStory();renderBackupNotices();
}
function circled(n){const xs=['','①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩','⑪','⑫','⑬','⑭','⑮','⑯','⑰','⑱','⑲','⑳'];return xs[n]||String(n);}
function previousOutputMetric(g,mi){if(mi<=0)return null;const prev=metricForOutput(g,mi-1);return prev?.unavailable?null:prev;}
function fmtSigned(n,decimals=0){const digits=decimals===0&&Math.abs(n)<1?1:decimals;const z=Math.abs(n)<0.00001?0:n;return `${z>0?'+':''}${z.toFixed(digits)}`;}
function outputDeltaInfo(g,mi,m){
  const p=previousOutputMetric(g,mi);
  if(!p)return {text:'比較なし',tone:'muted',comparable:false,changed:false};
  if(!goalAchieved(g,p,mi-1)&&goalAchieved(g,m,mi))return {text:'NEW達成',tone:'good',comparable:true,changed:true};
  if(['status'].includes(g.kind))return p.current===m.current?{text:'変化なし',tone:'muted',comparable:true,changed:false}:{text:'状態更新',tone:'neutral',comparable:true,changed:true};
  if(!Number.isFinite(+m.current)||!Number.isFinite(+p.current)||m.current===null||p.current===null)return {text:'比較なし',tone:'muted',comparable:false,changed:false};
  const delta=+m.current-+p.current;
  if(Math.abs(delta)<.00001)return {text:'±0',tone:'muted',comparable:true,changed:false};
  let text='',tone='neutral';
  if(['count','one','checklist'].includes(g.kind)){text=`${fmtSigned(delta)}${g.unit||'件'}`;tone=delta>0?'good':'bad';}
  else if(g.kind==='lower'){text=`${fmtSigned(delta,Number.isInteger(delta)?0:1)}${g.unit||'打'}`;tone=delta<0?'good':'bad';}
  else if(g.kind==='range'){text=`${fmtSigned(delta,1)}${g.unit||'kg'}`;tone='neutral';}
  else if(['habit','escape','manual'].includes(g.kind)){text=`${fmtSigned(delta,1)}pt`;tone=delta>0?'good':'bad';}
  else text=fmtSigned(delta,1);
  return {text,tone,comparable:true,changed:true};
}
function outputDelta(g,mi,m){const d=outputDeltaInfo(g,mi,m);return d.changed?` (${d.text})`:'';}
function monthlyText(mi=+document.getElementById('summaryMonth').value){
  const achieved=outputAchievedCount(mi);let s=`${YEAR}年 ${mi+1}月まで 進捗
現状クリア ${achieved}/${GOALS.length} 🎊

`;
  GOALS.forEach(g=>{const m=metricForOutput(g,mi),ok=goalAchieved(g,m,mi),b=bonusForOutput(g,mi);s+=`${circled(g.id)} ${g.title}${ok?' 🎊':''}
  → ${m.text}${outputDelta(g,mi,m)}
`;if(b.total){const items=b.items.map(x=>`${x.done?'✓':'□'}${x.label}`).join(' / ');s+=`  ★BONUS ${items}
`;}});
  s+=`\n■習慣（月間）\n`;Object.entries(DAILY).forEach(([key,x])=>{const a=monthHabitAggregate(key,mi);s+=`${x.emoji||'✓'} ${x.label}: ${a.success}/${a.total||0} ${a.total?Math.round(a.rate):0}%
`;});const memo=state.monthMemos[mi]||state.snapshots?.[snapshotKey(mi)]?.memo;if(memo)s+=`
■ひとこと
${memo}
`;return s;
}
function setStoryCanvas(w=1080,h=1920){
  const c=document.getElementById('storyCanvas');if(!c)return null;
  if(c.width!==w)c.width=w;if(c.height!==h)c.height=h;
  document.querySelector('.story-wrap')?.classList.toggle('compact-preview',storyMode==='compact');
  return c.getContext('2d');
}
function renderStory(){
  if(!hasConfig())return;
  if(storyMode==='square')return renderStorySquare();
  if(storyMode==='compact')return renderStoryCompact();
  if(storyMode==='full')return renderStoryFull();
  return renderStoryHighlight();
}
function drawMeasuredText(ctx,text,x,y,maxWidth,align='left'){
  ctx.save();ctx.textAlign=align;const raw=String(text??'');
  const desired=Math.max(0,ctx.measureText(raw).width);
  if(desired>maxWidth&&desired>0){ctx.translate(x,y);ctx.scale(maxWidth/desired,1);ctx.fillText(raw,0,0);}
  else ctx.fillText(raw,x,y);
  ctx.restore();
}
function drawDeltaBadge(ctx,text,x,y,tone,scale=1){
  const colors={good:['#def7eb','#08734c'],bad:['#ffeded','#b3414f'],neutral:['#e9f0ff','#315eea'],muted:['#eef1f5','#68748b']};
  const [bg,fg]=colors[tone]||colors.muted;
  const w=142*scale,h=42*scale;
  ctx.fillStyle=bg;rounded(ctx,x,y,w,h,14*scale);ctx.fill();
  ctx.fillStyle=fg;ctx.textAlign='center';ctx.font=`800 ${21*scale}px -apple-system,BlinkMacSystemFont,sans-serif`;
  drawMeasuredText(ctx,text,x+w/2,y+h*.68,w-10*scale,'center');ctx.textAlign='left';
}
function renderStoryFull(){
  const ctx=setStoryCanvas(),mi=+document.getElementById('summaryMonth').value;
  const gradient=ctx.createLinearGradient(0,0,1080,1920);gradient.addColorStop(0,'#274ed3');gradient.addColorStop(1,'#232f57');ctx.fillStyle=gradient;ctx.fillRect(0,0,1080,1920);
  ctx.fillStyle='rgba(255,255,255,.13)';rounded(ctx,45,38,990,192,35);ctx.fill();
  ctx.textAlign='left';ctx.fillStyle='#fff';ctx.font='900 64px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${YEAR} · ${mi+1}月まで`,75,115);
  ctx.font='800 40px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText('20 GOALS  PROGRESS',78,184);
  ctx.textAlign='right';ctx.font='900 59px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${outputAchievedCount(mi)}/${GOALS.length}`,1000,174);ctx.textAlign='left';
  const y0=258,h=70,gap=7;
  GOALS.forEach((g,i)=>{
    const m=metricForOutput(g,mi),ok=!m.unavailable&&goalAchieved(g,m,mi),d=outputDeltaInfo(g,mi,m),yy=y0+i*(h+gap);
    ctx.fillStyle='#fff';rounded(ctx,45,yy,990,h,15);ctx.fill();
    ctx.fillStyle=ok?'#15966b':'#4268d4';ctx.font='900 31px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(String(g.id).padStart(2,'0'),65,yy+46);
    ctx.fillStyle='#1f2e49';ctx.font='750 28px -apple-system,BlinkMacSystemFont,sans-serif';drawMeasuredText(ctx,g.shortTitle||g.title,132,yy+45,390);
    ctx.fillStyle=ok?'#087c59':'#2f405e';ctx.font='800 26px -apple-system,BlinkMacSystemFont,sans-serif';drawMeasuredText(ctx,m.text||'－',766,yy+45,220,'right');
    drawDeltaBadge(ctx,d.text,848,yy+14,d.tone,.99);
  });
  ctx.fillStyle='rgba(255,255,255,.89)';ctx.font='600 25px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText('前月末比  ·  ＋作品数 / ±pt / NEW達成',65,1857);
  ctx.textAlign='right';ctx.fillText(`${mi+1}月末時点`,1013,1857);ctx.textAlign='left';
}
function storyRows(mi){return GOALS.map(g=>({g,m:metricForOutput(g,mi),p:previousOutputMetric(g,mi)})).map(x=>({...x,delta:outputDeltaInfo(x.g,mi,x.m)}));}
function storySelections(mi){
  const rows=storyRows(mi),chosen=[];
  const add=r=>{if(r&&!chosen.some(x=>x.g.id===r.g.id)&&chosen.length<7)chosen.push(r);};
  const fresh=rows.filter(r=>r.delta.text==='NEW達成');fresh.forEach(add);
  rows.filter(r=>r.delta.changed&&r.delta.tone==='good'&&!['habit','status'].includes(r.g.kind))
    .sort((a,b)=>(b.m.pct||0)-(a.m.pct||0)).forEach(add);
  rows.filter(r=>!goalAchieved(r.g,r.m,mi)&&!['habit','status','range'].includes(r.g.kind))
    .sort((a,b)=>(b.m.pct||0)-(a.m.pct||0)).forEach(add);
  rows.filter(r=>!goalAchieved(r.g,r.m,mi)&&r.g.kind==='habit').forEach(add);
  rows.forEach(add);
  return chosen;
}
// Square SNS graphic: self-contained 1080x1080 visual to place above
// Instagram's native, horizontally written Story caption. No photo is embedded.
// Never read the live goals here: always use the selected month cutoff metrics.
function renderStorySquare(){
  const mi=+document.getElementById('summaryMonth').value;
  const ctx=setStoryCanvas(1080,1080);
  const W=1080,H=1080,rows=storyRows(mi);
  const bg=ctx.createLinearGradient(0,0,W,H);
  bg.addColorStop(0,'#2161c2');bg.addColorStop(.56,'#287bd1');bg.addColorStop(1,'#135bba');
  ctx.fillStyle=bg;ctx.fillRect(0,0,W,H);
  ctx.fillStyle='rgba(255,255,255,.05)';ctx.beginPath();ctx.arc(990,10,260,0,Math.PI*2);ctx.fill();
  ctx.fillStyle='rgba(255,255,255,.06)';ctx.beginPath();ctx.arc(90,1075,230,0,Math.PI*2);ctx.fill();
  // Header uses large type, while table labels are kept short only in this image.
  ctx.fillStyle='#fff';ctx.textAlign='left';ctx.font='900 51px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
  drawMeasuredText(ctx,`${mi+1}月末の進捗`,33,71,680);
  ctx.font='800 22px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
  ctx.fillStyle='rgba(255,255,255,.86)';ctx.fillText(`${YEAR} GOALS  /  MONTHLY PROGRESS`,36,108);
  ctx.fillStyle='rgba(255,255,255,.97)';rounded(ctx,793,26,253,88,27);ctx.fill();
  ctx.fillStyle='#20417e';ctx.font='900 54px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
  drawMeasuredText(ctx,`${outputAchievedCount(mi)} / ${GOALS.length}`,822,83,194);
  ctx.font='850 16px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';ctx.textAlign='right';ctx.fillText('CLEAR',1023,102);ctx.textAlign='left';

  // 20-goal ledger on the left; 20 lines always fit in a square.
  ctx.fillStyle='#f4f8ff';rounded(ctx,19,143,653,864,25);ctx.fill();
  const startY=161,rowH=39.5;
  rows.forEach(({g,m,delta},i)=>{
    const y=startY+i*41.1;
    ctx.fillStyle=i%2===0?'#fff':'#f9fbff';rounded(ctx,29,y,633,rowH,9);ctx.fill();
    ctx.fillStyle=i%2===0?'#e7eefa':'#e0e8f6';ctx.fillRect(35,y+rowH-1,618,.65);
    ctx.fillStyle=goalAchieved(g,m,mi)?'#14845f':'#3266a6';
    ctx.font='900 21px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';ctx.fillText(String(g.id).padStart(2,'0'),41,y+27);
    ctx.fillStyle='#21304a';ctx.font='800 22px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
    drawMeasuredText(ctx,g.shortTitle||g.title,88,y+27,238);
    ctx.fillStyle=goalAchieved(g,m,mi)?'#087c59':'#253650';ctx.font='850 20px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
    drawMeasuredText(ctx,m.text||'－',508,y+27,170,'right');
    drawDeltaBadge(ctx,delta.text,527,y+7,delta.tone,.87);
  });

  // Right: clear count, three habits, and up to four factual month-over-month advances.
  const x=686,w=374;
  ctx.fillStyle='#fff';rounded(ctx,x,143,w,210,24);ctx.fill();
  ctx.fillStyle='#315a95';ctx.font='850 25px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';ctx.fillText('今月のサマリー',x+26,188);
  ctx.fillStyle='#173b79';ctx.textAlign='center';ctx.font='900 89px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
  ctx.fillText(`${outputAchievedCount(mi)} / ${GOALS.length}`,x+w/2,293);
  ctx.fillStyle='#4877ba';ctx.font='900 22px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';ctx.fillText('C L E A R',x+w/2,327);ctx.textAlign='left';

  ctx.fillStyle='#fff';rounded(ctx,x,369,w,239,24);ctx.fill();
  ctx.fillStyle='#2b568f';ctx.font='850 24px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';ctx.fillText('習慣  (年間進捗)',x+22,408);
  const habitGoals=Object.entries(DAILY).map(([key,v])=>({label:v.label||key,goal:GOALS.find(g=>g.kind==='habit'&&g.habit===key)})).filter(x=>x.goal).slice(0,3);
  habitGoals.forEach(({label,goal},i)=>{
    const m=metricForOutput(goal,mi),d=outputDeltaInfo(goal,mi,m),yy=453+i*53;
    if(i){ctx.fillStyle='#e2eaf5';ctx.fillRect(x+20,yy-32,w-40,1);}
    ctx.fillStyle='#284162';ctx.font='800 20px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
    drawMeasuredText(ctx,label,x+22,yy,150);
    ctx.fillStyle='#173b79';ctx.font='900 23px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
    ctx.textAlign='right';ctx.fillText(`${Math.round(Number(m.current)||0)}%`,x+237,yy);ctx.textAlign='left';
    drawDeltaBadge(ctx,d.text,x+254,yy-26,d.tone,.66);
  });

  ctx.fillStyle='#fff';rounded(ctx,x,624,w,383,24);ctx.fill();
  ctx.fillStyle='#28568d';ctx.font='900 25px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';ctx.fillText('★ 今月の前進',x+22,669);
  // NEW achievements first, then objectively improved metrics. No invented highlights.
  const advance=rows.filter(r=>r.delta.changed&&r.delta.tone==='good'&&!['habit','status','range'].includes(r.g.kind))
    .sort((a,b)=>Number(b.delta.text==='NEW達成')-Number(a.delta.text==='NEW達成')||a.g.id-b.g.id).slice(0,5);
  if(!advance.length){
    ctx.fillStyle='#75849b';ctx.font='650 21px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
    wrapText(ctx,'比較できる今月の前進はまだありません',x+22,735,w-44,30,2);
  }
  advance.forEach(({g,m,delta},i)=>{
    const yy=721+i*56;
    if(i){ctx.fillStyle='#e5ebf4';ctx.fillRect(x+22,yy-24,w-44,1);}
    ctx.fillStyle='#149767';ctx.beginPath();ctx.arc(x+35,yy-6,7,0,Math.PI*2);ctx.fill();
    ctx.fillStyle='#263c5b';ctx.font='800 20px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
    drawMeasuredText(ctx,g.shortTitle||g.title,x+54,yy,175);
    ctx.fillStyle=delta.tone==='good'?'#08774f':'#304765';ctx.font='850 19px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
    drawMeasuredText(ctx,delta.text,x+w-24,yy,117,'right');
  });
  ctx.fillStyle='rgba(255,255,255,.85)';ctx.font='700 18px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif';
  ctx.fillText('前月末比  ·  作品数 / ±pt / NEW達成',30,1041);
  ctx.textAlign='right';ctx.fillText(`${YEAR}.${String(mi+1).padStart(2,'0')} 月末時点`,1050,1041);ctx.textAlign='left';
}

function renderStoryCompact(){
  const mi=+document.getElementById('summaryMonth').value,rows=storySelections(mi),w=1020;
  const hasHabits=Object.keys(DAILY).length>0;
  const h=208+rows.length*101+(hasHabits?122:0)+32;
  const ctx=setStoryCanvas(w,h);
  ctx.clearRect(0,0,w,h); // Truly transparent outside the cards
  ctx.fillStyle='rgba(255,255,255,.98)';rounded(ctx,9,9,w-18,162,34);ctx.fill();
  ctx.fillStyle='#263a67';ctx.font='900 44px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${mi+1}月までの進捗`,40,75);
  ctx.fillStyle='#375fec';ctx.font='900 42px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${outputAchievedCount(mi)} / ${GOALS.length} CLEAR`,40,137);
  ctx.textAlign='right';ctx.fillStyle='#8792ae';ctx.font='750 24px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${YEAR} GOALS`,978,136);ctx.textAlign='left';
  rows.forEach((r,i)=>{
    const yy=187+i*101;
    ctx.fillStyle='rgba(255,255,255,.98)';rounded(ctx,9,yy,w-18,91,19);ctx.fill();
    ctx.fillStyle='#315eea';ctx.font='900 27px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(String(r.g.id).padStart(2,'0'),29,yy+54);
    ctx.fillStyle='#1b2b46';ctx.font='800 35px -apple-system,BlinkMacSystemFont,sans-serif';drawMeasuredText(ctx,r.g.shortTitle||r.g.title,94,yy+57,455);
    ctx.fillStyle='#223b64';ctx.font='900 30px -apple-system,BlinkMacSystemFont,sans-serif';drawMeasuredText(ctx,r.m.text||'－',830,yy+56,250,'right');
    drawDeltaBadge(ctx,r.delta.text,842,yy+24,r.delta.tone,.97);
  });
  if(hasHabits){
    const yy=190+rows.length*101;
    ctx.fillStyle='rgba(255,255,255,.98)';rounded(ctx,9,yy,w-18,107,23);ctx.fill();
    ctx.fillStyle='#263a67';ctx.font='850 26px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText('習慣  年間率',33,yy+38);
    const hs=Object.entries(DAILY).map(([key,x])=>({x,g:GOALS.find(g=>g.kind==='habit'&&g.habit===key)}));
    hs.forEach(({x,g},i)=>{
      if(!g)return;const m=metricForOutput(g,mi),d=outputDeltaInfo(g,mi,m),xx=285+i*239;
      ctx.font='800 27px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillStyle='#253553';ctx.fillText(`${x.emoji||'✓'} ${Number.isFinite(+m.current)?Math.round(+m.current):'-'}%`,xx,yy+51);
      ctx.font='700 20px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillStyle=d.tone==='good'?'#08734c':d.tone==='bad'?'#b3414f':'#7a8294';ctx.fillText(d.changed?d.text:'',xx+23,yy+83);
    });
  }
}
function renderStoryHighlight(){
  const ctx=setStoryCanvas(),mi=+document.getElementById('summaryMonth').value;
  const grad=ctx.createLinearGradient(0,0,1080,1920);grad.addColorStop(0,'#315eea');grad.addColorStop(.65,'#536aa4');grad.addColorStop(1,'#364a50');ctx.fillStyle=grad;ctx.fillRect(0,0,1080,1920);
  if(storyImage){cover(ctx,storyImage,0,0,1080,620);const shade=ctx.createLinearGradient(0,100,0,660);shade.addColorStop(0,'rgba(8,18,48,.08)');shade.addColorStop(1,'rgba(8,18,48,.76)');ctx.fillStyle=shade;ctx.fillRect(0,0,1080,660);}
  ctx.fillStyle='rgba(255,255,255,.97)';rounded(ctx,55,60,970,210,35);ctx.fill();ctx.fillStyle='#26395e';ctx.textAlign='center';ctx.font='900 65px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${mi+1}月までの進捗`,540,145);ctx.fillStyle='#315eea';ctx.font='900 51px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${outputAchievedCount(mi)} / ${GOALS.length} CLEAR`,540,222);ctx.textAlign='left';
  const rows=storyRows(mi),newly=rows.filter(r=>r.delta.text==='NEW達成').slice(0,2);
  const advances=rows.filter(r=>r.delta.changed&&r.delta.tone==='good'&&r.delta.text!=='NEW達成'&&!['habit','status'].includes(r.g.kind)).slice(0,storyImage?2:3);
  const showcased=new Set([...newly,...advances].map(r=>r.g.id));
  const near=rows.filter(r=>!showcased.has(r.g.id)&&!goalAchieved(r.g,r.m,mi)&&!['habit','status','range'].includes(r.g.kind)&&(r.m.pct||0)>=50).sort((a,b)=>(b.m.pct||0)-(a.m.pct||0)).slice(0,storyImage?1:3);
  let y=storyImage?620:315;
  function panel(title,items,accent){
    if(!items.length)return;const ph=100+items.length*96;
    ctx.fillStyle='rgba(255,255,255,.97)';rounded(ctx,55,y,970,ph,26);ctx.fill();ctx.fillStyle=accent;ctx.font='900 34px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(title,85,y+50);
    items.forEach((r,i)=>{const ty=y+116+i*95;
      ctx.fillStyle='#22334f';ctx.font='850 30px -apple-system,BlinkMacSystemFont,sans-serif';drawMeasuredText(ctx,r.g.shortTitle||r.g.title,85,ty,410);
      ctx.textAlign='right';ctx.fillStyle='#22334f';drawMeasuredText(ctx,r.m.text,825,ty,265,'right');ctx.textAlign='left';
      drawDeltaBadge(ctx,r.delta.text,852,ty-31,r.delta.tone,1.05);
    });y+=ph+22;
  }
  panel('🎊 新たに達成',newly,'#16885f');
  panel('📈 今月の前進',advances,'#315eea');
  panel('🔥 あと少し',near.slice(0,y>1100?2:3),'#ab701b');
  const habits=Object.entries(DAILY).map(([key,x])=>({x,a:monthHabitAggregate(key,mi)}));
  if(y+245<1870){
    ctx.fillStyle='rgba(255,255,255,.97)';rounded(ctx,55,y,970,242,25);ctx.fill();ctx.fillStyle='#315eea';ctx.font='900 32px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText('今月の習慣',87,y+50);
    habits.forEach(({x,a},i)=>{const yy=y+104+i*49;ctx.font='800 29px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillStyle='#253453';ctx.fillText(`${x.emoji||'✓'} ${x.label}`,87,yy);ctx.textAlign='right';ctx.fillText(`${a.success}/${a.total||0}  ${a.total?Math.round(a.rate):0}%`,989,yy);ctx.textAlign='left';});y+=264;
  }
  const memo=state.monthMemos[mi]||state.snapshots?.[snapshotKey(mi)]?.memo;
  if(memo&&y+114<1805){ctx.fillStyle='rgba(12,22,50,.8)';rounded(ctx,55,y,970,108,25);ctx.fill();ctx.fillStyle='#fff';ctx.font='700 25px -apple-system,BlinkMacSystemFont,sans-serif';wrapText(ctx,memo,87,y+45,900,33,2);}
  ctx.textAlign='center';ctx.fillStyle='#fff';ctx.font='750 25px -apple-system,BlinkMacSystemFont,sans-serif';ctx.fillText(`${YEAR} GOALS · ${mi+1}月末まで`,540,1882);ctx.textAlign='left';
}
function pngFileForStory(){
  renderStory();const canvas=document.getElementById('storyCanvas');
  // Synchronous conversion is intentional: Safari requires a direct tap to show the share sheet.
  const data=canvas.toDataURL('image/png');const raw=atob(data.split(',')[1]),bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  const month=String(+document.getElementById('summaryMonth').value+1).padStart(2,'0');
  return new File([bytes],`2026-goals-${YEAR}-${month}-${storyMode}.png`,{type:'image/png'});
}
let pngPreviewUrl=null;
function openPngPreview(file){
  if(pngPreviewUrl){URL.revokeObjectURL(pngPreviewUrl);pngPreviewUrl=null;}
  pngPreviewUrl=URL.createObjectURL(file);
  openSheet(`<div class="sheet-title"><div><h2>PNG画像を保存</h2><span class="badge">${esc(file.name)}</span></div><button class="sheet-close" data-close>×</button></div><div class="install-note">画像を長押しして「写真に保存」などを選んでください。うまくいかない場合は下の「ファイルとして開く」もお試しください。</div><div style="background:repeating-conic-gradient(#edf1f8 0% 25%,#ffffff 0% 50%) 50%/30px 30px;padding:10px;border-radius:18px;margin:10px 0"><img src="${pngPreviewUrl}" alt="出力した進捗画像" style="width:100%;max-height:50vh;object-fit:contain;display:block"></div><div class="actions"><a class="primary blue" style="display:block;text-align:center;text-decoration:none" href="${pngPreviewUrl}" download="${esc(file.name)}">ファイルとして開く・保存</a></div>`);
}
async function exportStory(action='save'){
  let file;
  try{file=pngFileForStory();}catch(err){toast('PNG生成に失敗しました。写真を外して再試行してください');return;}
  if(action==='preview'){openPngPreview(file);return;}
  try{
    if(navigator.share&&(!navigator.canShare||navigator.canShare({files:[file]}))){
      await navigator.share({files:[file],title:'2026 GOALS'});
      return; // Actual save destination is selected by the user in the iOS share sheet.
    }
  }catch(err){if(err?.name==='AbortError')return;}
  openPngPreview(file);
}
function rounded(ctx,x,y,w,h,r){ctx.beginPath();ctx.roundRect(x,y,w,h,r);}
function cover(ctx,img,x,y,w,h){const ir=img.width/img.height,br=w/h;let sw,sh,sx,sy;if(ir>br){sh=img.height;sw=sh*br;sx=(img.width-sw)/2;sy=0;}else{sw=img.width;sh=sw/br;sx=0;sy=(img.height-sh)/2;}ctx.drawImage(img,sx,sy,sw,sh,x,y,w,h);}
function shortText(s,n){return [...String(s)].length>n?[...String(s)].slice(0,n-1).join('')+'…':String(s);}
function wrapText(ctx,text,x,y,maxWidth,lineHeight,maxLines){let line='',lines=[];for(const ch of [...text]){const test=line+ch;if(ctx.measureText(test).width>maxWidth&&line){lines.push(line);line=ch;}else line=test;}if(line)lines.push(line);lines.slice(0,maxLines).forEach((l,i)=>ctx.fillText(l,x,y+i*lineHeight));}

// ---------- Settings / sheets ----------
function openSettings(){
  const standalone=window.matchMedia('(display-mode: standalone)').matches||window.navigator.standalone;
  const bs=backupStatusText(),legacy=!!getLegacyV2()&&!settings.legacyV2Migrated;
  openSheet(`<div class="sheet-title"><div><h2>設定・データ</h2><span class="badge">v${APP_VERSION}</span></div><button class="sheet-close" data-close>×</button></div><div class="install-note">${standalone?'ホーム画面PWAとして起動中です。記録ログはこのPWAのIndexedDBに保存されています。':'本番利用は通常SafariでGitHub Pagesを開き、「共有 → ホーム画面に追加」してから始めてください。'}</div><div class="section-head"><div><h2>バックアップ</h2><p>JSONをiCloud Driveへ保存。30日で通知、60日で強めに通知。</p></div></div><div class="card"><div class="backup-meta"><b class="${bs.level==='good'?'status-good':bs.level==='warn'?'status-warn':'status-danger'}">${esc(bs.title)}</b><small>${esc(bs.detail)}</small></div><div class="actions"><button class="secondary" id="exportBtn">バックアップ保存</button><button class="secondary" id="restoreBtn">バックアップ復元</button></div></div><div class="section-head"><div><h2>アプリ更新</h2><p>新しいバージョンがあるか確認します。</p></div></div><div class="card"><button class="primary" id="checkUpdateBtn">更新を確認</button><details class="maintenance"><summary>詳細・メンテナンス情報</summary><div class="small-text">アプリ v${APP_VERSION} / DB v${DB_VERSION}<br>GitHub Pages更新後も、このPWA内の記録データは維持されます。</div></details></div>${legacy?'<div class="section-head"><div><h2>v0.2移行</h2></div></div><div class="card"><button class="primary" id="migrateV2Btn">v0.2の追加ログをIndexedDBへ移行</button><p class="small-text">同じPWA内に残っている旧Local Storageの日次・イベント・月次メモを追加します。</p></div>':''}<div class="section-head"><div><h2>個人設定の更新</h2><p>PRIVATEパッチなら日次・イベントログを残したまま目標設定を更新。</p></div></div><div class="card"><button class="primary blue" id="patchBtn">設定パッチJSONを読み込む</button></div><div class="section-head"><div><h2>初期データ / リセット</h2></div></div><div class="card"><button class="primary" id="seedBtn">初期データJSONを読み直す</button><p class="small-text">初期データの読み直しは現在データを置き換えます。通常のアップデートでは設定パッチを使ってください。</p><button class="primary" style="background:#b84450" id="resetBtn">このiPhone内のデータを消去</button></div>`);
  document.getElementById('exportBtn').onclick=()=>saveBackupFile();document.getElementById('restoreBtn').onclick=()=>document.getElementById('restoreFile').click();document.getElementById('checkUpdateBtn').onclick=checkForUpdate;document.getElementById('patchBtn').onclick=()=>document.getElementById('patchFile').click();document.getElementById('seedBtn').onclick=()=>document.getElementById('setupFile').click();if(document.getElementById('migrateV2Btn'))document.getElementById('migrateV2Btn').onclick=migrateLegacyV2;
  document.getElementById('resetBtn').onclick=async()=>{if(confirm('このiPhone内の2026 GOALSデータをすべて消しますか？\nバックアップがない場合は元に戻せません。')){await wipeDatabase();settings.lastBackupAt=null;settings.lastBackupFile=null;saveSettings();closeSheet();document.getElementById('setupOverlay').classList.add('open');}};
}
function openSheet(html){document.getElementById('sheetContent').innerHTML=html;document.getElementById('sheetBackdrop').classList.add('open');document.querySelectorAll('[data-close]').forEach(b=>b.onclick=closeSheet);}
function closeSheet(){document.getElementById('sheetBackdrop').classList.remove('open');}
function toast(s){const e=document.getElementById('toast');e.textContent=s;e.classList.add('show');clearTimeout(window.__toast);window.__toast=setTimeout(()=>e.classList.remove('show'),1800);}
function switchView(v){if(!hasConfig())return;document.querySelectorAll('.view').forEach(x=>x.classList.remove('active'));document.getElementById(`${v}View`).classList.add('active');document.querySelectorAll('.nav-btn[data-view]').forEach(x=>x.classList.toggle('active',x.dataset.view===v));settings.lastView=v;saveSettings();if(v==='calendar')renderCalendar();if(v==='monthly')renderMonthly();window.scrollTo({top:0,behavior:'smooth'});}

// ---------- Service Worker updates ----------
function showUpdateBanner(worker,version=null){waitingWorker=worker||waitingWorker;const b=document.getElementById('updateBanner');b.hidden=false;document.getElementById('updateVersionText').textContent=version?`v${APP_VERSION} → v${version}。個人データはiPhone内に残ります。念のためバックアップ後の更新がおすすめです。`:'個人データはiPhone内に残ります。念のためバックアップ後の更新がおすすめです。';}
function hideUpdateBanner(){document.getElementById('updateBanner').hidden=true;}
function workerVersion(worker){return new Promise(resolve=>{if(!worker){resolve(null);return;}const ch=new MessageChannel(),timer=setTimeout(()=>resolve(null),700);ch.port1.onmessage=e=>{clearTimeout(timer);resolve(e.data?.version||null);};try{worker.postMessage({type:'GET_VERSION'},[ch.port2]);}catch(e){clearTimeout(timer);resolve(null);}});}
async function maybeShowUpdateBanner(worker){const version=await workerVersion(worker);if(version&&version!==APP_VERSION){showUpdateBanner(worker,version);return true;}if(version===APP_VERSION)hideUpdateBanner();return false;}
function applyWaitingUpdate(){if(waitingWorker)waitingWorker.postMessage({type:'SKIP_WAITING'});else if(swRegistration?.waiting)swRegistration.waiting.postMessage({type:'SKIP_WAITING'});}
async function backupThenUpdate(){const ok=await saveBackupFile({forUpdate:true});if(ok)applyWaitingUpdate();}
async function checkForUpdate(){if(!swRegistration){toast('Service Worker未起動です');return;}try{toast('更新を確認中…');await swRegistration.update();if(swRegistration.waiting){const shown=await maybeShowUpdateBanner(swRegistration.waiting);if(shown)closeSheet();else toast('更新確認が完了しました');}else toast('更新確認が完了しました');}catch(e){console.error(e);toast('更新確認に失敗しました');}}
async function setupServiceWorker(){
  if(!('serviceWorker' in navigator)||!location.protocol.startsWith('http'))return;
  try{
    swRegistration=await navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'});
    if(swRegistration.waiting)await maybeShowUpdateBanner(swRegistration.waiting);
    swRegistration.addEventListener('updatefound',()=>{const w=swRegistration.installing;if(!w)return;w.addEventListener('statechange',()=>{if(w.state==='installed'&&navigator.serviceWorker.controller)maybeShowUpdateBanner(w);});});
    navigator.serviceWorker.addEventListener('controllerchange',()=>{if(controllerReloading)return;controllerReloading=true;location.reload();});
    document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')swRegistration.update().catch(()=>{});});
  }catch(e){console.error('SW',e);}
}

// Explicitly choose a 2026 date before recording changes in archive mode.
function openPastDateCalendar(){closeSheet();switchView('calendar');toast('過去日の修正・追記はカレンダーから日付を選んでください');}

// ---------- Bindings ----------
function bindUi(){
  document.querySelectorAll('.nav-btn[data-view]').forEach(b=>b.onclick=()=>switchView(b.dataset.view));document.querySelectorAll('[data-go]').forEach(b=>b.onclick=()=>switchView(b.dataset.go));
  document.getElementById('navAdd').onclick=()=>isArchivedYear()?openPastDateCalendar():openAddChooser(isoLocal(nowForYear()));document.getElementById('todayAddBtn').onclick=()=>isArchivedYear()?openPastDateCalendar():openAddChooser(isoLocal(nowForYear()));
  document.getElementById('settingsBtn').onclick=openSettings;document.getElementById('sheetBackdrop').onclick=e=>{if(e.target===document.getElementById('sheetBackdrop'))closeSheet();};
  document.getElementById('prevMonth').onclick=()=>{if(calCursor.getMonth()===0)return;calCursor=new Date(YEAR,calCursor.getMonth()-1,1);renderCalendar();};document.getElementById('nextMonth').onclick=()=>{if(calCursor.getMonth()===11)return;calCursor=new Date(YEAR,calCursor.getMonth()+1,1);renderCalendar();};document.getElementById('thisMonthBtn').onclick=()=>{const n=nowForYear();calCursor=new Date(YEAR,n.getMonth(),1);selectedDate=isoLocal(n);renderCalendar();};
  document.getElementById('summaryMonth').onchange=renderMonthly;document.getElementById('summaryMonth').oninput=renderMonthly;document.getElementById('prevSummaryMonth').onclick=()=>{const s=document.getElementById('summaryMonth');s.value=Math.max(0,+s.value-1);renderMonthly();};document.getElementById('nextSummaryMonth').onclick=()=>{const s=document.getElementById('summaryMonth');s.value=Math.min(11,+s.value+1);renderMonthly();};
  document.getElementById('saveMemoBtn').onclick=async()=>{const mi=+document.getElementById('summaryMonth').value;state.monthMemos[mi]=document.getElementById('monthMemo').value;await saveState('月次メモを保存しました');renderMonthly();};
  document.getElementById('snapshotBtn').onclick=async()=>{const mi=+document.getElementById('summaryMonth').value;if(state.snapshots?.[snapshotKey(mi)]&&!confirm(`${mi+1}月末（${monthEndIso(mi)}）時点の記録だけで再計算・上書きしますか？\n10月以降など、選択月より後の実績は含めません。`))return;await captureSnapshot(mi);};
  document.getElementById('copyMonthlyBtn').onclick=async()=>{const text=monthlyText();try{await navigator.clipboard.writeText(text);toast('月次テキストをコピーしました');}catch(e){prompt('コピーしてください',text);}};
  document.getElementById('openTextBtn').onclick=()=>{const text=monthlyText();openSheet(`<div class="sheet-title"><div><h2>出力テキスト全文</h2><span class="badge">コピー可</span></div><button class="sheet-close" data-close>×</button></div><textarea class="output-preview" style="min-height:62vh" readonly>${esc(text)}</textarea><button class="primary blue" id="copyFullTextBtn">全文をコピー</button>`);document.getElementById('copyFullTextBtn').onclick=async()=>{try{await navigator.clipboard.writeText(text);toast('全文をコピーしました');}catch(e){prompt('コピーしてください',text);}};};
  document.getElementById('markPublishedBtn').onclick=async()=>{if(isArchivedYear())return toast('2026年の公表実績は確定済みです');const mi=+document.getElementById('summaryMonth').value,t=EVENT_TYPES.publish;if(!t)return;const title=`${mi+1}月まで進捗を公表`;const exists=state.events.some(e=>e.type==='publish'&&e.title===title);if(exists){toast('この月は公表済みです');return;}state.events.push({id:uuid(),type:'publish',goalId:t.goalId,date:isoLocal(nowForYear()),title,createdAt:new Date().toISOString()});await saveState(`${mi+1}月分を公表済みにしました`);renderAll();};
  document.querySelectorAll('[data-story-mode]').forEach(b=>b.onclick=()=>{storyMode=b.dataset.storyMode;document.querySelectorAll('[data-story-mode]').forEach(x=>x.classList.toggle('active',x===b));const hint=document.getElementById('storyModeHint');if(hint)hint.textContent=storyMode==='square'?'正方形1080×1080。ストーリーの上側に貼って、下側にInstagramの横書きコメントを入れられます。':storyMode==='compact'?'背景透過。自分の写真に進捗カードを重ねるレイアウトです。':'縦長1080×1920。画像1枚として投稿するレイアウトです。';renderStory();});
  document.getElementById('refreshStoryBtn').onclick=renderStory;document.getElementById('storyPhoto').onchange=e=>{const f=e.target.files[0];if(!f)return;const r=new FileReader();r.onload=()=>{const img=new Image();img.onload=()=>{storyImage=img;renderStory();};img.src=r.result;};r.readAsDataURL(f);};
  document.getElementById('downloadStoryBtn').onclick=()=>exportStory('save');
  document.getElementById('shareStoryBtn').onclick=()=>exportStory('share');
  document.getElementById('previewPngBtn').onclick=()=>exportStory('preview');
  document.getElementById('setupImportBtn').onclick=()=>document.getElementById('setupFile').click();document.getElementById('setupRestoreBtn').onclick=()=>document.getElementById('restoreFile').click();
  document.getElementById('setupFile').onchange=async e=>{const f=e.target.files[0];if(f)await handleImportFile(f,{initial:!hasConfig()});e.target.value='';};
  document.getElementById('restoreFile').onchange=async e=>{const f=e.target.files[0];if(f)await handleImportFile(f,{initial:!hasConfig()});e.target.value='';};
  document.getElementById('patchFile').onchange=async e=>{const f=e.target.files[0];if(f)await handleImportFile(f,{initial:false});e.target.value='';};
  document.getElementById('updateLaterBtn').onclick=hideUpdateBanner;document.getElementById('updateBackupBtn').onclick=backupThenUpdate;
}

async function init(){
  bindUi();
  try{db=await openDatabase();state=await loadStateFromDb();}
  catch(e){console.error(e);alert(`IndexedDBを開けませんでした。\n通常Safari / ホーム画面PWAで開いてください。\n${e.message||''}`);return;}
  if(hasConfig()){
    applyConfig();renderAll();document.getElementById('setupOverlay').classList.remove('open');
    const v=settings.lastView||'today';if(['today','calendar','goals','monthly'].includes(v))switchView(v);
    await offerLegacyV2Migration();
  }else document.getElementById('setupOverlay').classList.add('open');
  await setupServiceWorker();
}

init();
