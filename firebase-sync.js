/* =====================================================================
   포켓몬 빌리지 — 실시간 플레이어 동기화 (Firebase Firestore + Auth)
   ---------------------------------------------------------------------
   · 게임의 localStorage 저장 흐름은 그대로 두고, 저장될 때마다 요약을
     players/{uid} 문서에 조용히 올린다 (3초 debounce · 탭 숨김 시 즉시 flush).
   · players/{uid}/commands 의 대기(pending) 명령을 실시간으로 받아 실행하고
     status 를 applied 로 바꾼다.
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
try{ document.addEventListener('visibilitychange', function(){ if (document.hidden) flushOnHide(); }); }catch(e){}
try{ window.addEventListener('pagehide', flushOnHide); }catch(e){}
try{ window.addEventListener('online', function(){ if (!ready) boot(); }); }catch(e){}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

})();
