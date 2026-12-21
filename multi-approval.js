/**
 * VTK 데모 2 — 다자 승인(위임 승인 · 다중 순차 승인) 확장
 *
 * 기존 데모 2(로그인 1건 = 휴대폰 1대)는 그대로 두고, 아래 새 주소로 동작한다.
 *   PC      : /approve  (승인 요청 생성 · QR · VIK 입력판 · 승인 현황)
 *             /admin    (승인자 목록 · 승인자 추가 QR · 필요 인원 · 등록 방식 · 이력 · 전체 초기화)
 *   휴대폰  : /ap.html  (승인자: 등록 기기 확인 → 승인 내용 → 본인 전용 VNK)
 *             /enroll.html (현장 등록: 별명 · PIN · WebAuthn 또는 간편 등록)
 *
 * 핵심 규칙
 *  - 승인 요청 1건에 승인자 여러 명이 한 명씩 차례로 승인한다(순차 승인).
 *  - 차례가 된 승인자에게만 그 사람 전용 숫자 배열(π)을 만들어 그 사람 휴대폰(VNK)에 보낸다.
 *  - PC(VIK)는 좌표만 보내고, 서버가 현재 차례 승인자의 π로 좌표를 숫자로 되돌려 그 사람의 PIN 참조정보로 검증한다.
 *  - 필요 인원을 1명으로 정하면 위임 승인(로그인한 계정 ≠ 승인자)이 된다.
 *
 * 저장 방식
 *  - 서버 메모리에 보관한다. Render 무료 서버는 잠들면 메모리가 지워지므로,
 *    승인자 등록 정보를 서버 비밀키로 암호화한 "등록 토큰"으로 만들어 승인자 휴대폰에 보관하고,
 *    휴대폰이 다시 접속하면 서버가 토큰을 풀어 승인자를 복원한다.
 *  - 서버 재시작 후에도 토큰을 풀 수 있으려면 Render 환경 변수 DEMO_SECRET 을 설정한다.
 *    (설정하지 않으면 서버를 켤 때마다 새 키를 만들므로, 재시작 후에는 다시 등록해야 한다.)
 */

const crypto = require('crypto');
const path = require('path');

// PC 접속 정보(데모 1 세션 확인 화면과 같은 일시·기기·IP 표시용)
function clientIpOf(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || '';
}
function maskIp(ip) {   // IPv4는 앞 두 자리만, IPv6는 앞 두 묶음만 노출
  if (!ip) return '';
  const s = ip.replace(/^::ffff:/, '');
  if (s.includes(':')) { const g = s.split(':').filter(Boolean); return (g.slice(0, 2).join(':') || s) + ':*:*'; }
  const p = s.split('.');
  return p.length === 4 ? p[0] + '.' + p[1] + '.*.*' : s;
}
function parseUA(ua) {
  ua = ua || '';
  let os = '';
  if (/Windows NT 10/.test(ua)) os = 'Windows 10/11';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  let br = '';
  if (/Edg\//.test(ua)) br = 'Edge';
  else if (/SamsungBrowser/.test(ua)) br = 'Samsung Internet';
  else if (/OPR\/|Opera/.test(ua)) br = 'Opera';
  else if (/Chrome\//.test(ua)) br = 'Chrome';
  else if (/Firefox\//.test(ua)) br = 'Firefox';
  else if (/Safari\//.test(ua)) br = 'Safari';
  return [os, br].filter(Boolean).join(' · ');
}

module.exports = function setupMultiApproval(app, io) {
  // ───────────── 설정값 ─────────────
  const PIN_LEN = 4;
  const REQUEST_TTL_MS = 10 * 60 * 1000;   // 승인 요청 유효 시간(10분)
  const TURN_TTL_MS = 90 * 1000;           // 한 승인자의 입력 차례 제한(90초)
  const MAX_FAILS = 5;
  const DEMO_PIN = '2468';                 // 보안 모드 '체험용으로 바로 등록' 승인자 PIN(admin 계정 번호, 12/21 대표 결정)                     // 승인자별 PIN 실패 허용 횟수(요청 1건 기준)
  const ENROLL_TTL_MS = 10 * 60 * 1000;    // 현장 등록 QR 유효 시간(10분)
  const HISTORY_MAX = 50;
  const NUMERIC_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10]; // 3×4 판에서 숫자가 들어가는 칸(9·11 제외)

  const SECRET_FROM_ENV = !!process.env.DEMO_SECRET;
  const TOKEN_KEY = crypto.createHash('sha256')
    .update(process.env.DEMO_SECRET || crypto.randomBytes(32))
    .update('vtk-demo2-multi-approval-v1').digest();

  // ───────────── 상태(메모리) ─────────────
  const account = {
    name: { ko: '○○기업 대표 계정', en: 'ACME Corp. CEO account' },
    required: 2,              // 필요 승인 인원(1 = 위임 승인)
    enrollMode: 'webauthn'    // 'webauthn' | 'simple'
  };
  const approvers = new Map();   // id → approver
  const revoked = new Set();     // 삭제된 승인자 id(토큰 복원 막기)
  let resetAt = 0;               // 전체 초기화 시각(이전에 발급된 현장 등록 토큰 복원 막기)
  const requests = new Map();    // rid → request
  const history = [];            // 끝난 요청 기록(최근 50건)
  const eventLog = [];           // 관리 화면 운영 기록
  const enrollCodes = new Map(); // code → { expiresAt }
  const challenges = new Map();  // challengeId → { challenge, purpose, data, expiresAt }

  // ───────────── 공통 도구 ─────────────
  const rid8 = () => crypto.randomBytes(8).toString('hex');
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');
  function generatePi() {
    const arr = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
  function hashPin(pin, salt) {
    return crypto.pbkdf2Sync(String(pin), salt, 60000, 32, 'sha256').toString('hex');
  }
  function safeEqualHex(a, b) {
    const x = Buffer.from(String(a), 'hex'), y = Buffer.from(String(b), 'hex');
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
  }
  function cleanName(s) {
    return String(s || '').replace(/[<>&"'`]/g, '').trim().slice(0, 20);
  }
  function rpInfo(req) {
    const host = req.get('host') || 'localhost';
    const rpId = host.replace(/:\d+$/, '');
    return { rpId, origin: `${req.protocol}://${host}` };
  }

  // 등록 토큰: AES-256-GCM 으로 암호화한 승인자 정보(휴대폰 localStorage 에 보관)
  function sealToken(ap) {
    const payload = JSON.stringify({
      v: 1, id: ap.id, name: ap.name, salt: ap.salt, pinHash: ap.pinHash, mode: ap.mode,
      dev: ap.devHash || null, cred: ap.cred || null, preset: !!ap.preset, demo: !!ap.demo, createdAt: ap.createdAt, iat: Date.now()
    });
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', TOKEN_KEY, iv);
    const enc = Buffer.concat([c.update(payload, 'utf8'), c.final()]);
    return b64u(Buffer.concat([iv, c.getAuthTag(), enc]));
  }
  function openToken(token) {
    try {
      const raw = fromB64u(token);
      if (raw.length < 29) return null;
      const d = crypto.createDecipheriv('aes-256-gcm', TOKEN_KEY, raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      const json = Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
      const p = JSON.parse(json);
      return p && p.v === 1 ? p : null;
    } catch (_) { return null; }
  }
  // 토큰 → 승인자(메모리에 없으면 복원). 삭제·초기화된 승인자는 복원하지 않는다.
  function approverFromToken(token) {
    const p = openToken(token);
    if (!p || !p.id) return { error: 'badToken' };
    if (revoked.has(p.id)) return { error: 'revoked' };
    let ap = approvers.get(p.id);
    if (!ap) {
      if (!p.preset && p.createdAt < resetAt) return { error: 'revoked' };
      ap = { id: p.id, name: p.name, salt: p.salt, pinHash: p.pinHash, mode: p.mode, devHash: p.dev, cred: p.cred, preset: !!p.preset, demo: !!p.demo, createdAt: p.createdAt };
      approvers.set(ap.id, ap);
      addEvent('restored', { name: ap.name });
      emitAdmin();
    }
    return { ap };
  }

  // 체험용 승인자 이름: 체험자 1, 체험자 2, …
  function guestName() {
    const names = new Set([...approvers.values()].map(a => a.name));
    let n = 1;
    while (names.has('체험자 ' + n)) n++;
    return '체험자 ' + n;
  }
  function addEvent(code, data) {
    eventLog.push({ at: Date.now(), code, data: data || {} });
    if (eventLog.length > 100) eventLog.shift();
  }
  function approverList() {
    return [...approvers.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(a => ({ id: a.id, name: a.name, mode: a.mode, preset: !!a.preset, demo: !!a.demo, createdAt: a.createdAt }));
  }
  function effectiveRequired() {
    return Math.max(1, Math.min(account.required, Math.max(approvers.size, 1)));
  }
  function adminState() {
    return {
      account: { name: account.name, required: account.required, enrollMode: account.enrollMode },
      approvers: approverList(),
      history: history.slice().reverse(),
      events: eventLog.slice(-40).reverse(),
      persistent: SECRET_FROM_ENV
    };
  }
  function emitAdmin() { io.to('ma-admin').emit('ma-admin', adminState()); }

  // ───────────── 승인 요청 ─────────────
  function approvedCount(r) { return Object.values(r.results).filter(x => x.status === 'approved').length; }
  function requestState(r) {
    const ids = new Set([...approvers.keys(), ...Object.keys(r.results), ...r.queue, ...(r.current ? [r.current.approverId] : [])]);
    const list = [...ids].map(id => {
      const ap = approvers.get(id);
      const name = (ap && ap.name) || (r.names[id]) || '?';
      let state = 'idle', at = null;
      const res = r.results[id];
      if (res) { state = res.status; at = res.at; }
      else if (r.current && r.current.approverId === id) state = 'current';
      else if (r.queue.includes(id)) state = 'waiting';
      else if (r.viewing.has(id)) state = 'viewing';
      return { id, name, state, at };
    });
    const order = { approved: 0, current: 1, waiting: 2, viewing: 3, rejected: 4, blocked: 5, idle: 6 };
    list.sort((a, b) => (order[a.state] - order[b.state]) || ((a.at || 0) - (b.at || 0)));
    return {
      rid: r.rid, status: r.status, amount: r.amount, payee: r.payee, accountName: account.name,
      required: r.required, approved: approvedCount(r),
      current: r.current ? { id: r.current.approverId, name: r.names[r.current.approverId], fails: r.fails[r.current.approverId] || 0, turnEndsAt: r.current.endsAt } : null,
      approvers: list, createdAt: r.createdAt, expiresAt: r.expiresAt, endedAt: r.endedAt || null,
      log: r.log.slice(-30), pcInfo: r.pcInfo || null, turnMs: TURN_TTL_MS
    };
  }
  // PC 화면용 상태: 두 자리 세션 확인 번호 포함(휴대폰에는 보내지 않음)
  function pcState(r) { return Object.assign(requestState(r), { code: r.status === 'pending' ? r.code : null }); }
  function emitState(r) {
    const s = requestState(r);
    io.to(`ma-pc-${r.rid}`).emit('ma-state', pcState(r));
    io.to(`ma-req-${r.rid}`).emit('ma-state', s);
  }
  function reqLog(r, code, data) {
    r.log.push({ at: Date.now(), code, data: data || {} });
    if (r.log.length > 60) r.log.shift();
  }
  function finish(r, status) {
    r.status = status;
    r.endedAt = Date.now();
    if (r.current) { clearTimeout(r.current.timer); r.current = null; }
    r.queue = [];
    clearTimeout(r.expireTimer);
    history.push({
      rid: r.rid, amount: r.amount, payee: r.payee, required: r.required, status,
      createdAt: r.createdAt, endedAt: r.endedAt,
      approvers: Object.entries(r.results).map(([id, x]) => ({ name: r.names[id], status: x.status, at: x.at }))
    });
    if (history.length > HISTORY_MAX) history.shift();
    addEvent('request-' + status, { amount: r.amount, payee: r.payee });
    emitAdmin();
  }
  // 다음 승인자에게 차례를 넘긴다(대기열 맨 앞 → 전용 π 생성 → 그 휴대폰에만 전달)
  function advance(r) {
    if (r.status !== 'pending' || r.current) return;
    while (r.queue.length) {
      const id = r.queue.shift();
      if (r.results[id]) continue;
      startTurn(r, id);
      return;
    }
  }
  function startTurn(r, id) {
    const pi = generatePi();
    const endsAt = Date.now() + TURN_TTL_MS;
    const timer = setTimeout(() => {
      if (!r.current || r.current.approverId !== id || r.status !== 'pending') return;
      r.current = null;
      reqLog(r, 'turn-timeout', { name: r.names[id] });
      io.to(`ma-ph-${r.rid}-${id}`).emit('ma-turn-timeout');
      advance(r);
      emitState(r);
    }, TURN_TTL_MS);
    r.current = { approverId: id, pi, endsAt, timer };
    reqLog(r, 'turn', { name: r.names[id] });
    io.to(`ma-ph-${r.rid}-${id}`).emit('ma-your-turn', { pi, turnEndsAt: endsAt, fails: r.fails[id] || 0, maxFails: MAX_FAILS });
    io.to(`ma-pc-${r.rid}`).emit('ma-pad-reset');
  }
  function liveRequest(rid) {
    const r = requests.get(rid);
    if (!r) return null;
    if (r.status === 'pending' && Date.now() > r.expiresAt) { reqLog(r, 'expired'); finish(r, 'expired'); emitState(r); }
    return r;
  }
  function participant(req, res) {
    const { rid, pt } = req.body || {};
    const r = liveRequest(rid);
    if (!r) { res.status(404).json({ error: 'noRequest' }); return null; }
    const p = r.participants.get(pt);
    if (!p) { res.status(403).json({ error: 'noParticipant' }); return null; }
    return { r, id: p.approverId };
  }

  // ───────────── 화면 주소 ─────────────
  app.get('/approve', (req, res) => res.sendFile(path.join(__dirname, 'public', 'approve.html')));
  app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

  // ───────────── PC: 승인 요청 ─────────────
  app.post('/ma/request', (req, res) => {
    const amount = cleanName((req.body || {}).amount) || '5,000만 원';
    const payee = cleanName((req.body || {}).payee) || '○○상사';
    let required = parseInt((req.body || {}).required, 10);
    if (!(required >= 1)) required = effectiveRequired();
    required = Math.min(required, 20);
    const r = {
      rid: rid8(), nonce: rid8(), pcKey: rid8() + rid8(),
      amount, payee, required, status: 'pending',
      createdAt: Date.now(), expiresAt: Date.now() + REQUEST_TTL_MS,
      results: {}, fails: {}, queue: [], current: null, names: {},
      viewing: new Set(), participants: new Map(), log: [], matched: new Set(),
      pcId: (typeof (req.body || {}).pcId === 'string' && /^[a-f0-9]{8,40}$/.test(req.body.pcId)) ? req.body.pcId : null,
      pcInfo: { device: parseUA(req.headers['user-agent']), ip: maskIp(clientIpOf(req)) }
    };
    r.code = genCode(); r.candidates = trialCandidates(r.code);   // 데모 1식 두 자리 세션 확인 번호
    r.expireTimer = setTimeout(() => {
      if (r.status !== 'pending') return;
      reqLog(r, 'expired'); finish(r, 'expired'); emitState(r);
      io.to(`ma-req-${r.rid}`).emit('ma-ended', { status: 'expired' });
    }, REQUEST_TTL_MS + 500);
    requests.set(r.rid, r);
    reqLog(r, 'created', { amount, payee, required });
    addEvent('request-created', { amount, payee, required });
    emitAdmin();
    const base = `${req.protocol}://${req.get('host')}`;
    res.json({ rid: r.rid, pcKey: r.pcKey, phoneUrl: `${base}/ap.html?r=${r.rid}&n=${r.nonce}`, state: pcState(r) });
  });

  app.get('/ma/request/:rid', (req, res) => {
    const r = liveRequest(req.params.rid);
    if (!r) return res.status(404).json({ error: 'noRequest' });
    res.json(req.query.k && req.query.k === r.pcKey ? pcState(r) : requestState(r));   // 번호는 PC 키가 있을 때만
  });

  // PC(VIK)가 좌표열 제출 → 현재 차례 승인자의 π·PIN 참조정보로 검증
  app.post('/ma/submit', (req, res) => {
    const { rid, pcKey, cSequence } = req.body || {};
    const r = liveRequest(rid);
    if (!r) return res.status(404).json({ error: 'noRequest' });
    if (!pcKey || pcKey !== r.pcKey) return res.status(403).json({ error: 'notPc' });
    if (r.status !== 'pending') return res.json({ ok: false, reason: 'ended' });
    if (!r.current) return res.json({ ok: false, reason: 'noTurn' });
    if (!Array.isArray(cSequence) || cSequence.length !== PIN_LEN) return res.json({ ok: false, reason: 'badCoord' });
    const id = r.current.approverId;
    const ap = approvers.get(id);
    const cellLayout = new Array(12).fill(null);
    for (let d = 0; d < 10; d++) cellLayout[NUMERIC_INDICES[r.current.pi[d]]] = d;
    const digits = cSequence.map(i => (Number.isInteger(i) && i >= 0 && i < 12) ? cellLayout[i] : null);
    const valid = !digits.includes(null);
    const ok = !!(ap && valid && safeEqualHex(hashPin(digits.join(''), ap.salt), ap.pinHash));
    clearTimeout(r.current.timer);
    r.current = null;   // 사용한 π는 즉시 폐기
    if (ok) {
      r.results[id] = { status: 'approved', at: Date.now() };
      reqLog(r, 'approved', { name: r.names[id] });
      io.to(`ma-ph-${rid}-${id}`).emit('ma-result', { ok: true });
      if (approvedCount(r) >= r.required) {
        reqLog(r, 'done');
        finish(r, 'done');
        io.to(`ma-req-${rid}`).emit('ma-ended', { status: 'done' });
      } else {
        advance(r);
      }
    } else {
      r.fails[id] = (r.fails[id] || 0) + 1;
      if (r.fails[id] >= MAX_FAILS) {
        r.results[id] = { status: 'blocked', at: Date.now() };
        reqLog(r, 'blocked', { name: r.names[id] });
        io.to(`ma-ph-${rid}-${id}`).emit('ma-result', { ok: false, blocked: true });
        advance(r);
      } else {
        reqLog(r, 'failed', { name: r.names[id], fails: r.fails[id] });
        io.to(`ma-ph-${rid}-${id}`).emit('ma-result', { ok: false, fails: r.fails[id], maxFails: MAX_FAILS });
        startTurn(r, id);   // 같은 승인자에게 새 숫자판으로 재시도
      }
    }
    emitState(r);
    res.json({ ok, name: r.names[id], fails: r.fails[id] || 0, maxFails: MAX_FAILS, blocked: !!(r.results[id] && r.results[id].status === 'blocked') });
  });

  app.post('/ma/cancel', (req, res) => {
    const { rid, pcKey, home } = req.body || {};
    const r = liveRequest(rid);
    if (!r || pcKey !== r.pcKey) return res.status(403).json({ error: 'notPc' });
    // home: PC 홈으로 새로 시작 → 이 요청의 승인자 휴대폰들은 카메라 스캔 화면으로
    if (r.status === 'pending') {
      reqLog(r, 'cancelled'); finish(r, 'cancelled');
      io.to(`ma-req-${rid}`).emit('ma-ended', home ? { status: 'cancelled', home: true } : { status: 'cancelled' });
      emitState(r);
    } else if (home) io.to(`ma-req-${rid}`).emit('ma-ended', { status: r.status, home: true });
    res.json({ ok: true });
  });
  // 승인자 휴대폰 홈 → 그 요청을 띄운 PC를 (admin 계정 그대로) 첫 화면 새 요청으로
  app.post('/ma/home', (req, res) => {
    const { rid, pt } = req.body || {};
    const r = requests.get(rid);
    if (!r || !r.participants.has(pt)) return res.status(404).json({ error: 'noRequest' });
    if (r.pcId) io.to(`trpc-${r.pcId}`).emit('tr-home');
    res.json({ ok: true });
  });

  // ───────────── 휴대폰: 승인자 참여 ─────────────
  // 1) 등록 토큰 확인 → (WebAuthn이면) 기기 서명 확인용 챌린지 발급
  app.post('/ma/join', (req, res) => {
    const { rid, n, token } = req.body || {};
    const r = liveRequest(rid);
    if (!r || n !== r.nonce) return res.status(404).json({ error: 'noRequest' });
    if (r.status !== 'pending') return res.json({ error: 'ended', status: r.status });
    if (!token) {
      reqLog(r, 'denied-unregistered'); addEvent('denied-unregistered'); emitState(r); emitAdmin();
      return res.json({ error: 'unregistered' });
    }
    const { ap, error } = approverFromToken(token);
    if (!ap) {
      reqLog(r, 'denied-unregistered'); addEvent('denied-unregistered'); emitState(r); emitAdmin();
      return res.json({ error: error === 'revoked' ? 'revoked' : 'unregistered' });
    }
    if (ap.mode === 'webauthn' && ap.cred) {
      const challenge = crypto.randomBytes(32);
      const cid = rid8();
      challenges.set(cid, { challenge: b64u(challenge), purpose: 'join', data: { rid, approverId: ap.id }, expiresAt: Date.now() + 2 * 60 * 1000 });
      return res.json({ webauthn: { cid, challenge: b64u(challenge), credId: ap.cred.id, rpId: rpInfo(req).rpId }, name: ap.name });
    }
    // 간편 등록: 토큰 자체가 기기에 저장된 증표
    return res.json(admitParticipant(r, ap));
  });
  // 2) WebAuthn 서명 확인
  app.post('/ma/join/verify', (req, res) => {
    const { cid, credId, clientDataJSON, authenticatorData, signature, token } = req.body || {};
    const ch = challenges.get(cid);
    challenges.delete(cid);
    if (!ch || ch.purpose !== 'join' || Date.now() > ch.expiresAt) return res.json({ error: 'challenge' });
    const r = liveRequest(ch.data.rid);
    if (!r || r.status !== 'pending') return res.json({ error: 'ended' });
    const { ap } = approverFromToken(token);
    if (!ap || ap.id !== ch.data.approverId || !ap.cred || credId !== ap.cred.id) {
      reqLog(r, 'denied-device'); addEvent('denied-device'); emitState(r); emitAdmin();
      return res.json({ error: 'device' });
    }
    const v = verifyAssertion({ cred: ap.cred, challenge: ch.challenge, clientDataJSON, authenticatorData, signature, ...rpInfo(req) });
    if (!v.ok) {
      reqLog(r, 'denied-device', { name: ap.name }); addEvent('denied-device', { name: ap.name, why: v.why }); emitState(r); emitAdmin();
      return res.json({ error: 'device', why: v.why });
    }
    if (typeof v.signCount === 'number' && v.signCount > 0) ap.cred.signCount = v.signCount;
    res.json(admitParticipant(r, ap));
  });
  function admitParticipant(r, ap) {
    r.names[ap.id] = ap.name;
    const done = r.results[ap.id];
    const pt = rid8() + rid8();
    r.participants.set(pt, { approverId: ap.id });
    if (!done) r.viewing.add(ap.id);
    reqLog(r, 'scanned', { name: ap.name });
    emitState(r);
    return { pt, approver: { id: ap.id, name: ap.name, mode: ap.mode, demo: !!ap.demo }, already: done ? done.status : null, token: sealToken(ap), state: requestState(r), candidates: r.candidates, matched: r.matched.has(ap.id) };
  }
  // 3) [승인 진행] → 대기열에 넣고 차례가 되면 전용 π 전달
  app.post('/ma/ready', (req, res) => {
    const p = participant(req, res); if (!p) return;
    const { r, id } = p;
    if (r.status !== 'pending') return res.json({ error: 'ended', status: r.status });
    if (r.results[id]) return res.json({ error: 'already', status: r.results[id].status });
    // 세션 확인 번호(한 번 맞히면 이 요청에서는 다시 묻지 않음)
    if (!r.matched.has(id)) {
      if (Number((req.body || {}).pick) !== r.code) { reqLog(r, 'mismatch', { name: r.names[id] }); emitState(r); return res.json({ ok: false, mismatch: true }); }
      r.matched.add(id); reqLog(r, 'matched', { name: r.names[id] });
    }
    r.viewing.delete(id);
    if (!(r.current && r.current.approverId === id) && !r.queue.includes(id)) r.queue.push(id);
    advance(r);
    emitState(r);
    const mine = r.current && r.current.approverId === id;
    res.json({ ok: true, turn: mine ? { pi: r.current.pi, turnEndsAt: r.current.endsAt, fails: r.fails[id] || 0, maxFails: MAX_FAILS } : null, position: mine ? 0 : r.queue.indexOf(id) + 1 });
  });
  // [반려] → 요청 전체 반려(정책: 승인자 한 명이 반려하면 요청 종료)
  app.post('/ma/reject', (req, res) => {
    const p = participant(req, res); if (!p) return;
    const { r, id } = p;
    if (r.status !== 'pending') return res.json({ error: 'ended' });
    r.results[id] = { status: 'rejected', at: Date.now() };
    reqLog(r, 'rejected', { name: r.names[id] });
    finish(r, 'rejected');
    io.to(`ma-req-${r.rid}`).emit('ma-ended', { status: 'rejected', by: r.names[id] });
    emitState(r);
    res.json({ ok: true });
  });
  // 휴대폰 화면을 닫거나 [취소] → 대기열·차례에서 빠짐
  app.post('/ma/leave', (req, res) => {
    const p = participant(req, res); if (!p) return;
    const { r, id } = p;
    r.viewing.delete(id);
    r.queue = r.queue.filter(x => x !== id);
    if (r.current && r.current.approverId === id) { clearTimeout(r.current.timer); r.current = null; reqLog(r, 'left', { name: r.names[id] }); advance(r); }
    emitState(r);
    res.json({ ok: true });
  });

  // 등록 기기 확인(토큰만으로 서버에 승인자 복원 — 서버 재시작 후 대비)
  app.post('/ma/hello', (req, res) => {
    const { token } = req.body || {};
    const { ap, error } = token ? approverFromToken(token) : { error: 'unregistered' };
    if (!ap) return res.json({ error: error === 'revoked' ? 'revoked' : 'unregistered' });
    res.json({ approver: { id: ap.id, name: ap.name, mode: ap.mode, preset: !!ap.preset, demo: !!ap.demo }, token: sealToken(ap) });
  });

  // ───────────── 현장 등록 ─────────────
  app.get('/ma/enroll/info', (req, res) => {
    const e = enrollCodes.get(req.query.e);
    if (!e || Date.now() > e.expiresAt) return res.json({ error: 'expired' });
    res.json({ mode: account.enrollMode, pinLen: PIN_LEN, accountName: account.name });
  });
  // WebAuthn 등록 옵션
  app.post('/ma/enroll/options', (req, res) => {
    const { e, name, demo } = req.body || {};
    const ec = enrollCodes.get(e);
    if (!ec || Date.now() > ec.expiresAt) return res.json({ error: 'expired' });
    const nm = demo ? 'VTK Demo Guest' : cleanName(name);
    if (!nm) return res.json({ error: 'name' });
    const challenge = crypto.randomBytes(32);
    const userId = crypto.randomBytes(16);
    const cid = rid8();
    challenges.set(cid, { challenge: b64u(challenge), purpose: 'enroll', data: { e }, expiresAt: Date.now() + 3 * 60 * 1000 });
    res.json({ cid, challenge: b64u(challenge), userId: b64u(userId), rpId: rpInfo(req).rpId, rpName: 'VTK Demo 2' });
  });
  // 등록 완료(WebAuthn 또는 간편)
  app.post('/ma/enroll/complete', (req, res) => {
    const { e, mode, cid, credId, clientDataJSON, attestationObject, demo } = req.body || {};
    let { name, pin } = req.body || {};
    const ec = enrollCodes.get(e);
    if (!ec || Date.now() > ec.expiresAt) return res.json({ error: 'expired' });
    if (demo) { name = guestName(); pin = DEMO_PIN; }   // 체험용: 이름 자동, PIN 2468 고정
    const nm = cleanName(name);
    if (!nm) return res.json({ error: 'name' });
    if (!new RegExp('^\\d{' + PIN_LEN + '}$').test(String(pin || ''))) return res.json({ error: 'pin' });
    const salt = crypto.randomBytes(16).toString('hex');
    const ap = { id: rid8(), name: nm, salt, pinHash: hashPin(pin, salt), mode: 'simple', devHash: null, cred: null, preset: false, demo: !!demo, createdAt: Date.now() };
    if (mode === 'webauthn') {
      const ch = challenges.get(cid);
      challenges.delete(cid);
      if (!ch || ch.purpose !== 'enroll' || ch.data.e !== e || Date.now() > ch.expiresAt) return res.json({ error: 'challenge' });
      const v = verifyRegistration({ challenge: ch.challenge, clientDataJSON, attestationObject, ...rpInfo(req) });
      if (!v.ok) { addEvent('enroll-failed', { name: nm, why: v.why }); emitAdmin(); return res.json({ error: 'webauthn', why: v.why }); }
      if (credId && credId !== v.cred.id) return res.json({ error: 'webauthn', why: 'credId' });
      ap.mode = 'webauthn';
      ap.cred = v.cred;
    } else {
      ap.devHash = crypto.randomBytes(16).toString('hex');   // 간편 등록: 기기에 저장되는 무작위 기기 ID
    }
    approvers.set(ap.id, ap);
    addEvent('enrolled', { name: nm, mode: ap.mode });
    emitAdmin();
    res.json({ ok: true, token: sealToken(ap), approver: { id: ap.id, name: ap.name, mode: ap.mode, demo: !!ap.demo } });
  });

  // ───────────── 관리 화면 ─────────────
  app.get('/ma/admin/state', (req, res) => res.json(adminState()));
  app.post('/ma/admin/enroll-qr', (req, res) => {
    const code = rid8();
    const expiresAt = Date.now() + ENROLL_TTL_MS;
    enrollCodes.set(code, { expiresAt });
    for (const [k, v] of enrollCodes) if (Date.now() > v.expiresAt) enrollCodes.delete(k);
    const base = `${req.protocol}://${req.get('host')}`;
    res.json({ url: `${base}/enroll.html?e=${code}`, expiresAt });
  });
  app.post('/ma/admin/settings', (req, res) => {
    const { required, enrollMode } = req.body || {};
    const n = parseInt(required, 10);
    if (n >= 1 && n <= 20) account.required = n;
    if (enrollMode === 'webauthn' || enrollMode === 'simple') account.enrollMode = enrollMode;
    addEvent('settings', { required: account.required, enrollMode: account.enrollMode });
    emitAdmin();
    res.json({ ok: true, account });
  });
  app.post('/ma/admin/preset', (req, res) => {
    const ap = approvers.get((req.body || {}).id);
    if (!ap) return res.status(404).json({ error: 'none' });
    ap.preset = !!(req.body || {}).preset;
    emitAdmin();
    res.json({ ok: true });
  });
  app.post('/ma/admin/delete', (req, res) => {
    const ap = approvers.get((req.body || {}).id);
    if (!ap) return res.status(404).json({ error: 'none' });
    approvers.delete(ap.id);
    revoked.add(ap.id);
    addEvent('deleted', { name: ap.name });
    emitAdmin();
    res.json({ ok: true });
  });
  app.post('/ma/admin/reset', (req, res) => {
    resetAt = Date.now();
    for (const [id, ap] of approvers) if (!ap.preset) { approvers.delete(id); revoked.add(id); }
    for (const r of requests.values()) if (r.status === 'pending') { finish(r, 'cancelled'); io.to(`ma-req-${r.rid}`).emit('ma-ended', { status: 'cancelled' }); emitState(r); }
    history.length = 0;
    enrollCodes.clear();
    addEvent('reset');
    emitAdmin();
    res.json({ ok: true });
  });

  // ═════════════ 체험 모드 다중 승인 (등록 없이 · 데모 1식 두 자리 세션 확인 번호) ═════════════
  // PC에 QR + 두 자리 확인 번호 → 참여자가 스캔해 후보 3개 중 같은 번호 선택 → 그 사람 휴대폰에 VNK + 임시번호
  // → PC VIK로 위치 입력 → 승인. 참여자마다 확인 번호가 새로 바뀌고, 필요 인원이 모두 승인하면 최종 승인.
  const TRIAL_TURN_MS = 60 * 1000;       // 참여자 1명 입력 제한(1분)
  const trials = new Map();              // rid → trial request
  const genCode = () => 10 + crypto.randomInt(0, 90);
  function trialCandidates(code) {
    const set = new Set([code]);
    while (set.size < 3) set.add(genCode());
    const arr = [...set];
    for (let i = arr.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }
  function trialState(r) {
    const list = r.done.map(x => ({ id: x.did, name: x.name, state: x.state, at: x.at }));
    if (r.current) list.push({ id: r.current.did, name: r.current.name, state: 'current', at: null });
    return {
      mode: 'trial', rid: r.rid, status: r.status, amount: r.amount, payee: r.payee, accountName: account.name,
      required: r.required, approved: r.done.filter(x => x.state === 'approved').length,
      current: r.current ? { id: r.current.did, name: r.current.name, fails: r.current.fails, turnEndsAt: r.current.endsAt } : null,
      approvers: list, createdAt: r.createdAt, expiresAt: r.expiresAt, endedAt: r.endedAt || null, log: r.log.slice(-30),
      pcInfo: r.pcInfo || null, turnMs: TRIAL_TURN_MS
    };
  }
  function trialEmit(r) {
    io.to(`tr-pc-${r.rid}`).emit('ma-state', Object.assign(trialState(r), { code: r.status === 'pending' && !r.current ? r.code : null }));
    io.to(`tr-req-${r.rid}`).emit('tr-state', trialState(r));
  }
  function trialNewCode(r) { let c; do { c = genCode(); } while (c === r.code); r.code = c; r.candidates = trialCandidates(c); }   // 참여자마다 새 번호
  function trialFinish(r, status, extra) {
    r.status = status; r.endedAt = Date.now();
    if (r.current) { clearTimeout(r.current.timer); r.current = null; }
    clearTimeout(r.expireTimer);
    history.push({ rid: r.rid, trial: true, amount: r.amount, payee: r.payee, required: r.required, status, createdAt: r.createdAt, endedAt: r.endedAt,
      approvers: r.done.map(x => ({ name: x.name, status: x.state, at: x.at })) });
    if (history.length > HISTORY_MAX) history.shift();
    addEvent('request-' + status, { amount: r.amount, payee: r.payee });
    emitAdmin();
    io.to(`tr-req-${r.rid}`).emit('tr-ended', Object.assign({ status }, extra || {}));
  }
  // 체험 모드 임시번호: 참여자(스캔)마다 새로 — 숫자가 겹치지 않는 4자리, 1234 같은 연속 번호 제외(데모 1 사용성 연구와 같은 규칙)
  function trialPin() {
    for (;;) { const d = generatePi().slice(0, 4).join(''); if (!'0123456789'.includes(d) && !'9876543210'.includes(d)) return d; }
  }
  function trialStartTurn(r, did, name, fails, keepPin) {
    const endsAt = Date.now() + TRIAL_TURN_MS;
    const pi = generatePi();
    const pin = keepPin || trialPin();   // 같은 차례에서 다시 입력할 때는 같은 임시번호
    const timer = setTimeout(() => {
      if (!r.current || r.current.did !== did || r.status !== 'pending') return;
      r.current = null; trialNewCode(r);
      reqLog(r, 'turn-timeout', { name });
      io.to(`tr-ph-${r.rid}-${did}`).emit('tr-timeout');
      io.to(`tr-req-${r.rid}`).emit('tr-free');
      trialEmit(r);
    }, TRIAL_TURN_MS);
    r.current = { did, name, pi, pin, endsAt, timer, fails: fails || 0 };
    reqLog(r, 'turn', { name });
    io.to(`tr-pc-${r.rid}`).emit('ma-pad-reset');
    return { pi, turnEndsAt: endsAt, fails: fails || 0, maxFails: MAX_FAILS, hint: pin, name };
  }
  function trialLive(rid) {
    const r = trials.get(rid);
    if (r && r.status === 'pending' && Date.now() > r.expiresAt) { reqLog(r, 'expired'); trialFinish(r, 'expired'); trialEmit(r); }
    return r;
  }
  const cleanDid = (s) => String(s || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 40);

  app.post('/ma/trial/request', (req, res) => {
    const b = req.body || {};
    let required = parseInt(b.required, 10); if (!(required >= 1 && required <= 10)) required = 2;
    const r = {
      rid: rid8(), nonce: rid8(), pcKey: rid8() + rid8(),
      amount: cleanName(b.amount) || '5,000만 원', payee: cleanName(b.payee) || '○○상사', required,
      status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + REQUEST_TTL_MS,
      done: [], current: null, seq: 0, log: [], names: {},
      pcId: (typeof b.pcId === 'string' && /^[a-f0-9]{8,40}$/.test(b.pcId)) ? b.pcId : null,
      pcInfo: { device: parseUA(req.headers['user-agent']), ip: maskIp(clientIpOf(req)) }
    };
    trialNewCode(r);
    r.expireTimer = setTimeout(() => { if (r.status === 'pending') { reqLog(r, 'expired'); trialFinish(r, 'expired'); trialEmit(r); } }, REQUEST_TTL_MS + 500);
    trials.set(r.rid, r);
    reqLog(r, 'created', { amount: r.amount, payee: r.payee, required });
    addEvent('request-created', { amount: r.amount, payee: r.payee, required });
    emitAdmin();
    const base = `${req.protocol}://${req.get('host')}`;
    res.json({ rid: r.rid, pcKey: r.pcKey, phoneUrl: `${base}/tr.html?r=${r.rid}&n=${r.nonce}`, state: Object.assign(trialState(r), { code: r.code }) });
  });
  app.get('/ma/trial/request/:rid', (req, res) => {
    const r = trialLive(req.params.rid);
    if (!r) return res.status(404).json({ error: 'noRequest' });
    const isPc = req.query.k && req.query.k === r.pcKey;   // 번호는 PC 키가 있을 때만
    res.json(Object.assign(trialState(r), { code: isPc && r.status === 'pending' && !r.current ? r.code : null }));
  });
  // 휴대폰 참여: 차례가 비어 있으면 확인 번호 후보 3개를 준다
  app.post('/ma/trial/join', (req, res) => {
    const { rid, n } = req.body || {};
    const did = cleanDid((req.body || {}).did);
    const r = trialLive(rid);
    if (!r || n !== r.nonce || !did) return res.json({ error: 'noRequest' });
    const info = trialState(r);
    if (r.status !== 'pending') return res.json({ error: 'ended', status: r.status, state: info });
    const mine = r.done.find(x => x.did === did);
    if (mine) return res.json({ error: mine.state === 'approved' ? 'already' : 'blocked', name: mine.name, state: info });
    if (r.current && r.current.did !== did) return res.json({ wait: true, state: info });
    if (r.current && r.current.did === did) return res.json({ turn: { pi: r.current.pi, turnEndsAt: r.current.endsAt, fails: r.current.fails, maxFails: MAX_FAILS, hint: r.current.pin, name: r.current.name }, state: info });
    res.json({ candidates: r.candidates, state: info });
  });
  // 확인 번호 선택 → 맞으면 그 참여자 차례 시작(전용 숫자판 + 임시번호)
  app.post('/ma/trial/match', (req, res) => {
    const { rid, n, pick } = req.body || {};
    const did = cleanDid((req.body || {}).did);
    const r = trialLive(rid);
    if (!r || n !== r.nonce || !did) return res.json({ error: 'noRequest' });
    if (r.status !== 'pending') return res.json({ error: 'ended', status: r.status });
    if (r.done.find(x => x.did === did)) return res.json({ error: 'already' });
    if (r.current) return res.json(r.current.did === did ? { ok: true, turn: { pi: r.current.pi, turnEndsAt: r.current.endsAt, fails: r.current.fails, maxFails: MAX_FAILS, hint: r.current.pin, name: r.current.name } } : { wait: true });
    if (Number(pick) !== r.code) { reqLog(r, 'mismatch'); trialEmit(r); return res.json({ ok: false, mismatch: true }); }
    const name = r.names[did] || (r.names[did] = ('참여자 ' + (++r.seq)));
    reqLog(r, 'matched', { name });
    const turn = trialStartTurn(r, did, name, 0);
    trialEmit(r);
    res.json({ ok: true, turn });
  });
  // PC(VIK) 좌표 제출 → 현재 참여자의 숫자판으로 되돌려 임시번호와 비교
  app.post('/ma/trial/submit', (req, res) => {
    const { rid, pcKey, cSequence } = req.body || {};
    const r = trialLive(rid);
    if (!r) return res.status(404).json({ error: 'noRequest' });
    if (pcKey !== r.pcKey) return res.status(403).json({ error: 'notPc' });
    if (r.status !== 'pending' || !r.current) return res.json({ ok: false, reason: 'noTurn' });
    if (!Array.isArray(cSequence) || cSequence.length !== PIN_LEN) return res.json({ ok: false, reason: 'badCoord' });
    const cur = r.current;
    const cellLayout = new Array(12).fill(null);
    for (let d = 0; d < 10; d++) cellLayout[NUMERIC_INDICES[cur.pi[d]]] = d;
    const digits = cSequence.map(i => (Number.isInteger(i) && i >= 0 && i < 12) ? cellLayout[i] : null);
    const ok = !digits.includes(null) && digits.join('') === cur.pin;
    clearTimeout(cur.timer);
    r.current = null;   // 사용한 숫자판 폐기
    let blocked = false, fails = cur.fails;
    if (ok) {
      r.done.push({ did: cur.did, name: cur.name, state: 'approved', at: Date.now() });
      reqLog(r, 'approved', { name: cur.name });
      io.to(`tr-ph-${rid}-${cur.did}`).emit('tr-result', { ok: true });
      if (r.done.filter(x => x.state === 'approved').length >= r.required) { reqLog(r, 'done'); trialFinish(r, 'done'); }
      else { trialNewCode(r); io.to(`tr-req-${rid}`).emit('tr-free'); }
    } else {
      fails = cur.fails + 1;
      if (fails >= MAX_FAILS) {
        blocked = true;
        r.done.push({ did: cur.did, name: cur.name, state: 'blocked', at: Date.now() });
        reqLog(r, 'blocked', { name: cur.name });
        io.to(`tr-ph-${rid}-${cur.did}`).emit('tr-result', { ok: false, blocked: true });
        trialNewCode(r); io.to(`tr-req-${rid}`).emit('tr-free');
      } else {
        reqLog(r, 'failed', { name: cur.name, fails });
        const turn = trialStartTurn(r, cur.did, cur.name, fails, cur.pin);
        io.to(`tr-ph-${rid}-${cur.did}`).emit('tr-result', { ok: false, fails, maxFails: MAX_FAILS, turn });
      }
    }
    trialEmit(r);
    res.json({ ok, name: cur.name, fails, maxFails: MAX_FAILS, blocked });
  });
  app.post('/ma/trial/cancel', (req, res) => {
    const { rid, pcKey, home } = req.body || {};
    const r = trialLive(rid);
    if (!r || pcKey !== r.pcKey) return res.status(403).json({ error: 'notPc' });
    // home: 홈 버튼으로 새로 시작 → 이 요청의 휴대폰들은 카메라 스캔 화면으로
    if (r.status === 'pending') { reqLog(r, 'cancelled'); trialFinish(r, 'cancelled', home ? { home: true } : null); trialEmit(r); }
    else if (home) io.to(`tr-req-${r.rid}`).emit('tr-ended', { status: r.status, home: true });
    res.json({ ok: true });
  });
  // 휴대폰 홈 버튼 → 그 요청을 띄운 PC를 첫 화면(새 요청)으로. PC가 새로고침돼도 PC 표시(pcId)로 찾아감
  app.post('/ma/trial/home', (req, res) => {
    const { rid, n } = req.body || {};
    const r = trials.get(rid);
    if (!r || n !== r.nonce) return res.status(404).json({ error: 'noRequest' });
    if (r.pcId) io.to(`trpc-${r.pcId}`).emit('tr-home');
    res.json({ ok: true });
  });
  // 휴대폰 화면을 닫거나 [취소] → 차례 반납
  app.post('/ma/trial/leave', (req, res) => {
    const { rid, n } = req.body || {};
    const did = cleanDid((req.body || {}).did);
    const r = trialLive(rid);
    if (r && n === r.nonce && r.status === 'pending' && r.current && r.current.did === did) {
      clearTimeout(r.current.timer);
      reqLog(r, 'left', { name: r.current.name });
      r.current = null; trialNewCode(r);
      io.to(`tr-req-${rid}`).emit('tr-free');
      trialEmit(r);
    }
    res.json({ ok: true });
  });
  setInterval(() => { const now = Date.now(); for (const [k, r] of trials) if (r.status !== 'pending' && now - r.endedAt > 60 * 60 * 1000) trials.delete(k); }, 5 * 60 * 1000);

  // ───────────── 소켓 ─────────────
  io.on('connection', (socket) => {
    socket.on('ma-join-pc', ({ rid, pcKey }) => {
      const r = requests.get(rid);
      if (r && pcKey === r.pcKey) { socket.join(`ma-pc-${rid}`); socket.emit('ma-state', pcState(r)); }
    });
    socket.on('ma-join-phone', ({ rid, pt }) => {
      const r = requests.get(rid);
      const p = r && r.participants.get(pt);
      if (p) { socket.join(`ma-req-${rid}`); socket.join(`ma-ph-${rid}-${p.approverId}`); socket.emit('ma-state', requestState(r)); }
    });
    socket.on('tr-pc-hello', ({ pcId } = {}) => { if (typeof pcId === 'string' && /^[a-f0-9]{8,40}$/.test(pcId)) socket.join(`trpc-${pcId}`); });
    socket.on('tr-join-pc', ({ rid, pcKey }) => {
      const r = trials.get(rid);
      if (r && pcKey === r.pcKey) { socket.join(`tr-pc-${rid}`); socket.emit('ma-state', Object.assign(trialState(r), { code: r.status === 'pending' && !r.current ? r.code : null })); }
    });
    socket.on('tr-join-phone', ({ rid, n, did }) => {
      const r = trials.get(rid);
      did = cleanDid(did);
      if (r && n === r.nonce && did) { socket.join(`tr-req-${rid}`); socket.join(`tr-ph-${rid}-${did}`); }
    });
    socket.on('ma-join-admin', () => { socket.join('ma-admin'); socket.emit('ma-admin', adminState()); });
  });

  // 오래된 요청·챌린지 정리
  setInterval(() => {
    const now = Date.now();
    for (const [rid, r] of requests) if (r.status !== 'pending' && now - (r.endedAt || r.createdAt) > 60 * 60 * 1000) requests.delete(rid);
    for (const [k, v] of challenges) if (now > v.expiresAt) challenges.delete(k);
  }, 5 * 60 * 1000);

  console.log(`[MultiApproval] 다자 승인 확장 준비됨 (/approve, /admin) · 등록 토큰 키: ${SECRET_FROM_ENV ? 'DEMO_SECRET 사용(재시작 후 유지)' : '임시 키(재시작 시 재등록 필요)'}`);
};

// ════════════════ WebAuthn 최소 검증(외부 라이브러리 없이) ════════════════

// 최소 CBOR 디코더(WebAuthn attestationObject · COSE 키에 필요한 형식만)
function cborDecode(buf, pos = 0) {
  const ib = buf[pos++];
  const major = ib >> 5;
  let ai = ib & 0x1f;
  let len;
  if (ai < 24) len = ai;
  else if (ai === 24) { len = buf[pos]; pos += 1; }
  else if (ai === 25) { len = buf.readUInt16BE(pos); pos += 2; }
  else if (ai === 26) { len = buf.readUInt32BE(pos); pos += 4; }
  else if (ai === 27) { len = Number(buf.readBigUInt64BE(pos)); pos += 8; }
  else throw new Error('cbor: unsupported length');
  switch (major) {
    case 0: return { value: len, pos };
    case 1: return { value: -1 - len, pos };
    case 2: return { value: buf.subarray(pos, pos + len), pos: pos + len };
    case 3: return { value: buf.subarray(pos, pos + len).toString('utf8'), pos: pos + len };
    case 4: { const arr = []; for (let i = 0; i < len; i++) { const d = cborDecode(buf, pos); arr.push(d.value); pos = d.pos; } return { value: arr, pos }; }
    case 5: { const m = new Map(); for (let i = 0; i < len; i++) { const k = cborDecode(buf, pos); const v = cborDecode(buf, k.pos); m.set(k.value, v.value); pos = v.pos; } return { value: m, pos }; }
    case 7: { if (ai === 20) return { value: false, pos }; if (ai === 21) return { value: true, pos }; if (ai === 22) return { value: null, pos }; throw new Error('cbor: unsupported simple'); }
    default: throw new Error('cbor: unsupported major ' + major);
  }
}
function parseAuthData(ad) {
  if (ad.length < 37) throw new Error('authData short');
  const out = { rpIdHash: ad.subarray(0, 32), flags: ad[32], signCount: ad.readUInt32BE(33) };
  if (out.flags & 0x40) {
    let p = 37 + 16;
    const idLen = ad.readUInt16BE(p); p += 2;
    out.credId = ad.subarray(p, p + idLen); p += idLen;
    const k = cborDecode(ad, p);
    out.coseKey = k.value;
  }
  return out;
}
function coseToJwk(m) {
  const kty = m.get(1), alg = m.get(3);
  if (kty === 2 && m.get(-1) === 1) {
    return { alg: alg || -7, jwk: { kty: 'EC', crv: 'P-256', x: Buffer.from(m.get(-2)).toString('base64url'), y: Buffer.from(m.get(-3)).toString('base64url') } };
  }
  if (kty === 3) {
    return { alg: alg || -257, jwk: { kty: 'RSA', n: Buffer.from(m.get(-1)).toString('base64url'), e: Buffer.from(m.get(-2)).toString('base64url') } };
  }
  throw new Error('unsupported key');
}
function checkClientData(clientDataJSON, type, challenge, origin) {
  const cd = JSON.parse(Buffer.from(String(clientDataJSON || ''), 'base64url').toString('utf8'));
  if (cd.type !== type) throw new Error('type');
  if (cd.challenge !== challenge) throw new Error('challenge');
  if (cd.origin !== origin) throw new Error('origin');
  return cd;
}
function verifyRegistration({ challenge, clientDataJSON, attestationObject, rpId, origin }) {
  try {
    checkClientData(clientDataJSON, 'webauthn.create', challenge, origin);
    const att = cborDecode(Buffer.from(String(attestationObject || ''), 'base64url')).value;
    const ad = parseAuthData(Buffer.from(att.get('authData')));
    if (!ad.rpIdHash.equals(crypto.createHash('sha256').update(rpId).digest())) throw new Error('rpId');
    if (!(ad.flags & 0x01)) throw new Error('userPresence');
    if (!(ad.flags & 0x04)) throw new Error('userVerification');
    if (!ad.credId || !ad.coseKey) throw new Error('noCredential');
    const { alg, jwk } = coseToJwk(ad.coseKey);
    crypto.createPublicKey({ key: jwk, format: 'jwk' });   // 키 형식 확인
    return { ok: true, cred: { id: Buffer.from(ad.credId).toString('base64url'), jwk, alg, signCount: ad.signCount } };
  } catch (e) { return { ok: false, why: e.message }; }
}
function verifyAssertion({ cred, challenge, clientDataJSON, authenticatorData, signature, rpId, origin }) {
  try {
    checkClientData(clientDataJSON, 'webauthn.get', challenge, origin);
    const adBuf = Buffer.from(String(authenticatorData || ''), 'base64url');
    const ad = parseAuthData(adBuf);
    if (!ad.rpIdHash.equals(crypto.createHash('sha256').update(rpId).digest())) throw new Error('rpId');
    if (!(ad.flags & 0x01)) throw new Error('userPresence');
    if (!(ad.flags & 0x04)) throw new Error('userVerification');
    const cdHash = crypto.createHash('sha256').update(Buffer.from(String(clientDataJSON), 'base64url')).digest();
    const data = Buffer.concat([adBuf, cdHash]);
    const key = crypto.createPublicKey({ key: cred.jwk, format: 'jwk' });
    const sig = Buffer.from(String(signature || ''), 'base64url');
    const ok = cred.alg === -257
      ? crypto.verify('sha256', data, key, sig)
      : crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, sig);
    if (!ok) throw new Error('signature');
    if (cred.signCount && ad.signCount && ad.signCount <= cred.signCount) throw new Error('signCount');
    return { ok: true, signCount: ad.signCount };
  } catch (e) { return { ok: false, why: e.message }; }
}
module.exports._test = { cborDecode, verifyRegistration, verifyAssertion };
