const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const zlib = require('zlib');
const webpush = require('web-push');
const qrcode = require('qrcode-generator');
const store = require('./store');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 10 * 1024 }); // 비정상적으로 큰 요청 차단

// 예기치 못한 오류로 서버 전체가 내려가지 않도록 기록만 남기고 계속 동작
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

app.use(express.static('public', {
  setHeaders(res, filePath) {
    // 서비스 워커와 매니페스트는 항상 최신본을 확인하게 한다
    if (/(sw\.js|manifest\.webmanifest)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    // 글꼴은 바뀌지 않으니 다시 받지 않게 한다 (전송량 절약)
    if (/\.woff2$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  },
}));

// ===== 관리자 인증 =====
// 비밀번호는 코드에 두지 않고 환경변수로만 받는다. 없으면 관리자 로그인을 막는다.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
// 좌석 QR 에 넣는 비밀 코드의 씨앗. 있으면 QR 을 찍는 인증은 좌석별 코드가 맞아야 한다.
// 값이 바뀌면 인쇄한 QR 을 모두 다시 뽑아야 한다.
const QR_SECRET = process.env.QR_SECRET || '';
if (!QR_SECRET) console.warn('[경고] QR_SECRET 환경변수가 없어 좌석 번호만으로 QR 인증이 됩니다.');
const seatCode = (seatId) => crypto.createHmac('sha256', QR_SECRET).update(seatId).digest('hex').slice(0, 12).toUpperCase();
const validSeatCode = (seatId, code) => typeof code === 'string' && /^[0-9A-F]{12}$/.test(code)
  && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(seatCode(seatId)));
if (!ADMIN_PASSWORD) {
  console.warn('[경고] ADMIN_PASSWORD 환경변수가 없어 관리자 로그인이 비활성화됩니다.');
}
const ADMIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 재연결용 토큰 유효기간 (12시간)

const adminTokens = new Map();   // token -> expiresAt

function sha256(v) {
  return crypto.createHash('sha256').update(String(v)).digest();
}
function passwordMatches(input) {
  if (!ADMIN_PASSWORD || typeof input !== 'string' || input.length > 200) return false;
  return crypto.timingSafeEqual(sha256(input), sha256(ADMIN_PASSWORD));
}
function issueAdminToken() {
  const token = crypto.randomBytes(32).toString('hex');
  adminTokens.set(token, Date.now() + ADMIN_TOKEN_TTL_MS);
  return token;
}
function tokenValid(token) {
  if (typeof token !== 'string') return false;
  const exp = adminTokens.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { adminTokens.delete(token); return false; }
  return true;
}
// 만료된 기록 정리
setInterval(() => {
  const now = Date.now();
  for (const [t, exp] of adminTokens) if (exp < now) adminTokens.delete(t);
}, 10 * 60 * 1000).unref();

// ===== 푸시 알림 (웹 푸시) =====
// VAPID 키가 환경변수에 없으면 서버가 켜질 때 새로 만든다. DB 가 있으면 저장해 두고 계속 같은 키를 쓴다.
let VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
let VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
  ({ publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY } = webpush.generateVAPIDKeys());
  console.log('[안내] VAPID 환경변수가 없어 임시 키를 만들었습니다.');
}
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || process.env.RENDER_EXTERNAL_URL || 'mailto:admin@songwoo-lunch.invalid';
let pushEnabled = true;
function applyVapid() {
  try { webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY); pushEnabled = true; }
  catch (e) { console.error('[경고] VAPID 설정이 올바르지 않아 푸시 알림을 끕니다:', e.message); pushEnabled = false; }
}
applyVapid();
const MAX_PUSH_SUBS = 5;

app.get('/api/push-key', (req, res) => {
  if (!pushEnabled) return res.status(404).json({ error: 'push disabled' });
  res.json({ key: VAPID_PUBLIC_KEY });
});

// ===== NEIS 급식 API =====
const NEIS_KEY = process.env.NEIS_KEY || '';
const OFFICE_CODE = 'J10';
const SCHOOL_CODE = '7530806';

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

// 급식 정보는 접속자마다 부르지 않고 저장해 둔다. 메뉴가 있으면 그날 내내, 없으면 10분만
const MEAL_RETRY_MS = 10 * 60 * 1000;
let mealCache = null; // { ymd, expiresAt, promise }

async function fetchMeal(ymd) {
  const url = `https://open.neis.go.kr/hub/mealServiceDietInfo?KEY=${NEIS_KEY}&Type=json&ATPT_OFCDC_SC_CODE=${OFFICE_CODE}&SD_SCHUL_CODE=${SCHOOL_CODE}&MLSV_YMD=${ymd}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10 * 1000) });
  const data = await response.json();
  const row = data?.mealServiceDietInfo?.[1]?.row?.[0];
  if (!row) return { date: ymd, menu: [], notice: '오늘은 급식 정보가 없어요' };
  const menu = row.DDISH_NM.split('<br/>').map(item => item.replace(/\([^)]*\)/g, '').replace(/[\s.*]+$/, '').trim());
  return { date: ymd, menu };
}

// 동시에 몰려도 급식 API 는 한 번만 부른다
function getMeal() {
  const ymd = kstDay().replace(/-/g, '');
  if (mealCache && mealCache.ymd === ymd && mealCache.expiresAt > Date.now()) return mealCache.promise;
  const entry = { ymd, expiresAt: Infinity };
  entry.promise = fetchMeal(ymd).then((meal) => {
    if (!meal.menu.length) entry.expiresAt = Date.now() + MEAL_RETRY_MS;
    return meal;
  }, (err) => {
    if (mealCache === entry) mealCache = null; // 실패는 저장하지 않는다
    throw err;
  });
  mealCache = entry;
  return entry.promise;
}

// 소개 화면용 현황. 사이트는 소켓을 연결하지 않으므로 숫자 두 개만 따로 준다 (개인 정보 없음)
app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    // 자리를 이미 배정받고 인증만 남은 팀은 대기로 세지 않는다
    waiting: reservations.filter((r) => r.status === 'waiting' && !(r.pendingSeatIds || []).length).length,
    freeSeats: seats.filter((s) => s.status === 'empty').length,
  });
});

app.get('/api/meal', async (req, res) => {
  if (!NEIS_KEY) {
    return res.json({ date: '', menu: [], notice: '급식 정보를 불러올 수 없어요 (서버 설정 필요)' });
  }
  try {
    res.json(await getMeal());
  } catch (err) {
    console.error('급식 API 오류:', err);
    res.status(500).json({ error: '급식 정보를 가져오지 못했어요' });
  }
});

// ===== 좌석 배정 상태 =====
const SKIP_CAP = 1;
const MAX_GROUP_SIZE = 6;
const SELECT_WINDOW = 5; // 내 앞 N번째 차례가 시작되면 좌석을 미리 고를 수 있다
const MAX_NAME_LEN = 20;
const MAX_PENDING_GROUPS = 300;

// ===== 입력값 검증 =====
// 소켓으로 들어오는 값은 전부 신뢰하지 않고, 형식이 맞는 값만 통과시킨다.
const CLASS_RE = /^(?:[1-9]|10)$/;          // 1~10반
const NUMBER_RE = /^(?:[1-9]|1\d|2[01])$/;   // 1~21번
function cleanName(v) {
  if (typeof v !== 'string') return null;
  const n = v.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!n || [...n].length > MAX_NAME_LEN) return null;
  if (/[\u0000-\u001f\u007f<>]/.test(n)) return null;
  return n;
}
function cleanIdentity(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.className !== 'string' || !CLASS_RE.test(p.className)) return null;
  if (typeof p.number !== 'string' || !NUMBER_RE.test(p.number)) return null;
  return { className: p.className, number: p.number };
}
function cleanUser(p) {
  const id = cleanIdentity(p);
  const name = id && cleanName(p.name);
  return id && name ? { ...id, name } : null;
}
function cleanCode(v) {
  if (typeof v !== 'string') return null;
  const c = v.trim().toUpperCase();
  return /^[A-Z0-9]{4}$/.test(c) ? c : null;
}
function cleanId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9]{1,64}$/.test(v) ? v : null;
}
function cleanSeatId(v) {
  return typeof v === 'string' && /^[A-O]\d{1,2}$/.test(v) ? v : null;
}
// 설문 한 줄 의견: 제어 문자를 지우고 200자까지
function cleanComment(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  const c = v.normalize('NFC').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return [...c].length <= 200 ? c : null;
}
function cleanPin(v) {
  return typeof v === 'string' && /^\d{4}$/.test(v) ? v : null;
}
function cleanSubscription(v) {
  if (!v || typeof v !== 'object' || typeof v.endpoint !== 'string' || !v.keys || typeof v.keys !== 'object') return null;
  const { endpoint } = v;
  const { p256dh, auth } = v.keys;
  if (endpoint.length > 600 || !/^https:\/\//.test(endpoint)) return null;
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 200 || auth.length > 100) return null;
  return { endpoint, keys: { p256dh, auth } };
}

// ===== 학생 계정 (반/번호 + 학생이 정한 PIN 4자리) =====
// 학교 코드 없이 신원을 지키기 위한 장치: 먼저 등록한 사람이 PIN 을 정하고, 이후 새 기기에서는 PIN 으로 로그인한다.
// DATABASE_URL 이 있으면 재시작해도 남고, 없으면 메모리에만 있다. PIN 은 해시만 갖고 있다.
const MAX_PIN_FAILS = 5;
const PIN_LOCK_MS = 3 * 60 * 1000;
const MAX_DEVICES = 5;
const accounts = new Map(); // "반:번호" -> { name, salt, pinHash, tokens: [sha256], fails, lockedUntil }

const accountKey = (id) => `${id.className}:${id.number}`;
const sha256hex = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const hashPin = (pin, salt) => crypto.scryptSync(pin, salt, 32);
function pinMatches(acc, pin) {
  return crypto.timingSafeEqual(hashPin(pin, acc.salt), acc.pinHash);
}
function addDevice(acc) {
  const token = crypto.randomBytes(32).toString('hex');
  acc.tokens.push(sha256hex(token));
  if (acc.tokens.length > MAX_DEVICES) acc.tokens.shift();
  return token;
}
function hasDevice(acc, token) {
  return typeof token === 'string' && token.length <= 128 && acc.tokens.includes(sha256hex(token));
}
function createAccount(user, pin) {
  const salt = crypto.randomBytes(16);
  const acc = { name: user.name, salt, pinHash: hashPin(pin, salt), tokens: [], fails: 0, lockedUntil: 0, push: [] };
  accounts.set(accountKey(user), acc);
  return acc;
}

// ===== 푸시 발송 =====
function sendPush(identity, payload, skip) {
  if (!pushEnabled) return;
  const acc = accounts.get(accountKey(identity));
  if (!acc || !acc.push.length) return;
  const body = JSON.stringify(payload);
  for (const sub of [...acc.push]) {
    if (skip && skip(sub)) continue;
    webpush.sendNotification(sub, body, { TTL: 120, urgency: 'high' }).catch((err) => {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        acc.push = acc.push.filter(x => x.endpoint !== sub.endpoint);   // 만료된 구독 정리
      } else {
        console.error('[push 실패]', err && (err.statusCode || err.message));
      }
    });
  }
}
function seatLabel(ids) { return ids.join(', '); }
function durationText(ms) {
  return ms >= 60000 ? `${Math.round(ms / 60000)}분` : `${Math.round(ms / 1000)}초`;
}

// 상태가 바뀔 때마다 호출: 새로 알려야 할 사람에게만 한 번씩 알림을 보낸다
// 아이폰은 알림을 조용히 바꿀 수 없어서(올 때마다 울림) 실시간 순번 대신 앞에 5팀, 3팀, 1팀일 때만 보낸다
const isApplePush = (sub) => sub.endpoint.includes('.push.apple.com');

function notifyAppleQueue(r, i) {
  if (!adminStarted || r.pendingSeatIds.length || r.priorityLocked || currentTurnIndex < 0 || i <= currentTurnIndex) return;
  const ahead = turnsUntil(i);
  const stage = ahead <= 1 ? 1 : ahead <= 3 ? 3 : ahead <= 5 ? 5 : 0;
  if (!stage || r.appleStage === stage) return;
  r.appleStage = stage;
  const payload = { title: `내 앞 ${ahead}팀`, body: `지금 ${currentTurnIndex + 1}번째 팀 · 내 순번 ${i + 1}번`, tag: 'queue' };
  // 5팀 때는 "곧 내 차례예요" 알림을 이미 받는다
  if (stage === 5 && r.pushedSelect) return;
  for (const m of r.members) {
    sendPush(m, payload, (sub) => !isApplePush(sub));
  }
}

function dispatchPushes() {
  if (!pushEnabled) return;
  for (const [i, r] of reservations.entries()) {
    if (r.status !== 'waiting') continue;
    // 줄이 줄 때마다 알림 하나의 내용만 소리 없이 바꾼다
    const now = currentTurnIndex + 1;
    if (adminStarted && !r.pendingSeatIds.length && currentTurnIndex >= 0 && i > currentTurnIndex && r.pushedQueue !== now) {
      r.pushedQueue = now;
      const payload = { title: `지금 ${now}번째 팀`, body: `내 순번 ${i + 1}번`, tag: 'queue', quiet: true };
      for (const m of r.members) sendPush(m, payload, isApplePush);
    }
    if (r.pendingSeatIds.length) {
      // 좌석이 배정됨 (일반 차례, 우선 확보 모두) -> 모둠원 전원에게, 몇 번 자리인지 같이
      if (!r.turnDeadline) { // 차례 전에 자리를 받음
        if (!r.pushedEarly) {
          r.pushedEarly = true;
          const payload = { title: '미리 인증할 수 있어요', body: `${seatLabel(r.pendingSeatIds)} 자리예요. 급식을 받았으면 QR을 찍어 주세요.`, tag: 'turn', urgent: false };
          for (const m of r.members) sendPush(m, payload);
        }
      } else if (r.pushedTurnFor !== r.turnDeadline) {
        r.pushedTurnFor = r.turnDeadline;
        r.lastTurnPush = Date.now();
        const payload = {
          title: '내 차례예요',
          body: `${seatLabel(r.pendingSeatIds)} 자리예요. ${durationText(TURN_TIMEOUT_MS)} 안에 QR을 찍어 인증하세요.`,
          tag: 'turn', urgent: true,
        };
        for (const m of r.members) sendPush(m, payload);
      }
    } else if (!r.pushedSelect && canSelectSeat(r)) {
      // 좌석을 미리 고를 수 있게 됨 (내 앞 5번째) -> 모둠원 전원에게. 고르는 건 모둠장만
      r.pushedSelect = true;
      const ahead = turnsUntil(reservations.indexOf(r));
      const when = adminStarted && ahead > 0 ? `앞으로 ${ahead}번째예요.` : '곧 좌석 배정이 시작돼요.';
      for (const [n, m] of r.members.entries()) {
        sendPush(m, {
          title: '곧 내 차례예요',
          body: `${when} 1층으로 내려와 주세요. ${n === 0 ? '지금 원하는 자리를 미리 고를 수 있어요.' : '지금 모둠장이 자리를 고를 수 있어요.'}`,
          tag: 'select', urgent: false,
        });
      }
    }
    notifyAppleQueue(r, i);
  }
}
// 차례인데 아직 인증하지 않은 사람에게 1분마다 다시 알린다. 인증하거나 시간이 끝나면 멈춘다
// (테스트는 TURN_REMIND_SEC=5)
const TURN_REMIND_MS = (parseInt(process.env.TURN_REMIND_SEC) || 60) * 1000;
function remindTurns() {
  const now = Date.now();
  for (const r of reservations) {
    if (r.status !== 'waiting' || !r.pendingSeatIds.length || r.pushedTurnFor !== r.turnDeadline) continue;
    const left = r.turnDeadline - now;
    if (now - r.lastTurnPush < TURN_REMIND_MS || left < 5000) continue;
    r.lastTurnPush = now;
    const done = Object.values(r.seatConfirmedBy);
    const seatsLeft = r.pendingSeatIds.filter((id) => !r.confirmedSeatIds.includes(id));
    const payload = {
      title: '아직 인증 전이에요',
      body: `${seatLabel(seatsLeft)} 자리 · ${durationText(left)} 남았어요`,
      tag: 'turn', urgent: true,
    };
    for (const m of r.members) {
      if (!done.some((d) => d.className === m.className && d.number === m.number)) sendPush(m, payload);
    }
  }
}
setInterval(() => { try { remindTurns(); } catch (e) { console.error('[turn remind]', e); } }, 1000);

// 테스트할 때 TURN_TIMEOUT_SEC=20 처럼 주면 3분 대신 20초로 확인 가능
const TURN_TIMEOUT_MS = (parseInt(process.env.TURN_TIMEOUT_SEC) || 180) * 1000;
// 착석 후 퇴식을 안 눌러도 이 시간이 지나면 좌석을 비운다 (테스트는 AUTO_RELEASE_SEC=20)
const AUTO_RELEASE_MS = (parseInt(process.env.AUTO_RELEASE_SEC) || 20 * 60) * 1000;

let seats = [];
let reservations = [];
let pendingGroups = [];
let currentTurnIndex = -1;
let adminStarted = false;
let reservationsOpen = false;
let turnTimers = {}; // { [reservationId]: timeoutHandle }
let releaseTimers = {}; // { [reservationId]: timeoutHandle } 자동 퇴식

function makeSeats(tableId, count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${tableId}${i + 1}`,
    tableId,
    status: 'empty',
    occupiedBy: null,
  }));
}

function resetSeats() {
  if (process.env.TEST_LAYOUT === '1') {
    // 우선 확보 모드 테스트용 미니 좌석
    seats = [...makeSeats('A', 1), ...makeSeats('B', 2)];
    return;
  }
  const rows20 = ['A','B','C','D','E','F'];
  const rows24 = ['G','H','I','J','K'];
  const rows202 = ['L','M','N','O'];
  seats = [
    ...rows20.flatMap(r => makeSeats(r, 20)),
    ...rows24.flatMap(r => makeSeats(r, 24)),
    ...rows202.flatMap(r => makeSeats(r, 20)),
  ];
  // 임시: 시험 운영은 A, B 테이블만 쓴다. 320석으로 되돌리려면 아래 줄을 지운다
  seats = seats.filter((s) => ['A', 'B'].includes(s.tableId));
}
resetSeats();

// 내 차례가 오기 전에 몇 번째 앞인지 (1이면 바로 다음 차례).
// 아직 배정 시작 전이면 대기열 앞에서부터, 시작했으면 현재 차례 다음부터 센다.
function turnsUntil(idx) {
  const from = adminStarted && currentTurnIndex >= 0 ? currentTurnIndex + 1 : 0;
  if (idx < from) return 0;
  let ahead = 0;
  for (let i = from; i < idx; i++) {
    if (reservations[i].status === 'waiting' && !reservations[i].priorityLocked) ahead++;
  }
  return ahead + 1;
}

function canSelectSeat(res) {
  if (res.status !== 'waiting' || res.priorityLocked) return false;
  // 지금 차례(3분을 세는 중)이거나, 이미 직접 골랐거나, 누가 인증했으면 못 고른다
  if (res.turnDeadline || res.picked || res.heldSeatIds.length || res.confirmedSeatIds.length) return false;
  // 지금 차례까지 포함해 앞에서 5팀 안. 자동으로 받은 자리는 바꿀 수 있다
  const place = reservations.filter((r) => r.status === 'waiting' && !r.priorityLocked).indexOf(res);
  return place >= 0 && place < SELECT_WINDOW;
}

// startSeatId부터 같은 테이블에서 번호가 이어지는 size개의 좌석. 하나라도 비어있지 않으면 null
function findContiguousSeats(startSeatId, size) {
  const start = seats.find(s => s.id === startSeatId);
  if (!start) return null;
  const startNo = parseInt(start.id.slice(start.tableId.length), 10);
  const picked = [];
  for (let k = 0; k < size; k++) {
    const seat = seats.find(s => s.id === `${start.tableId}${startNo + k}`);
    if (!seat || seat.status !== 'empty') return null;
    picked.push(seat);
  }
  return picked;
}

function findAvailableSeats(size) {
  const byTable = {};
  for (const s of seats) {
    if (s.status !== 'empty') continue;
    (byTable[s.tableId] ||= []).push(s);
  }
  for (const key in byTable) {
    if (byTable[key].length >= size) return byTable[key].slice(0, size);
  }
  return null;
}

function reserveSeatsTemporarily(res, chosenSeats) {
  res.pendingSeatIds = chosenSeats.map(s => s.id);
  res.confirmedSeatIds = [];
  res.seatConfirmedBy = {};
  for (const s of chosenSeats) {
    s.status = 'pending';
    s.occupiedBy = res.id;
  }
}

// 좌석을 잡고 + 그 예약만의 타이머를 시작 (일반 차례, 우선 확보 둘 다 사용)
function grantSeatsAndStartTimer(res, chosenSeats) {
  reserveSeatsTemporarily(res, chosenSeats);
  armTurnTimer(res, TURN_TIMEOUT_MS);
}

function armTurnTimer(res, ms) {
  res.turnDeadline = Date.now() + ms;
  if (turnTimers[res.id]) clearTimeout(turnTimers[res.id]);
  turnTimers[res.id] = setTimeout(() => {
    try { handleTurnTimeout(res.id); } catch (e) { console.error('[turn timeout]', e); }
  }, ms);
}

function finalizeAssignment(res) {
  res.status = 'assigned';
  res.seatIds = res.pendingSeatIds;
  res.pendingSeatIds = [];
  res.turnDeadline = null;
  startReleaseTimer(res);
}

function startReleaseTimer(res, ms = AUTO_RELEASE_MS) {
  res.releaseAt = Date.now() + ms;
  releaseTimers[res.id] = setTimeout(() => {
    try {
      const current = reservations.find(r => r.id === res.id);
      if (!current || current.status !== 'assigned') return;
      releaseReservation(current);
      broadcastState();
    } catch (e) { console.error('[auto release]', e); }
  }, ms);
}

// 퇴식 처리 (직접 누르기, 자동 퇴식 공통)
function releaseReservation(res) {
  clearTimeout(releaseTimers[res.id]);
  delete releaseTimers[res.id];
  for (const s of seats) {
    if (res.seatIds.includes(s.id)) { s.status = 'empty'; s.occupiedBy = null; }
  }
  res.status = 'released';
  res.releaseAt = null;
  checkPriorityLocked();
}

// 퇴식 뒤 설문. 날짜가 바뀌어도 남기고 "모든 데이터 삭제"에서만 지운다.
// 학생에게 보내는 상태(stateSnapshot)에는 넣지 않고 관리자에게만 이름 없이 보낸다
const MAX_SURVEYS = 2000;
// 익명: 저장하는 것은 별점과 의견뿐이다. 누가 썼는지(반, 번호, 예약, 시각)는 남기지 않는다
let surveys = []; // { id, rating, comment }
const surveyId = () => crypto.randomBytes(8).toString('hex');
const surveyed = new Set(); // 중복 제출 막기용. 메모리에만 두고 저장하지 않으며, 의견과 연결하지 않는다
const surveyList = () => surveys;
function sendSurveys() {
  for (const [, s] of io.sockets.sockets) if (s.data.isAdmin) s.emit('admin:surveys', surveyList());
}

// 예약, 모둠, 좌석을 처음 상태로. 학생 PIN 과 알림 구독은 남긴다
function resetDay() {
  Object.values(turnTimers).forEach(t => clearTimeout(t));
  Object.values(releaseTimers).forEach(t => clearTimeout(t));
  turnTimers = {};
  releaseTimers = {};
  reservations = [];
  pendingGroups = [];
  resetSeats();
  currentTurnIndex = -1;
  adminStarted = false;
  reservationsOpen = false;
  broadcastState();
}

// 한국 시간으로 날짜가 바뀌면 자동 초기화
const kstDay = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
let currentDay = kstDay();
setInterval(() => {
  const today = kstDay();
  if (today === currentDay) return;
  currentDay = today;
  resetDay();
}, 10 * 1000).unref();

function checkPriorityLocked() {
  for (const res of reservations) {
    if (res.status !== 'waiting' || !res.priorityLocked) continue;
    if (res.pendingSeatIds && res.pendingSeatIds.length) continue;
    const chosen = findAvailableSeats(res.size);
    if (chosen) {
      grantSeatsAndStartTimer(res, chosen);
      checkPriorityLocked(); // 연쇄 확인
      return;
    }
  }
}

// 지금 차례 뒤의 몇 팀까지 자리를 미리 주고 먼저 인증할 수 있게 하는지
const EARLY_TURNS = 2;
// 아직 자리를 받지 않은 팀 (우선 확보 대기는 따로 배정한다)
function isUncalled(r) {
  return r.status === 'waiting' && !r.priorityLocked && !r.pendingSeatIds.length;
}

// 지금 차례 팀과 뒤 EARLY_TURNS 팀에게 자리를 준다. 3분은 지금 차례인 팀만 센다. 여러 번 불러도 된다
function tryAssignTurn() {
  if (!adminStarted) return;
  checkPriorityLocked(); // 우선 확보 대기가 빈자리를 먼저 가져간다
  const inTurn = () => reservations.filter((r) => r.status === 'waiting' && !r.priorityLocked && r.pendingSeatIds.length);
  while (inTurn().length <= EARLY_TURNS) {
    const res = reservations.find(isUncalled);
    if (!res) break;

    // 미리 고른 자리가 있으면 그 자리를, 없으면 자동 배정
    let chosen;
    if (res.heldSeatIds.length) {
      chosen = res.heldSeatIds.map(id => seats.find(s => s.id === id));
      res.heldSeatIds = [];
      res.picked = true; // 직접 고른 자리는 다시 못 바꾼다
      for (const s of chosen) s.status = 'empty'; // 아래에서 pending 으로 바뀐다
    } else {
      chosen = findAvailableSeats(res.size);
    }
    if (chosen) {
      reserveSeatsTemporarily(res, chosen);
    } else if (inTurn().length) {
      break; // 아직 자기 차례가 아니면 건너뛴 것으로 치지 않는다
    } else {
      res.skipCount += 1;
      if (res.skipCount >= SKIP_CAP) res.priorityLocked = true;
    }
  }
  const current = inTurn()[0];
  if (current && !current.turnDeadline) armTurnTimer(current, TURN_TIMEOUT_MS);
  currentTurnIndex = current ? reservations.indexOf(current) : -2;
}

// 차례를 놓친 팀: 첫 번째는 세 팀 뒤로, 두 번째는 예약 취소(expired)
const MISS_PUSHBACK = 3;
const MAX_MISSES = 2;
function pushBackInQueue(res) {
  reservations.splice(reservations.indexOf(res), 1);
  Object.assign(res, {
    pendingSeatIds: [], heldSeatIds: [], confirmedSeatIds: [], seatConfirmedBy: {}, turnDeadline: null,
    priorityLocked: false, skipCount: 0, pushedSelect: false, pushedQueue: undefined, appleStage: undefined, pushedEarly: false, picked: false,
  });
  let at = reservations.length;
  let passed = 0;
  for (let i = 0; i < reservations.length; i++) {
    if (isUncalled(reservations[i]) && ++passed === MISS_PUSHBACK) { at = i + 1; break; }
  }
  reservations.splice(at, 0, res);
  const payload = { title: '순번이 뒤로 밀렸어요', body: `시간 안에 인증하지 못했어요. 내 순번 ${at + 1}번`, tag: 'missed', urgent: false };
  for (const m of res.members) sendPush(m, payload);
  tryAssignTurn();
}

// 모둠 예약에서 한 사람만 빠진다. 그 사람 몫의 자리 하나를 내놓고 나머지는 그대로 간다
function removeMember(res, id) {
  const free = (seatId) => {
    const seat = seats.find((s) => s.id === seatId);
    if (seat) { seat.status = 'empty'; seat.occupiedBy = null; }
  };
  res.members = res.members.filter((m) => !sameUser(m, id));
  res.size = res.members.length;
  const { className, number, name } = res.members[0]; // 모둠장이 빠지면 다음 사람이 모둠장
  Object.assign(res, { className, number, name });

  if (res.pendingSeatIds.length) {
    // 이미 인증했으면 그 자리를, 아니면 아직 인증 안 된 자리 중 뒤쪽 하나를
    const mineSeat = Object.keys(res.seatConfirmedBy).find((k) => sameUser(res.seatConfirmedBy[k], id))
      || [...res.pendingSeatIds].reverse().find((k) => !res.confirmedSeatIds.includes(k));
    delete res.seatConfirmedBy[mineSeat];
    res.confirmedSeatIds = res.confirmedSeatIds.filter((k) => k !== mineSeat);
    res.pendingSeatIds = res.pendingSeatIds.filter((k) => k !== mineSeat);
    free(mineSeat);
    if (res.confirmedSeatIds.length >= res.size) { // 남은 사람이 모두 인증한 상태
      if (turnTimers[res.id]) { clearTimeout(turnTimers[res.id]); delete turnTimers[res.id]; }
      finalizeAssignment(res);
    }
  } else if (res.heldSeatIds.length) {
    free(res.heldSeatIds.pop());
  }
}

function handleTurnTimeout(resId) {
  const res = reservations.find(r => r.id === resId);
  if (!res || res.status !== 'waiting') return;
  delete turnTimers[resId];

  const unconfirmed = res.pendingSeatIds.filter(id => !res.confirmedSeatIds.includes(id));
  for (const seatId of unconfirmed) {
    const seat = seats.find(s => s.id === seatId);
    if (seat) { seat.status = 'empty'; seat.occupiedBy = null; }
  }

  // 아무도 인증하지 않았으면 순번을 뒤로 미룬다. 일부라도 인증했으면 인증한 사람만 앉힌다
  if (!res.confirmedSeatIds.length) {
    res.missCount = (res.missCount || 0) + 1;
    if (res.missCount < MAX_MISSES) {
      pushBackInQueue(res);
      checkPriorityLocked();
      broadcastState();
      return;
    }
    const payload = { title: '예약이 취소됐어요', body: '두 번 인증하지 못했어요. 다시 예약할 수 있어요', tag: 'missed', urgent: false };
    for (const m of res.members) sendPush(m, payload);
  }

  res.seatIds = [...res.confirmedSeatIds];
  res.pendingSeatIds = [];
  res.turnDeadline = null;
  res.status = res.confirmedSeatIds.length > 0 ? 'assigned' : 'expired';
  res.timedOut = true;
  if (res.status === 'assigned') {
    // 인증하지 않은 모둠원은 예약에서 빼서 다시 예약할 수 있게 한다
    const confirmed = Object.values(res.seatConfirmedBy);
    res.members = res.members.filter(m => confirmed.some(c => sameUser(c, m)));
    res.size = res.members.length;
    const { className, number, name } = res.members[0];
    Object.assign(res, { className, number, name });
    startReleaseTimer(res);
  }

  tryAssignTurn();
  checkPriorityLocked();
  broadcastState();
}

function stateSnapshot() {
  return {
    seats,
    reservations: reservations.map(r => ({
      id: r.id, className: r.className, number: r.number, name: r.name, type: r.type,
      size: r.size, groupCode: r.groupCode, members: r.members,
      skipCount: r.skipCount, priorityLocked: r.priorityLocked,
      status: r.status, seatIds: r.seatIds, pendingSeatIds: r.pendingSeatIds,
      confirmedSeatIds: r.confirmedSeatIds, seatConfirmedBy: r.seatConfirmedBy,
      turnDeadline: r.turnDeadline,
      releaseAt: r.releaseAt,
      heldSeatIds: r.heldSeatIds,
      missCount: r.missCount || 0,
      canSelect: canSelectSeat(r),
    })),
    pendingGroups,
    currentTurnIndex,
    adminStarted,
    reservationsOpen,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    serverNow: Date.now(), // 폰 시계가 틀려도 남은 시간이 맞도록
  };
}

// 전체 상태는 반복이 많아 압축하면 크게 줄어든다 (Render 무료는 전송량이 제한됨).
// Render 앞단이 웹소켓 압축을 빼 버려서 직접 압축한다. 압축을 못 푸는 옛 브라우저에는 그대로 보낸다.
const packState = () => zlib.gzipSync(JSON.stringify(stateSnapshot()), { level: 6 });

function broadcastState() {
  const rooms = io.sockets.adapter.rooms;
  if (rooms.has('gz')) io.to('gz').emit('state:gz', packState()); // 한 번만 압축해서 모두에게
  if (rooms.has('plain')) io.to('plain').emit('state', stateSnapshot());
  try { dispatchPushes(); } catch (e) { console.error('[push dispatch]', e); }
}

function newReservation(base) {
  return {
    id: `r${Date.now()}${Math.floor(Math.random() * 1000)}`,
    skipCount: 0, priorityLocked: false, status: 'waiting',
    seatIds: [], pendingSeatIds: [], heldSeatIds: [], confirmedSeatIds: [], seatConfirmedBy: {},
    turnDeadline: null,
    releaseAt: null,
    ...base,
  };
}

function sameUser(m, id) { return m.className === id.className && m.number === id.number; }
function hasActiveReservation(id) {
  return reservations.some(r => (r.status === 'waiting' || r.status === 'assigned') && r.members.some(m => sameUser(m, id)));
}
function inPendingGroup(id) {
  return pendingGroups.some(g => g.members.some(m => sameUser(m, id)));
}
// 새 예약(또는 모둠 참여)을 막아야 하면 이유를, 아니면 null. 시간 초과(expired)는 다시 예약할 수 있다
function blockReason(id) {
  if (reservations.some(r => r.status === 'released' && r.members.some(m => sameUser(m, id)))) {
    return '오늘은 이미 식사를 마쳤어요';
  }
  if (hasActiveReservation(id) || inPendingGroup(id)) return '이미 예약했거나 모둠에 참여 중이에요';
  return null;
}

io.on('connection', (socket) => {
  socket.data.isAdmin = false;

  // 모든 핸들러를 try/catch 로 감싸서, 잘못된 요청 하나가 서버를 멈추지 못하게 한다
  const safeOn = (event, handler) => {
    socket.on(event, (...args) => {
      try { handler(...args); }
      catch (e) { console.error(`[socket ${event}]`, e); socket.emit('app:error', '요청을 처리하지 못했어요'); }
    });
  };
  const bad = (event) => socket.emit(event, '입력 정보가 올바르지 않아요');
  // 요청에 적힌 반/번호/이름은 믿지 않고, 로그인 때 서버가 붙여 둔 신원만 사용한다
  const authed = (errEvent) => {
    const id = socket.data.identity;
    if (!id) {
      socket.emit(errEvent, '다시 로그인해 주세요');
      socket.emit('auth:required');
      return null;
    }
    return id;
  };

  safeOn('auth:login', (payload) => {
    const reply = (r) => socket.emit('auth:result', r);
    const user = cleanUser(payload);
    if (!user) return reply({ ok: false, error: '입력 정보가 올바르지 않아요' });
    const hasPin = payload.pin !== undefined && payload.pin !== null && payload.pin !== '';
    const pin = hasPin ? cleanPin(payload.pin) : null;
    if (hasPin && !pin) return reply({ ok: false, error: 'PIN은 숫자 4자리예요' });

    const enter = (acc, token) => {
      socket.data.identity = { className: user.className, number: user.number, name: acc.name };
      reply({ ok: true, token, name: acc.name, className: user.className, number: user.number });
    };

    let acc = accounts.get(accountKey(user));
    if (!acc) {                                   // 처음 쓰는 반/번호: PIN 을 정하면 등록
      if (!pin) return reply({ ok: false, needSetup: true });
      acc = createAccount(user, pin);
      return enter(acc, addDevice(acc));
    }
    if (hasDevice(acc, payload.token)) return enter(acc, payload.token); // 이 기기는 이미 인증됨

    if (acc.lockedUntil > Date.now()) {
      return reply({ ok: false, locked: true, retryAfterSec: Math.ceil((acc.lockedUntil - Date.now()) / 1000) });
    }
    if (!pin) return reply({ ok: false, needPin: true });
    if (pinMatches(acc, pin)) {
      acc.fails = 0;
      return enter(acc, addDevice(acc));
    }
    acc.fails += 1;
    if (acc.fails >= MAX_PIN_FAILS) {
      acc.fails = 0;
      acc.lockedUntil = Date.now() + PIN_LOCK_MS;
      return reply({ ok: false, locked: true, retryAfterSec: Math.ceil(PIN_LOCK_MS / 1000) });
    }
    reply({ ok: false, needPin: true, error: `PIN이 달라요 (${MAX_PIN_FAILS - acc.fails}번 남음)` });
  });

  // 이 기기의 푸시 알림 구독 등록 (같은 기기를 다른 학생이 쓰면 이전 학생 구독은 지운다)
  safeOn('push:subscribe', (payload) => {
    const id = authed('app:error');
    if (!id) return;
    const sub = cleanSubscription(payload && payload.subscription);
    if (!sub) return bad('app:error');
    const acc = accounts.get(accountKey(id));
    if (!acc) return;
    for (const other of accounts.values()) other.push = other.push.filter(x => x.endpoint !== sub.endpoint);
    acc.push.push(sub);
    if (acc.push.length > MAX_PUSH_SUBS) acc.push.shift();
    socket.emit('push:subscribed');
  });

  // 이 기기의 로그인 해제 (토큰을 서버에서도 지운다)
  safeOn('auth:logout', (payload) => {
    const id = socket.data.identity;
    if (id && payload && typeof payload.token === 'string') {
      const acc = accounts.get(accountKey(id));
      if (acc) acc.tokens = acc.tokens.filter(h => h !== sha256hex(payload.token));
    }
    socket.data.identity = null;
  });

  // 관리자: PIN 을 잊은 학생의 계정을 초기화 (그 학생은 PIN 을 다시 정한다)
  safeOn('admin:resetAccount', (payload) => {
    if (!socket.data.isAdmin) return;
    const id = cleanIdentity(payload);
    if (!id) return socket.emit('admin:resetAccountResult', { ok: false });
    const existed = accounts.delete(accountKey(id));
    for (const [, other] of io.sockets.sockets) {
      if (other.data.identity && sameUser(other.data.identity, id)) {
        other.data.identity = null;
        other.emit('auth:revoked');
      }
    }
    socket.emit('admin:resetAccountResult', { ok: true, existed, className: id.className, number: id.number });
  });

  safeOn('admin:login', (password) => {
    if (passwordMatches(password)) {
      socket.data.isAdmin = true;
      socket.emit('admin:loginResult', { success: true, token: issueAdminToken() });
      sendState(); // 관리자 화면은 로그인한 뒤부터 상태를 듣는다
    } else {
      socket.emit('admin:loginResult', { success: false });
    }
  });

  // 소켓이 재연결돼도 토큰으로 관리자 권한을 복구한다
  safeOn('admin:resume', (token) => {
    if (tokenValid(token)) {
      socket.data.isAdmin = true;
      socket.emit('admin:loginResult', { success: true, token, resumed: true });
      sendState();
    } else {
      socket.emit('admin:loginResult', { success: false, resumed: true });
    }
  });

  // 새로 접속한 사람에게만 지금 상태를 보낸다
  const gz = !!(socket.handshake.auth && socket.handshake.auth.gz === true);
  const sendState = () => gz ? socket.emit('state:gz', packState()) : socket.emit('state', stateSnapshot());
  socket.join(gz ? 'gz' : 'plain');
  sendState();

  safeOn('reserve:solo', () => {
    const user = authed('reserve:error');
    if (!user) return;
    const { className, number, name } = user;
    if (!reservationsOpen) { socket.emit('reserve:error', '아직 예약을 받지 않아요'); return; }
    if (blockReason(user)) { socket.emit('reserve:error', blockReason(user)); return; }
    reservations.push(newReservation({
      className, number, name, type: 'solo', size: 1,
      members: [{ className, number, name }],
    }));
    tryAssignTurn();
    broadcastState();
  });

  safeOn('group:create', () => {
    const user = authed('group:joinError');
    if (!user) return;
    const { className, number, name } = user;
    if (blockReason(user)) { socket.emit('group:joinError', blockReason(user)); return; }
    if (pendingGroups.length >= MAX_PENDING_GROUPS) { socket.emit('group:joinError', '지금은 모둠을 만들 수 없어요'); return; }
    const code = Math.random().toString(36).slice(2, 6).toUpperCase();
    pendingGroups.push({ code, members: [{ className, number, name }] });
    socket.emit('group:created', { code });
    broadcastState();
  });

  safeOn('group:join', (payload) => {
    const user = authed('group:joinError');
    if (!user) return;
    const code = cleanCode(payload && payload.code);
    if (!code) return bad('group:joinError');
    const { className, number, name } = user;
    if (blockReason(user)) { socket.emit('group:joinError', blockReason(user)); return; }
    const group = pendingGroups.find(g => g.code === code);
    if (!group) {
      socket.emit('group:joinError', '코드를 찾을 수 없어요');
      return;
    }
    if (group.members.length >= MAX_GROUP_SIZE) {
      socket.emit('group:joinError', `모둠 최대 인원(${MAX_GROUP_SIZE}명)을 초과했어요`);
      return;
    }
    const already = group.members.some(m => m.className === className && m.number === number);
    if (already) {
      socket.emit('group:joinError', '이미 참여한 모둠이에요');
      return;
    }
    group.members.push({ className, number, name });
    broadcastState();
  });

  safeOn('group:submit', (payload) => {
    const id = authed('group:submitError');
    if (!id) return;
    const code = cleanCode(payload && payload.code);
    if (!code) return bad('group:submitError');
    const { className, number } = id;
    if (!reservationsOpen) { socket.emit('group:submitError', '아직 예약을 받지 않아요'); return; }
    const idx = pendingGroups.findIndex(g => g.code === code);
    if (idx === -1) { socket.emit('group:submitError', '모둠 정보를 찾을 수 없어요'); return; }
    const group = pendingGroups[idx];
    const leader = group.members[0];
    if (leader.className !== className || leader.number !== number) {
      socket.emit('group:submitError', '모둠장만 모둠 예약을 할 수 있어요');
      return;
    }

    pendingGroups.splice(idx, 1);
    reservations.push(newReservation({
      className: group.members[0].className, number: group.members[0].number, name: group.members[0].name,
      type: 'group', size: group.members.length, groupCode: group.code,
      members: group.members,
    }));

    tryAssignTurn();
    broadcastState();
  });

  safeOn('group:leave', (payload) => {
    const id = authed('app:error');
    if (!id) return;
    const code = cleanCode(payload && payload.code);
    if (!code) return;
    const { className, number } = id;
    const group = pendingGroups.find(g => g.code === code);
    if (!group) return;
    group.members = group.members.filter(m => !(m.className === className && m.number === number));
    if (group.members.length === 0) {
      pendingGroups = pendingGroups.filter(g => g.code !== code);
    }
    broadcastState();
  });

  safeOn('admin:openReservations', () => {
    if (!socket.data.isAdmin) return;
    reservationsOpen = true;
    broadcastState();
  });

  safeOn('admin:start', () => {
    if (!socket.data.isAdmin) return;
    if (adminStarted) return;
    adminStarted = true;
    tryAssignTurn();
    broadcastState();
  });

  // 내 차례 전에 원하는 자리를 미리 고른다 (개인: 1석, 모둠: 시작 좌석부터 인원수만큼 연속)
  safeOn('seat:select', (payload) => {
    const id = authed('seat:error');
    if (!id) return;
    const reservationId = cleanId(payload && payload.reservationId);
    const seatId = cleanSeatId(payload && payload.seatId);
    if (!reservationId || !seatId) return bad('seat:error');
    const { className, number } = id;
    const res = reservations.find(r => r.id === reservationId);
    if (!res) return;
    if (res.className !== className || res.number !== number) {
      socket.emit('seat:error', res.type === 'group' ? '모둠장만 자리를 고를 수 있어요' : '본인 예약이 아니에요');
      return;
    }
    if (res.heldSeatIds.length || res.picked || res.turnDeadline) {
      socket.emit('seat:error', '이미 자리를 예약했어요');
      return;
    }
    if (!canSelectSeat(res)) {
      socket.emit('seat:error', '아직 자리를 고를 수 없어요');
      return;
    }
    // 미리 받은 자리가 있으면 잠깐 비워 놓고 고른다
    const own = seats.filter(s => res.pendingSeatIds.includes(s.id));
    for (const s of own) s.status = 'empty';
    const picked = findContiguousSeats(seatId, res.size);
    if (!picked) {
      for (const s of own) s.status = 'pending';
      socket.emit('seat:error', '자리가 부족합니다');
      return;
    }
    for (const s of own) s.occupiedBy = null;
    const ids = picked.map(s => s.id);
    if (own.length) {
      res.picked = true;
      reserveSeatsTemporarily(res, picked);
    } else {
      res.heldSeatIds = ids;
      for (const s of picked) { s.status = 'held'; s.occupiedBy = res.id; }
    }
    socket.emit('seat:selected', { seatIds: ids });
    broadcastState();
  });

  // 이제 "현재 차례"가 아니어도, 본인에게 배정된 좌석(pendingSeatIds)이 있으면 인증 가능
  safeOn('confirmSeat', (payload) => {
    const user = authed('confirmSeat:error');
    if (!user) return;
    const reservationId = cleanId(payload && payload.reservationId);
    const seatId = cleanSeatId(payload && payload.seatId);
    if (!reservationId || !seatId) return bad('confirmSeat:error');
    const { className, number, name } = user;
    const res = reservations.find(r => r.id === reservationId);
    if (res && !res.members.some(m => sameUser(m, user))) {   // 내 예약(또는 내 모둠)만 인증할 수 있다
      socket.emit('confirmSeat:error', '내 예약이 아니에요');
      return;
    }
    if (!res || !res.pendingSeatIds || res.pendingSeatIds.length === 0) {
      socket.emit('confirmSeat:error', '지금은 착석 인증을 할 수 없어요');
      return;
    }

    if (!res.pendingSeatIds.includes(seatId)) {
      socket.emit('confirmSeat:error', '배정된 좌석이 아니에요');
      return;
    }
    if (QR_SECRET && !validSeatCode(seatId, payload.code)) {
      socket.emit('confirmSeat:error', '사용할 수 없는 QR이에요');
      return;
    }
    if (res.confirmedSeatIds.includes(seatId)) {
      socket.emit('confirmSeat:error', '이미 확인된 좌석이에요');
      return;
    }
    const alreadyDone = Object.values(res.seatConfirmedBy).some(
      m => m.className === className && m.number === number
    );
    if (alreadyDone) {
      socket.emit('confirmSeat:error', '이미 착석 인증을 완료했어요');
      return;
    }

    res.confirmedSeatIds.push(seatId);
    res.seatConfirmedBy[seatId] = { className, number, name };
    const seat = seats.find(s => s.id === seatId);
    if (seat) seat.status = 'occupied';
    socket.emit('confirmSeat:success');

    if (res.confirmedSeatIds.length >= res.size) {
      if (turnTimers[res.id]) { clearTimeout(turnTimers[res.id]); delete turnTimers[res.id]; }
      finalizeAssignment(res);
      tryAssignTurn();
      checkPriorityLocked();
    }
    broadcastState();
  });

  safeOn('release', (payload) => {
    const user = authed('app:error');
    if (!user) return;
    const reservationId = cleanId(payload && payload.reservationId);
    if (!reservationId) return;
    const res = reservations.find(r => r.id === reservationId);
    if (!res || res.status !== 'assigned') return;
    if (!res.members.some(m => sameUser(m, user))) return;   // 남의 자리는 반납할 수 없다
    releaseReservation(res);
    broadcastState();
  });

  safeOn('survey:submit', (payload) => {
    const user = authed('survey:error');
    if (!user) return;
    const reservationId = cleanId(payload && payload.reservationId);
    const rating = payload && payload.rating;
    const comment = cleanComment(payload && payload.comment);
    if (!reservationId || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment === null) return bad('survey:error');
    const res = reservations.find(r => r.id === reservationId);
    if (!res || res.status !== 'released' || !res.members.some(m => sameUser(m, user))) {
      return socket.emit('survey:error', '퇴식한 뒤에 설문할 수 있어요');
    }
    const key = `${reservationId}:${user.className}:${user.number}`;
    if (!surveyed.has(key)) {
      surveyed.add(key);
      surveys.push({ id: surveyId(), rating, comment });
      if (surveys.length > MAX_SURVEYS) surveys.shift();
    }
    socket.emit('survey:done', { reservationId });
    sendSurveys();
  });

  // 가입한(PIN 을 만든) 학생 목록. 관리자에게만 보낸다
  safeOn('admin:accounts', () => {
    if (!socket.data.isAdmin) return;
    const online = new Set([...io.sockets.sockets.values()].filter((s) => s.data.identity).map((s) => accountKey(s.data.identity)));
    const list = [...accounts].map(([key, a]) => {
      const [className, number] = key.split(':').map(Number);
      return { className, number, name: a.name, online: online.has(key), push: a.push.length > 0 };
    });
    socket.emit('admin:accounts', list.sort((x, y) => x.className - y.className || x.number - y.number));
  });

  safeOn('admin:deleteSurvey', (payload) => {
    if (!socket.data.isAdmin) return;
    const id = cleanId(payload && payload.id);
    if (!id) return;
    surveys = surveys.filter((x) => x.id !== id);
    sendSurveys();
  });

  // 관리자가 지도에서 자리를 누른다: 빈자리는 "사용 중"으로, 차 있는 자리는 비운다
  safeOn('admin:seat', (payload) => {
    if (!socket.data.isAdmin) return;
    const seatId = cleanSeatId(payload && payload.seatId);
    const seat = seats.find((s) => s.id === seatId);
    if (!seat || typeof payload.empty !== 'boolean') return;
    const done = (message) => socket.emit('admin:seatResult', message);
    if (payload.empty !== (seat.status !== 'empty')) return done('그사이 자리 상태가 바뀌었어요');
    if (!payload.empty) {
      Object.assign(seat, { status: 'occupied', occupiedBy: 'admin' });
      broadcastState();
      return done(`${seatId}를 사용 중으로 했어요`);
    }
    const res = reservations.find((r) => r.id === seat.occupiedBy);
    const free = (s) => Object.assign(s, { status: 'empty', occupiedBy: null });
    let message = `${seatId}를 비웠어요`;
    if (res && res.status === 'assigned') {
      // 앉아 있던 자리: 남은 자리가 없으면 퇴식 처리
      res.seatIds = res.seatIds.filter((id) => id !== seatId);
      free(seat);
      if (!res.seatIds.length) releaseReservation(res);
    } else if (res && res.heldSeatIds.includes(seatId)) {
      for (const s of seats) if (res.heldSeatIds.includes(s.id)) free(s);
      res.heldSeatIds = [];
    } else if (res && res.pendingSeatIds.includes(seatId)) {
      // 인증 중인 자리: 순번은 그대로 두고 다른 빈자리로 옮긴다
      const next = findAvailableSeats(1);
      if (!next) return done('옮길 빈자리가 없어 비우지 못했어요');
      const to = next[0];
      const swap = (ids) => ids.map((id) => (id === seatId ? to.id : id));
      res.pendingSeatIds = swap(res.pendingSeatIds);
      res.confirmedSeatIds = swap(res.confirmedSeatIds);
      if (res.seatConfirmedBy[seatId]) {
        res.seatConfirmedBy[to.id] = res.seatConfirmedBy[seatId];
        delete res.seatConfirmedBy[seatId];
      }
      Object.assign(to, { status: seat.status, occupiedBy: res.id });
      free(seat);
      message = `${seatId}를 비우고 ${to.id}로 옮겼어요`;
      for (const m of res.members) sendPush(m, { title: '자리가 바뀌었어요', body: `${seatId} 대신 ${to.id} 자리예요.`, tag: 'turn', urgent: false });
    } else {
      free(seat);
    }
    checkPriorityLocked();
    tryAssignTurn();
    broadcastState();
    done(message);
  });

  safeOn('admin:surveys', () => {
    if (!socket.data.isAdmin) return;
    socket.emit('admin:surveys', surveyList());
  });

  safeOn('cancelReservation', (payload) => {
    const id = authed('cancel:error');
    if (!id) return;
    const reservationId = cleanId(payload && payload.reservationId);
    if (!reservationId) return bad('cancel:error');
    const { className, number } = id;
    const res = reservations.find(r => r.id === reservationId);
    if (!res) return;
    if (res.status !== 'waiting') {
      socket.emit('cancel:error', '이미 진행 중이거나 완료된 예약은 취소할 수 없어요');
      return;
    }
    const isMember = res.members.some(m => m.className === className && m.number === number);
    if (!isMember) return;

    if (res.members.length > 1) {
      removeMember(res, id);
      tryAssignTurn();
      checkPriorityLocked();
      broadcastState();
      return;
    }

    if (turnTimers[res.id]) { clearTimeout(turnTimers[res.id]); delete turnTimers[res.id]; }
    for (const seatId of [...res.pendingSeatIds, ...res.heldSeatIds]) {
      const seat = seats.find(s => s.id === seatId);
      if (seat) { seat.status = 'empty'; seat.occupiedBy = null; }
    }
    res.heldSeatIds = [];

    reservations.splice(reservations.indexOf(res), 1);
    tryAssignTurn();
    checkPriorityLocked();
    broadcastState();
  });

  // 관리자: 인쇄할 좌석 QR
  safeOn('admin:qr', () => {
    if (!socket.data.isAdmin) return;
    if (!QR_SECRET) return socket.emit('admin:qrResult', { error: 'Render에 QR_SECRET을 먼저 설정해주세요' });
    const cards = seats.map(({ id }) => {
      const qr = qrcode(0, 'M');
      qr.addData(`SEAT-${id}.${seatCode(id)}`);
      qr.make();
      return { id, svg: qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true }) };
    });
    socket.emit('admin:qrResult', { cards });
  });

  // 저장된 것까지 전부 삭제: 계정(PIN, 알림 구독), 예약, 모둠, 좌석
  safeOn('admin:wipe', () => {
    if (!socket.data.isAdmin) return;
    accounts.clear();
    surveys = [];
    surveyed.clear();
    sendSurveys();
    for (const [, other] of io.sockets.sockets) {
      if (other.data.identity) {
        other.data.identity = null;
        other.emit('auth:revoked');
      }
    }
    resetDay();
    socket.emit('admin:wiped');
  });

  safeOn('admin:reset', () => {
    if (!socket.data.isAdmin) return;
    resetDay();
  });
});

// ===== 저장과 복구 =====
function savedState() {
  return {
    day: currentDay,
    vapid: { publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY },
    accounts: [...accounts].map(([key, a]) => [key, { ...a, salt: a.salt.toString('base64'), pinHash: a.pinHash.toString('base64') }]),
    reservations, pendingGroups, seats, currentTurnIndex, adminStarted, reservationsOpen, surveys,
  };
}

// 서버가 꺼져 있는 동안 시간이 다 된 사람에게도 잠깐의 여유를 준다
const RESTORE_GRACE_MS = 60 * 1000;
function restoreState(data) {
  if (!process.env.VAPID_PUBLIC_KEY && data.vapid) {
    ({ publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY } = data.vapid);
    applyVapid();
  }
  for (const [key, a] of data.accounts) {
    accounts.set(key, { ...a, salt: Buffer.from(a.salt, 'base64'), pinHash: Buffer.from(a.pinHash, 'base64') });
  }
  if (Array.isArray(data.surveys)) surveys = data.surveys.map(({ id, rating, comment }) => ({ id: id || surveyId(), rating, comment }));
  if (data.day !== currentDay) return; // 날짜가 바뀌었으면 예약은 버린다
  ({ reservations, pendingGroups, currentTurnIndex, adminStarted, reservationsOpen } = data);
  for (const saved of data.seats) {
    const seat = seats.find((s) => s.id === saved.id);
    if (seat) Object.assign(seat, saved);
  }
  const left = (at) => Math.max(at - Date.now(), RESTORE_GRACE_MS);
  for (const r of reservations) {
    if (r.status === 'waiting' && r.pendingSeatIds.length && r.turnDeadline) {
      const notified = r.pushedTurnFor === r.turnDeadline;
      armTurnTimer(r, left(r.turnDeadline));
      if (notified) r.pushedTurnFor = r.turnDeadline; // 같은 차례를 새로 알리지 않는다
    }
    if (r.status === 'assigned' && r.releaseAt) startReleaseTimer(r, left(r.releaseAt));
  }
}

async function start() {
  if (store.enabled) {
    // DB 를 못 읽으면 저장도 하지 않는다. 빈 상태로 덮어써서 기존 내용이 지워지면 안 된다
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const data = await store.load();
        if (data) restoreState(data);
        store.autoSave(savedState, 2000);
        console.log(`[안내] DB 연결됨 (계정 ${accounts.size}개, 예약 ${reservations.length}건 불러옴)`);
        break;
      } catch (e) {
        console.error(`[db 연결 실패 ${attempt}/5]`, e.message);
        if (attempt === 5) console.error('[경고] DB 없이 시작합니다. 재시작하면 내용이 사라집니다.');
        else await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => console.log(`서버 실행중: 포트 ${PORT}`));
}
start();