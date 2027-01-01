/* =====================================================================
   포켓몬 빌리지 — 실시간 플레이어 동기화 (Firebase Firestore + Auth)
   ---------------------------------------------------------------------
   · 게임의 localStorage 저장 흐름은 그대로 두고, 저장될 때마다 요약을
     players/{uid} 문서에 조용히 올린다 (3초 debounce · 탭 숨김 시 즉시 flush).
   · players/{uid}/commands 의 대기(pending) 명령을 실시간으로 받아 실행하고
     status 를 applied 로 바꾼다.
   · v50s: 공용 선물함 global_gifts/{giftId} 를 로그인 준비 완료 시·포그라운드 복귀 시(60초 스로틀)에
     조회해 active !== false 이고 만료되지 않은 선물을 gift_mail 명령으로 게임에 전달한다.
     이미 받은 선물은 app.js 의 pendingGifts·claimedGifts(giftId) 중복 방지로 건너뛰고,
     뒤늦게 시작한 신규 플레이어도 자동으로 받는다. 규칙 미적용(permission-denied)·네트워크 오류는
     조용히 무시한다(기존 commands 흐름은 그대로 정상 동작).
   · Firebase 가 아직 설정되지 않았거나, 오프라인·네트워크 오류·SDK 로드 실패일 때는
     아무것도 하지 않고 조용히 게임만 정상 동작하도록 폴백한다.
   · 게임 화면에는 어떤 버튼·힌트·로그도 표시하지 않는다.
   ===================================================================== */
(function(){
'use strict';

var firebaseConfig = {
  apiKey: "AIzaSyD5SUg57g8NSM-P8BBNZt-41v-9luC8jis",
  authDomain: "pokemon-village-e07ee.firebaseapp.com",
  projectId: "pokemon-village-e07ee",
  storageBucket: "pokemon-village-e07ee.firebasestorage.app",
  messagingSenderId: "658165676577",
  appId: "1:658165676577:web:5d9529456ce8885aaa0160"
};

var SDK_VERSION = '11.10.0';
var CDN_BASE = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';
var SYNC_DEBOUNCE_MS = 3000;          // 저장 후 문서 반영까지 3초 대기
var MAX_SNAPSHOT_CHARS = 700000;      // Firestore 1MiB 문서 한도 보호 (전체 세이브 JSON 문자열)

var app = null, auth = null, db = null, FA = null, FS = null;
var uid = null;
var ready = false;
var booting = false;
var lastDetail = null;                // { snapshot, summary } 최신 게임 상태
var debounceTimer = null;
var flushing = false, dirty = false;
var watchedUid = null, cmdUnsub = null;
var pending = new Map();              // commandId -> command data (status pending)
var inFlight = new Set();
var executed = new Set();             // 이미 실행한 명령 id (중복 실행 방지)

/* v50s: 공용 선물함(global_gifts) — 뒤늦게 시작한 신규 유저도 자동 수령 */
var GLOBAL_GIFTS_COLLECTION = 'global_gifts';
var GLOBAL_GIFTS_THROTTLE_MS = 60000;  // 포그라운드 복귀 시 재조회 최소 간격
var globalGiftsLastAt = 0;             // 마지막 조회 시각
var globalGiftsLoading = false;
var globalGiftDone = new Set();       // 이번 세션에서 게임에 전달(또는 중복·무효) 처리한 giftId
var globalGiftDeferred = [];           // 인트로 진행 중·게임 준비 전으로 보류된 선물
var globalGiftRetryTimer = null;
var globalGiftRetryCount = 0;
var globalGiftFlushing = false;

function isOnline(){
  try{ return navigator.onLine !== false; }catch(e){ return true; }
}
function deviceKind(){
  try{
    var ua = navigator.userAgent || '';
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/iPhone|iPod/i.test(ua)) return 'iPhone';
    if (/Android/i.test(ua)) return 'Android';
    if (/Windows|Macintosh|Linux|CrOS/i.test(ua)) return 'PC';
    return '기타';
  }catch(e){ return '기타'; }
}

function onGameSave(ev){
  var d = ev && ev.detail;
  if (!d || typeof d.snapshot !== 'string') return;
  lastDetail = d;
  if (ready && uid){
    scheduleSync();
    if (pending.size) processPending();   // 인트로 중 보류됐던 명령 재시도
    if (globalGiftDeferred.length){ globalGiftRetryCount = 0; flushGlobalGiftDeferred(); }   // 인트로 종료·저장 시 보류 선물 전달
  }
}

function scheduleSync(){
  if (!ready || !uid || !lastDetail) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(function(){ debounceTimer = null; flush(); }, SYNC_DEBOUNCE_MS);
}

function buildDoc(detail){
  var s = detail.summary || {};
  var out = {
    uid: uid,
    name: (typeof s.name === 'string' && s.name) ? s.name : '트레이너',
    gender: (typeof s.gender === 'string') ? s.gender : '',
    coins: Math.max(0, Math.round(Number(s.coins) || 0)),
    partnerId: (s.partnerId != null) ? s.partnerId : null,
    partnerName: (typeof s.partnerName === 'string') ? s.partnerName : '',
    dexCount: Math.max(0, Math.round(Number(s.dexCount) || 0)),
    shinyDexCount: Math.max(0, Math.round(Number(s.shinyDexCount) || 0)),
    badgeCount: Math.max(0, Math.round(Number(s.badgeCount) || 0)),
    badgeScore: Math.max(0, Math.round(Number(s.badgeScore) || 0)),
    missionsDoneCount: Math.max(0, Math.round(Number(s.missionsDoneCount) || 0)),
    missionsTodoCount: Math.max(0, Math.round(Number(s.missionsTodoCount) || 0)),
    totalClicks: Math.max(0, Math.round(Number(s.totalClicks) || 0)),
    mode: (s.mode === 'adult') ? 'adult' : 'kid',
    updatedAt: FS.serverTimestamp(),
    userAgent: deviceKind()
  };
  if (typeof detail.snapshot === 'string' && detail.snapshot.length <= MAX_SNAPSHOT_CHARS){
    out.saveSnapshot = detail.snapshot;
  }
  return out;
}

async function flush(){
  if (!ready || !uid || !lastDetail) return;
  if (flushing){ dirty = true; return; }
  flushing = true;
  dirty = false;
  var ref = FS.doc(db, 'players', uid);
  var payload;
  try{ payload = buildDoc(lastDetail); }catch(e){ flushing = false; return; }
  try{
    await FS.setDoc(ref, payload);
  }catch(e){
    /* 권한·오프라인·미설정 등 어떤 이유로든 조용히 무시 — 게임은 계속 진행 */
  }
  flushing = false;
  if (dirty){ dirty = false; flush(); }
}

/* ── 원격 명령 수신 ───────────────────────────────────────────── */
/* 명령은 type/params 를 그대로 게임에 전달한다(화이트리스트 없음).
   지원 type: addCoins · setCoins · setPartnerAff · unlockDexAll · unlockDexCount · resetDex ·
   maxAllAffinity · unlockNextBadge · claimAllBadges · resetBadges · revokeBadge · giveEgg · spawnPokemon ·
   completeAllMissions · finishHunts · resetSave · restoreSave · unlock_custom_mon · remove_custom_mon */
function runGameCommand(command){
  return new Promise(function(resolve){
    var done = false;
    var finish = function(r){ if (!done){ done = true; resolve(r); } };
    try{
      document.dispatchEvent(new CustomEvent('pkmn:command', {
        detail: { command: command, respond: finish }
      }));
      setTimeout(function(){ finish({ ok:false, deferred:true }); }, 1200);
    }catch(e){
      finish({ ok:false, deferred:true });
    }
  });
}
async function processCommand(id, data){
  if (inFlight.has(id)) return;
  inFlight.add(id);
  var result;
  if (executed.has(id)){
    result = { ok:true, already:true };
  } else {
    result = await runGameCommand(data);
    // v37: 구버전 캐시의 app.js 는 모르는 명령(revokeBadge 등)에 { ok:false, message:'알 수 없는 명령이에요' }를 돌려준다.
    //      이런 경우 'applied'(적용 완료)로 덮으면 영영 반영되지 않으므로 deferred 와 같이 다음 저장 때 다시 시도한다.
    //      (그 밖의 일반 실패는 그대로 applied 처리해 무한 대기를 막는다)
    var unknownCmd = !!(result && result.ok === false && /알 수 없는 명령/.test(String(result.message || '')));
    if (!result || result.deferred || unknownCmd){ inFlight.delete(id); return; }   // 다음 저장 때 다시 시도
    executed.add(id);
  }
  try{
    // 규칙상 플레이어 앱은 status 필드만 'applied' 로 바꿀 수 있다
    await FS.updateDoc(FS.doc(db, 'players', uid, 'commands', id), { status: 'applied' });
  }catch(e){
    /* 상태 변경 실패 시 다음 저장 이벤트에서 updateDoc 만 다시 시도 (명령 재실행은 막힘) */
  }
  inFlight.delete(id);
}
function processPending(){
  pending.forEach(function(data, id){ processCommand(id, data); });
}
function onCommandsSnapshot(snap){
  try{
    snap.docChanges().forEach(function(ch){
      if (ch.type === 'removed'){ pending.delete(ch.doc.id); return; }
      var d = ch.doc.data() || {};
      if (d.status === 'pending') pending.set(ch.doc.id, d);
      else pending.delete(ch.doc.id);
    });
    processPending();
  }catch(e){}
}

function watchCommands(){
  if (!FS || !db || !uid) return;
  if (cmdUnsub){ try{ cmdUnsub(); }catch(e){} cmdUnsub = null; }
  watchedUid = uid;
  pending = new Map();
  try{
    cmdUnsub = FS.onSnapshot(
      FS.collection(db, 'players', uid, 'commands'),
      onCommandsSnapshot,
      function(){ /* 권한·오프라인 오류는 조용히 무시 */ }
    );
  }catch(e){ /* ignore */ }
}

/* ── v50s: 공용 선물함(global_gifts) 수령 ───────────────────────
   · 로그인/동기화 준비 완료 시 1회, 이후 앱이 포그라운드로 돌아올 때 60초 스로틀 재조회.
   · app.js 의 gift_mail 처리(S.pendingGifts 적재 + S.claimedGifts 중복 방지)를 그대로 탄다.
     app.js 는 IIFE 내부에 있어 applyExternalCommand 가 window 에 노출되지 않으므로,
     기존 원격 명령 경로와 같은 pkmn:command 이벤트(runGameCommand)로 전달한다.
   · Firestore 보안 규칙 미적용(permission-denied)·네트워크 오류는 조용히 무시한다. */
function toMillisSafe(v){
  if (v == null) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (typeof v.toMillis === 'function'){ try{ return v.toMillis(); }catch(e){} }
  if (typeof v.seconds === 'number') return v.seconds * 1000 + Math.floor((Number(v.nanoseconds) || 0) / 1e6);
  if (v instanceof Date) return v.getTime();
  var n = Number(v);
  return isFinite(n) ? n : null;
}
function deliverGlobalGift(gift){
  if (!gift || !gift.giftId) return Promise.resolve(true);
  if (globalGiftDone.has(gift.giftId)) return Promise.resolve(true);
  return runGameCommand({ type: 'gift_mail', params: {
    giftId: gift.giftId, title: gift.title, message: gift.message,
    coins: gift.coins, wood: gift.wood, eggRarity: gift.eggRarity, eggCount: gift.eggCount
  } }).then(function(res){
    if (res && res.ok){ globalGiftDone.add(gift.giftId); return true; }   // 신규 적재 또는 이미 받은 giftId(중복 무시)
    if (res && res.deferred) return false;       // 인트로 진행 중·게임 준비 전 → 나중에 다시
    globalGiftDone.add(gift.giftId);             // 잘못된 선물 값 등 재시도해도 같은 실패 → 조용히 무시
    return true;
  }, function(){
    return false;
  });
}
function enqueueGlobalGiftDeferred(gift){
  if (!gift || !gift.giftId) return;
  for (var i = 0; i < globalGiftDeferred.length; i++){ if (globalGiftDeferred[i].giftId === gift.giftId) return; }
  globalGiftDeferred.push(gift);
}
function isGlobalGiftQueued(giftId){
  for (var i = 0; i < globalGiftDeferred.length; i++){ if (globalGiftDeferred[i].giftId === giftId) return true; }
  return false;
}
function deliverGlobalGiftList(list){
  var i = 0;
  function step(){
    if (i >= list.length) return Promise.resolve();
    var g = list[i++];
    if (!g || !g.giftId || globalGiftDone.has(g.giftId)) return step();
    return deliverGlobalGift(g).then(function(ok){
      if (!ok) enqueueGlobalGiftDeferred(g);
      return step();
    }, function(){
      enqueueGlobalGiftDeferred(g);
      return step();
    });
  }
  return step();
}
function flushGlobalGiftDeferred(){
  if (globalGiftFlushing || !globalGiftDeferred.length) return;
  globalGiftFlushing = true;
  var list = globalGiftDeferred.slice();
  globalGiftDeferred = [];
  deliverGlobalGiftList(list).then(function(){
    globalGiftFlushing = false;
    if (globalGiftDeferred.length) scheduleGlobalGiftRetry();
  }, function(){
    globalGiftFlushing = false;
  });
}
function scheduleGlobalGiftRetry(){
  if (globalGiftRetryTimer) return;
  if (globalGiftRetryCount >= 15) return;        // 2초 간격 최대 30초 — 이후에는 다음 저장·포그라운드 복귀 때 재시도
  globalGiftRetryCount += 1;
  globalGiftRetryTimer = setTimeout(function(){
    globalGiftRetryTimer = null;
    flushGlobalGiftDeferred();
  }, 2000);
}
function pullGlobalGifts(force){
  if (!ready || !uid || !FS || !db) return;
  if (typeof FS.getDocs !== 'function' || typeof FS.collection !== 'function') return;
  if (globalGiftsLoading) return;
  var now = Date.now();
  if (!force && globalGiftsLastAt && (now - globalGiftsLastAt) < GLOBAL_GIFTS_THROTTLE_MS) return;
  globalGiftsLastAt = now;
  globalGiftsLoading = true;
  Promise.resolve().then(function(){
    return FS.getDocs(FS.collection(db, GLOBAL_GIFTS_COLLECTION));
  }).then(function(snap){
    try{
      var docs = [];
      if (snap && typeof snap.forEach === 'function') snap.forEach(function(d){ docs.push(d); });
      else if (snap && snap.docs) docs = snap.docs;
      var nowMs = Date.now();
      var cand = [];
      for (var i = 0; i < docs.length; i++){
        var d = docs[i];
        if (!d || typeof d.data !== 'function') continue;
        var data = d.data() || {};
        if (data.active === false) continue;                       // 종료된 선물
        var exp = toMillisSafe(data.expiresAt);
        if (exp != null && exp <= nowMs) continue;                 // 만료된 선물
        var gid = (typeof data.giftId === 'string' && data.giftId.trim()) ? data.giftId.trim() : String(d.id || '');
        if (!gid) continue;
        cand.push({ idx: i, created: toMillisSafe(data.createdAt) || 0, gift: {
          giftId: gid, title: data.title, message: data.message,
          coins: data.coins, wood: data.wood, eggRarity: data.eggRarity, eggCount: data.eggCount
        } });
      }
      cand.sort(function(a, b){ return (a.created - b.created) || (a.idx - b.idx); });   // 오래된 선물부터
      var fresh = [];
      for (var j = 0; j < cand.length; j++){
        var g = cand[j].gift;
        if (globalGiftDone.has(g.giftId)) continue;
        if (isGlobalGiftQueued(g.giftId)) continue;
        var dup = false;
        for (var k = 0; k < fresh.length; k++){ if (fresh[k].giftId === g.giftId){ dup = true; break; } }
        if (!dup) fresh.push(g);
      }
      if (fresh.length){
        deliverGlobalGiftList(fresh).then(function(){
          if (globalGiftDeferred.length) scheduleGlobalGiftRetry();
        }, function(){});
      }
    }catch(e){ /* 잘못된 문서는 조용히 무시 */ }
  }, function(){ /* permission-denied·네트워크 오류는 조용히 무시 */ }).then(function(){
    globalGiftsLoading = false;
  }, function(){
    globalGiftsLoading = false;
  });
}

/* ── 시작 ─────────────────────────────────────────────────────── */
async function boot(){
  if (booting || ready) return;
  booting = true;
  try{
    if (typeof window === 'undefined') return;
    if (window.__PKV_SYNC_DISABLED__) return;       // 테스트/오프라인 모드용 조용한 스위치
    if (!isOnline()) return;
    var mods = await Promise.all([
      import(CDN_BASE + 'firebase-app.js'),
      import(CDN_BASE + 'firebase-auth.js'),
      import(CDN_BASE + 'firebase-firestore.js')
    ]);
    var appMod = mods[0], authMod = mods[1], fsMod = mods[2];
    app = appMod.initializeApp(firebaseConfig);
    auth = authMod.getAuth(app);
    db = fsMod.getFirestore(app);
    FA = authMod; FS = fsMod;

    var user = auth.currentUser;
    if (!user){
      var cred = await authMod.signInAnonymously(auth);
      user = cred && cred.user;
    }
    if (!user || !user.uid) return;
    uid = user.uid;
    ready = true;
    watchCommands();
    pullGlobalGifts(true);                         // v50s: 공용 선물함 조회(로그인 준비 완료 시 1회)
    // 로드 시점의 게임 상태가 이미 저장돼 있으면 한 번 요청해 받아 온다
    try{ document.dispatchEvent(new CustomEvent('pkmn:sync-request')); }catch(e){}
    scheduleSync();
  }catch(e){
    /* Firebase 미설정·SDK 로드 실패·인증 실패 → 조용히 폴백 (게임은 그대로 동작) */
    ready = false;
  }finally{
    booting = false;
  }
}

/* 게임 저장 이벤트는 모듈 실행 즉시(인증 전이라도) 받아 둔다 */
try{ document.addEventListener('pkmn:save', onGameSave); }catch(e){}
function flushOnHide(){
  // app.js 의 저장 리스너가 먼저 돌 수 있도록 한 틱 뒤에 flush
  setTimeout(function(){ if (ready && uid && lastDetail){ if (debounceTimer){ clearTimeout(debounceTimer); debounceTimer = null; } flush(); } }, 0);
}
try{ document.addEventListener('visibilitychange', function(){
  if (document.hidden){ flushOnHide(); return; }
  // v50s: 앱이 다시 포그라운드로 돌아오면 공용 선물함을 다시 조회(60초 스로틀)하고 보류 선물을 전달
  if (ready){ pullGlobalGifts(false); globalGiftRetryCount = 0; flushGlobalGiftDeferred(); }
}); }catch(e){}
try{ window.addEventListener('pagehide', flushOnHide); }catch(e){}
try{ window.addEventListener('online', function(){ if (!ready) boot(); else { pullGlobalGifts(false); globalGiftRetryCount = 0; flushGlobalGiftDeferred(); } }); }catch(e){}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

})();
