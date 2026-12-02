/**
 * Aurora Trades - Multi-device server with PERSISTENT storage
 * Uses PostgreSQL when DATABASE_URL is set (required on Render free tier)
 * Falls back to data.json only for local testing
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const url = require('url');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const PUBLIC_DIR = __dirname;
const REF_REWARD = 850;
const DATABASE_URL = process.env.DATABASE_URL || '';

let pg = null;
let pool = null;

const VIP = [
  { level: 1, price: 6500, daily: 932, name: 'VIP 1' },
  { level: 2, price: 8500, daily: 1800, name: 'VIP 2' },
  { level: 3, price: 12000, daily: 2500, name: 'VIP 3' },
  { level: 4, price: 15000, daily: 3200, name: 'VIP 4' }
];

function hash(pw) { return crypto.createHash('sha256').update(String(pw)).digest('hex'); }
function uid(p) { return (p || 'id') + '_' + crypto.randomBytes(6).toString('hex'); }
function today() { return new Date().toISOString().slice(0, 10); }
function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
}
function parseBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
  });
}
function safeUser(u) {
  if (!u) return null;
  const { password, ...rest } = u;
  return rest;
}
function vipDaily(level) {
  const v = VIP.find(x => x.level === level);
  return v ? v.daily : 0;
}
function resetDaily(u) {
  if (u.lastTaskDate !== today()) { u.lastTaskDate = today(); u.tasksToday = 0; u.todayEarnings = 0; }
}

// ---------- FILE STORE (local only) ----------
function fileLoad() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {}
  return { users: [], transactions: [], withdrawals: [], referrals: [], announcements: [], completedTasks: [], vipRequests: [], chats: [], paymentAccounts: [], blockedPhones: [], notifications: [], adminAlerts: [] };
}
function fileSave(db) { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }

// ---------- PG STORE ----------
async function pgInit() {
  if (!DATABASE_URL) return false;
  try {
    pg = require('pg');
    pool = new pg.Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    const r = await pool.query(`SELECT value FROM kv WHERE key = 'db'`);
    if (r.rows.length === 0) {
      const empty = { users: [], transactions: [], withdrawals: [], referrals: [], announcements: [], completedTasks: [], vipRequests: [], chats: [], paymentAccounts: [], blockedPhones: [], notifications: [], adminAlerts: [] };
      await pool.query(`INSERT INTO kv (key, value) VALUES ('db', $1)`, [JSON.stringify(empty)]);
    }
    console.log('PostgreSQL connected – data will persist');
    return true;
  } catch (e) {
    console.error('Postgres init failed, falling back to file:', e.message);
    pool = null;
    return false;
  }
}

async function loadDB() {
  if (pool) {
    const r = await pool.query(`SELECT value FROM kv WHERE key = 'db'`);
    if (r.rows.length) {
      const v = r.rows[0].value;
      return typeof v === 'string' ? JSON.parse(v) : v;
    }
  }
  return fileLoad();
}

async function saveDB(db) {
  if (pool) {
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ('db', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [JSON.stringify(db)]
    );
  } else {
    fileSave(db);
  }
}

async function ensureAdmin(db) {
  if (!db.users.some(u => u.role === 'admin')) {
    db.users.push({
      id: 'admin_main', phone: '08000000001', name: 'Control Admin',
      password: hash('control2026'), balance: 0, totalEarnings: 0, todayEarnings: 0,
      completedTasks: 0, vipLevel: 4, referralCode: 'ADMIN', referredBy: null,
      bank: {}, role: 'admin', status: 'active', lastTaskDate: null, tasksToday: 0,
      createdAt: new Date().toISOString(), lastActive: null, hideBalance: false, withdrawUnlocked: true, withdrawUnlockCode: null
    });
    await saveDB(db);
  }
}


function normalizeDB(db) {
  if (!db.vipRequests) db.vipRequests = [];
  if (!db.chats) db.chats = [];
  if (!db.paymentAccounts) db.paymentAccounts = [];
  if (!db.completedTasks) db.completedTasks = [];
  if (!db.announcements) db.announcements = [];
  if (!db.blockedPhones) db.blockedPhones = [];
  if (!db.notifications) db.notifications = [];
  if (!db.adminAlerts) db.adminAlerts = [];
  if (!db.pushSubs) db.pushSubs = [];
  if (!db.waRequests) db.waRequests = [];
  return db;
}
function pushNotif(db, userId, title, body, type) {
  db.notifications.push({ id: uid('n'), userId, title, body, type: type || 'info', read: false, date: new Date().toISOString() });
}
function pushAdminAlert(db, title, body, type) {
  db.adminAlerts.push({ id: uid('aa'), title, body, type: type || 'info', read: false, date: new Date().toISOString() });
  if (db.adminAlerts.length > 100) db.adminAlerts = db.adminAlerts.slice(-100);
  // fire-and-forget web push
  setTimeout(() => sendWebPush(db, title, body).catch(() => {}), 0);
}
let webpush = null;
let vapidPublic = process.env.VAPID_PUBLIC || '';
let vapidPrivate = process.env.VAPID_PRIVATE || '';
try {
  webpush = require('web-push');
  if (!vapidPublic || !vapidPrivate) {
    const fs = require('fs');
    const vp = path.join(__dirname, 'vapid.json');
    if (fs.existsSync(vp)) {
      const k = JSON.parse(fs.readFileSync(vp, 'utf8'));
      vapidPublic = k.publicKey; vapidPrivate = k.privateKey;
    } else {
      const k = webpush.generateVAPIDKeys();
      vapidPublic = k.publicKey; vapidPrivate = k.privateKey;
      try { fs.writeFileSync(vp, JSON.stringify(k)); } catch (e) {}
    }
  }
  webpush.setVapidDetails('mailto:auroratradess@gmail.com', vapidPublic, vapidPrivate);
  console.log('Web Push ready');
} catch (e) {
  console.log('Web Push not available:', e.message);
}
async function sendWebPush(db, title, body) {
  if (!webpush || !(db.pushSubs || []).length) return;
  const payload = JSON.stringify({ title: title || 'Aurora Admin', body: body || '', url: '/admin.html' });
  const alive = [];
  for (const sub of db.pushSubs) {
    try {
      await webpush.sendNotification(sub, payload);
      alive.push(sub);
    } catch (e) {
      if (e.statusCode !== 410 && e.statusCode !== 404) alive.push(sub);
    }
  }
  if (alive.length !== db.pushSubs.length) {
    db.pushSubs = alive;
    await saveDB(db);
  }
}

function payReferral(db, userId) {
  const ref = db.referrals.find(r => r.referredId === userId && !r.credited);
  if (!ref) return null;
  const referrer = db.users.find(x => x.id === ref.referrerId);
  if (!referrer) return null;
  ref.credited = true; ref.reward = REF_REWARD; ref.status = 'paid';
  referrer.balance += REF_REWARD; referrer.totalEarnings += REF_REWARD;
  db.transactions.push({ id: uid('tx'), userId: referrer.id, type: 'referral_bonus', amount: REF_REWARD, status: 'success', date: new Date().toISOString(), ref: 'RF-' + Date.now() });
  return referrer.name;
}

async function handleAPI(req, res, pathname) {
  let db = normalizeDB(await loadDB());
  await ensureAdmin(db);
  const method = req.method;

  if (pathname === '/api/health') {
    return send(res, 200, { ok: true, persistent: !!pool, users: db.users.filter(u => u.role === 'user').length });
  }

  if (pathname === '/api/register' && method === 'POST') {
    const body = await parseBody(req);
    const { name, phone, password, referralCode } = body;
    if (!name || !phone || !password || String(phone).length !== 11 || String(password).length < 6)
      return send(res, 400, { error: 'Invalid input' });
    if ((db.blockedPhones || []).includes(String(phone)))
      return send(res, 403, { error: 'This number cannot create an account. Contact support.' });
    if (db.users.some(u => u.phone === phone))
      return send(res, 400, { error: 'Phone already registered. Please sign in instead.' });
    const user = {
      id: uid('u'), phone, name, password: hash(password),
      balance: 750, totalEarnings: 750, todayEarnings: 0, completedTasks: 0, vipLevel: 0,
      referralCode: 'AT-' + crypto.randomBytes(3).toString('hex').toUpperCase(),
      referredBy: null, bank: { provider: '', account: '', name: '' },
      role: 'user', status: 'active', lastTaskDate: null, tasksToday: 0,
      createdAt: new Date().toISOString(), lastActive: new Date().toISOString(), hideBalance: false,
      gender: body.gender || '', dob: body.dob || '', region: body.region || 'NG', faceVerified: !!body.faceData,
      withdrawUnlocked: false,
      withdrawUnlockCode: null
    };
    if (referralCode) {
      const r = db.users.find(u => u.referralCode === String(referralCode).toUpperCase());
      if (r) {
        user.referredBy = r.id;
        const regComm = Math.round(750 * 0.15); // 15% of welcome bonus
        r.balance += regComm;
        r.totalEarnings = (r.totalEarnings || 0) + regComm;
        db.referrals.push({ id: uid('ref'), referrerId: r.id, referredId: user.id, referredName: user.name, referredPhone: user.phone, reward: regComm, status: 'registered', date: new Date().toISOString(), credited: false, regCommission: regComm });
        db.transactions.push({ id: uid('tx'), userId: r.id, type: 'referral_reg_commission', amount: regComm, status: 'success', date: new Date().toISOString(), ref: 'RC-' + Date.now(), meta: { from: user.phone } });
        pushNotif(db, r.id, 'Referral commission', 'You earned ₦' + regComm.toLocaleString() + ' (15% registration commission).', 'success');
      }
    }
    db.users.push(user);
    db.transactions.push({ id: uid('tx'), userId: user.id, type: 'welcome_bonus', amount: 750, status: 'success', date: new Date().toISOString(), ref: 'WB-' + Date.now() });
    pushNotif(db, user.id, 'Welcome to Aurora Trades', 'Your account is ready. ₦750 welcome bonus has been credited. Explore Plans to unlock daily activity.', 'welcome');
    pushAdminAlert(db, 'New registration', user.name + ' (' + user.phone + ') just registered', 'user');
    await saveDB(db);
    return send(res, 200, { user: safeUser(user) });
  }

  if (pathname === '/api/login' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.phone === body.phone);
    if (!user || user.password !== hash(body.password || ''))
      return send(res, 401, { error: 'Incorrect phone or password' });
    if ((db.blockedPhones || []).includes(String(body.phone))) return send(res, 403, { error: 'This number is blocked' });
    if (user.status === 'suspended') return send(res, 403, { error: 'Account suspended' });
    user.lastActive = new Date().toISOString();
    await saveDB(db);
    return send(res, 200, { user: safeUser(user) });
  }

  if (pathname.startsWith('/api/user/') && method === 'GET') {
    const id = pathname.split('/')[3];
    const user = db.users.find(u => u.id === id);
    if (!user) return send(res, 404, { error: 'User not found' });
    resetDaily(user);
    user.lastActive = new Date().toISOString();
    await saveDB(db);
    return send(res, 200, { user: safeUser(user) });
  }

  if (pathname === '/api/touch' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (user) { user.lastActive = new Date().toISOString(); await saveDB(db); }
    return send(res, 200, { ok: true });
  }

  if (pathname === '/api/checkin' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    if (user.vipLevel === 0) return send(res, 403, { error: 'VIP required' });
    resetDaily(user);
    if (user.tasksToday >= 1) return send(res, 400, { error: 'Already completed today' });
    const reward = vipDaily(user.vipLevel);
    user.tasksToday = 1;
    user.lastTaskDate = today();
    user.completedTasks = (user.completedTasks || 0) + 1;
    user.balance += reward;
    user.totalEarnings = (user.totalEarnings || 0) + reward;
    user.todayEarnings = (user.todayEarnings || 0) + reward;
    if (!db.completedTasks) db.completedTasks = [];
    const task = { id: uid('ct'), userId: user.id, userName: user.name, userPhone: user.phone, reward, vipLevel: user.vipLevel, date: new Date().toISOString(), status: 'approved' };
    db.completedTasks.push(task);
    db.transactions.push({ id: uid('tx'), userId: user.id, type: 'task_reward', amount: reward, status: 'success', date: new Date().toISOString(), ref: 'RW-' + Date.now() });
    await saveDB(db);
    return send(res, 200, { user: safeUser(user), task, reward });
  }

  if (pathname === '/api/withdraw' && method === 'POST') {
    const body = await parseBody(req);
    const { userId, amount, provider, account, name } = body;
    const user = db.users.find(u => u.id === userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    if (user.vipLevel === 0) return send(res, 403, { error: 'VIP required' });
    if (user.withdrawUnlocked === false) {
      return send(res, 403, {
        error: 'First withdrawal requires a verification code from Support. Open Support Chat, request a code from an agent, then enter it below.',
        needsUnlock: true
      });
    }
    if (!amount || amount < 1000 || amount > user.balance) return send(res, 400, { error: 'Minimum withdrawal is ₦1,000' });
    user.balance -= amount;
    user.bank = { provider, account, name };
    const wdId = uid('wd');
    const now = new Date().toISOString();
    db.withdrawals.push({ id: wdId, userId, amount, provider, account, name, status: 'pending', date: now, ref: 'WD-' + Date.now() });
    db.transactions.push({ id: uid('tx'), userId, type: 'withdrawal', amount: -amount, status: 'pending', date: now, ref: 'WD-' + Date.now(), meta: { withdrawalId: wdId } });
    pushAdminAlert(db, 'Withdrawal request', user.name + ' requested ₦' + Number(amount).toLocaleString() + ' to ' + provider, 'withdraw');
    pushNotif(db, user.id, 'Withdrawal submitted', 'Your request of ₦' + Number(amount).toLocaleString() + ' is being processed.', 'info');
    await saveDB(db);
    return send(res, 200, { user: safeUser(user), withdrawalId: wdId });
  }

  if (pathname === '/api/password' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (!user || user.password !== hash(body.oldPassword || '')) return send(res, 400, { error: 'Wrong current password' });
    if (!body.newPassword || body.newPassword.length < 6) return send(res, 400, { error: 'Password too short' });
    user.password = hash(body.newPassword);
    await saveDB(db);
    return send(res, 200, { ok: true });
  }

  if (pathname.startsWith('/api/transactions/') && method === 'GET') {
    const userId = pathname.split('/')[3];
    const txs = db.transactions.filter(t => t.userId === userId).sort((a, b) => new Date(b.date) - new Date(a.date));
    return send(res, 200, { transactions: txs });
  }
  if (pathname.startsWith('/api/withdrawals/') && method === 'GET') {
    const userId = pathname.split('/')[3];
    const list = db.withdrawals.filter(w => w.userId === userId).sort((a, b) => new Date(b.date) - new Date(a.date));
    return send(res, 200, { withdrawals: list });
  }
  if (pathname === '/api/announcements' && method === 'GET') {
    return send(res, 200, { announcements: (db.announcements || []).slice().reverse().slice(0, 20) });
  }
  if (pathname.startsWith('/api/referrals/') && method === 'GET') {
    const userId = pathname.split('/')[3];
    return send(res, 200, { referrals: db.referrals.filter(r => r.referrerId === userId) });
  }

  // ADMIN
  if (pathname === '/api/admin/stats' && method === 'GET') {
    const users = db.users.filter(u => u.role === 'user');
    const online = users.filter(u => u.lastActive && (Date.now() - new Date(u.lastActive).getTime()) < 120000).length;
    return send(res, 200, {
      totalUsers: users.length, online,
      pendingTasks: (db.completedTasks || []).filter(t => t.status === 'pending_approval').length,
      pendingWithdrawals: db.withdrawals.filter(w => w.status === 'pending').length,
      vipUsers: users.filter(u => u.vipLevel > 0).length,
      totalBalances: users.reduce((s, u) => s + u.balance, 0),
      persistent: !!pool
    });
  }
  if (pathname === '/api/admin/users' && method === 'GET') {
    return send(res, 200, { users: db.users.filter(u => u.role === 'user').map(safeUser) });
  }
  if (pathname === '/api/admin/pending' && method === 'GET') {
    return send(res, 200, { pending: db.withdrawals.filter(w => w.status === 'pending') });
  }
  if (pathname === '/api/admin/pending-tasks' && method === 'GET') {
    return send(res, 200, { tasks: (db.completedTasks || []).filter(t => t.status === 'pending_approval') });
  }
  if (pathname === '/api/admin/completed-tasks' && method === 'GET') {
    return send(res, 200, { tasks: (db.completedTasks || []).slice().reverse().slice(0, 50) });
  }
  if (pathname === '/api/admin/referrals' && method === 'GET') {
    return send(res, 200, { referrals: (db.referrals || []).slice().reverse() });
  }
  if (pathname === '/api/admin/set-vip' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.phone === body.phone && u.role === 'user');
    if (!user) return send(res, 404, { error: 'User not found' });
    const wasZero = user.vipLevel === 0;
    user.vipLevel = parseInt(body.level) || 0;
    let referralPaid = null;
    if (user.vipLevel > 0 && wasZero) referralPaid = payReferral(db, user.id);
    await saveDB(db);
    return send(res, 200, { ok: true, name: user.name, vipLevel: user.vipLevel, referralPaid });
  }
  if (pathname === '/api/admin/approve-task' && method === 'POST') {
    const body = await parseBody(req);
    const t = (db.completedTasks || []).find(x => x.id === body.id);
    if (!t || t.status !== 'pending_approval') return send(res, 400, { error: 'Not found or already processed' });
    const user = db.users.find(u => u.id === t.userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    t.status = 'approved';
    user.balance += t.reward;
    user.totalEarnings += t.reward;
    user.todayEarnings = (user.todayEarnings || 0) + t.reward;
    db.transactions.push({ id: uid('tx'), userId: user.id, type: 'task_reward', amount: t.reward, status: 'success', date: new Date().toISOString(), ref: 'RW-' + Date.now() });
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/reject-task' && method === 'POST') {
    const body = await parseBody(req);
    const t = (db.completedTasks || []).find(x => x.id === body.id);
    if (!t || t.status !== 'pending_approval') return send(res, 400, { error: 'Not found or already processed' });
    t.status = 'rejected';
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/withdrawal-action' && method === 'POST') {
    const body = await parseBody(req);
    const w = db.withdrawals.find(x => x.id === body.id);
    if (!w || w.status !== 'pending') return send(res, 400, { error: 'Not found or already processed' });
    const tx = db.transactions.find(t => t.meta && t.meta.withdrawalId === body.id);
    const wUser = db.users.find(u => u.id === w.userId);
    if (body.action === 'approve') {
      w.status = 'completed'; if (tx) tx.status = 'success'; w.processedAt = new Date().toISOString();
      if (wUser) {
        pushNotif(db, wUser.id, 'Withdrawal successful', 'Your withdrawal of ₦' + Number(w.amount).toLocaleString() + ' was approved and processed.', 'success');
        // 15% first-withdrawal commission to referrer (once)
        if (wUser.referredBy && !wUser.firstWithdrawCommissionPaid) {
          const refUser = db.users.find(u => u.id === wUser.referredBy);
          if (refUser) {
            const comm = Math.round(Number(w.amount) * 0.15);
            if (comm > 0) {
              refUser.balance += comm;
              refUser.totalEarnings = (refUser.totalEarnings || 0) + comm;
              wUser.firstWithdrawCommissionPaid = true;
              db.transactions.push({ id: uid('tx'), userId: refUser.id, type: 'referral_first_wd_commission', amount: comm, status: 'success', date: new Date().toISOString(), ref: 'FW-' + Date.now(), meta: { from: wUser.phone, base: w.amount } });
              pushNotif(db, refUser.id, 'First-withdrawal commission', 'You earned ₦' + comm.toLocaleString() + ' (15% of your referral\'s first withdrawal).', 'success');
              const refRow = (db.referrals || []).find(r => r.referredId === wUser.id);
              if (refRow) { refRow.firstWdCommission = comm; refRow.status = 'active'; }
            }
          }
        }
      }
    } else {
      w.status = 'rejected'; if (tx) tx.status = 'rejected';
      w.rejectReason = body.reason || 'Rejected by admin';
      w.processedAt = new Date().toISOString();
      if (tx) tx.meta = Object.assign({}, tx.meta || {}, { rejectReason: w.rejectReason });
      if (wUser) {
        wUser.balance += w.amount;
        pushNotif(db, wUser.id, 'Withdrawal unsuccessful', 'Reason: ' + w.rejectReason + '. Amount refunded to balance.', 'error');
      }
    }
    await saveDB(db);
    return send(res, 200, { ok: true, withdrawal: w });
  }
  if (pathname === '/api/admin/toggle-status' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (!user) return send(res, 404, { error: 'Not found' });
    user.status = user.status === 'active' ? 'suspended' : 'active';
    await saveDB(db);
    return send(res, 200, { ok: true, status: user.status });
  }

  if (pathname === '/api/admin/credit' && method === 'POST') {
    const body = await parseBody(req);
    const phone = String(body.phone || '').trim();
    const amount = parseFloat(body.amount);
    const note = String(body.note || 'Admin bonus').trim() || 'Admin bonus';
    if (!/^\d{11}$/.test(phone)) return send(res, 400, { error: 'Valid 11-digit phone required' });
    if (!amount || isNaN(amount) || amount === 0) return send(res, 400, { error: 'Enter a non-zero amount' });
    const user = db.users.find(u => u.phone === phone && u.role === 'user');
    if (!user) return send(res, 404, { error: 'User not found' });
    if (amount < 0 && user.balance + amount < 0) return send(res, 400, { error: 'Insufficient user balance for deduction' });
    user.balance += amount;
    if (amount > 0) {
      user.totalEarnings = (user.totalEarnings || 0) + amount;
      user.todayEarnings = (user.todayEarnings || 0) + amount;
    }
    const txType = amount > 0 ? 'admin_bonus' : 'admin_deduction';
    db.transactions.push({
      id: uid('tx'), userId: user.id, type: txType, amount: amount,
      status: 'success', date: new Date().toISOString(), ref: 'AD-' + Date.now(),
      meta: { note: note }
    });
    await saveDB(db);
    return send(res, 200, { ok: true, name: user.name, phone: user.phone, balance: user.balance, amount, note });
  }


  // ---- VIP PAYMENT REQUESTS ----
  if (pathname === '/api/vip/request' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    const level = parseInt(body.level);
    const plan = VIP.find(v => v.level === level);
    if (!plan) return send(res, 400, { error: 'Invalid VIP level' });
    // cancel previous pending for same user
    db.vipRequests.forEach(r => { if (r.userId === user.id && r.status === 'awaiting_account') r.status = 'cancelled'; });
    const reqId = uid('vr');
    const request = {
      id: reqId, userId: user.id, userName: user.name, userPhone: user.phone,
      level, price: plan.price, planName: plan.name,
      status: 'awaiting_account', // awaiting_account | awaiting_payment | paid_pending | approved | rejected
      bank: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    db.vipRequests.push(request);
    pushAdminAlert(db, 'VIP payment request', user.name + ' wants ' + plan.name + ' (₦' + plan.price.toLocaleString() + ')', 'vip');
    await saveDB(db);
    return send(res, 200, { request });
  }
  if (pathname.startsWith('/api/vip/request/') && method === 'GET') {
    const userId = pathname.split('/')[4];
    const list = (db.vipRequests || []).filter(r => r.userId === userId).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
    return send(res, 200, { requests: list });
  }
  if (pathname === '/api/vip/mark-paid' && method === 'POST') {
    const body = await parseBody(req);
    const r = (db.vipRequests || []).find(x => x.id === body.requestId);
    if (!r) return send(res, 404, { error: 'Request not found' });
    if (r.userId !== body.userId) return send(res, 403, { error: 'Forbidden' });
    if (r.status !== 'awaiting_payment') return send(res, 400, { error: 'Not awaiting payment' });
    r.status = 'paid_pending';
    r.updatedAt = new Date().toISOString();
    r.paidNote = body.note || '';
    await saveDB(db);
    return send(res, 200, { request: r });
  }
  if (pathname === '/api/admin/vip-requests' && method === 'GET') {
    const list = (db.vipRequests || []).slice().sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
    return send(res, 200, { requests: list });
  }
  if (pathname === '/api/admin/vip-set-account' && method === 'POST') {
    const body = await parseBody(req);
    const r = (db.vipRequests || []).find(x => x.id === body.requestId);
    if (!r) return send(res, 404, { error: 'Not found' });
    r.bank = {
      bankName: body.bankName || '',
      accountNumber: body.accountNumber || '',
      accountName: body.accountName || ''
    };
    r.status = 'awaiting_payment';
    r.updatedAt = new Date().toISOString();
    await saveDB(db);
    return send(res, 200, { request: r });
  }
  if (pathname === '/api/admin/vip-confirm' && method === 'POST') {
    const body = await parseBody(req);
    const r = (db.vipRequests || []).find(x => x.id === body.requestId);
    if (!r) return send(res, 404, { error: 'Not found' });
    const user = db.users.find(u => u.id === r.userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    if (body.action === 'approve') {
      const wasZero = user.vipLevel === 0;
      user.vipLevel = r.level;
      r.status = 'approved';
      r.updatedAt = new Date().toISOString();
      if (wasZero) payReferral(db, user.id);
      db.transactions.push({ id: uid('tx'), userId: user.id, type: 'vip_activation', amount: 0, status: 'success', date: new Date().toISOString(), ref: 'VIP-'+Date.now(), meta: { level: r.level } });
    } else {
      r.status = 'rejected';
      r.updatedAt = new Date().toISOString();
    }
    await saveDB(db);
    return send(res, 200, { ok: true, status: r.status });
  }
  if (pathname === '/api/admin/payment-accounts' && method === 'GET') {
    return send(res, 200, { accounts: db.paymentAccounts || [] });
  }
  if (pathname === '/api/admin/payment-accounts' && method === 'POST') {
    const body = await parseBody(req);
    if (!db.paymentAccounts) db.paymentAccounts = [];
    const acc = { id: uid('pa'), bankName: body.bankName, accountNumber: body.accountNumber, accountName: body.accountName, active: true };
    db.paymentAccounts.push(acc);
    await saveDB(db);
    return send(res, 200, { account: acc });
  }

  // ---- SUPPORT CHAT ----
  if (pathname === '/api/chat/thread' && method === 'GET') {
    const userId = (url.parse(req.url, true).query || {}).userId;
    if (!userId) return send(res, 400, { error: 'userId required' });
    let chat = (db.chats || []).find(c => c.userId === userId);
    if (!chat) {
      chat = {
        id: uid('chat'), userId,
        userName: (db.users.find(u=>u.id===userId)||{}).name || 'User',
        userPhone: (db.users.find(u=>u.id===userId)||{}).phone || '',
        status: 'bot', // bot | waiting_agent | agent
        messages: [
          { id: uid('m'), from: 'bot', text: 'Hello! Welcome to Aurora Trades Support. How can I help you today?', time: new Date().toISOString() },
          { id: uid('m'), from: 'bot', text: 'You can ask about VIP, withdrawals, or account issues. Type your message below.', time: new Date().toISOString() }
        ],
        updatedAt: new Date().toISOString()
      };
      db.chats.push(chat);
      await saveDB(db);
    }
    return send(res, 200, { chat });
  }
  if (pathname === '/api/chat/send' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    let chat = (db.chats || []).find(c => c.userId === user.id);
    if (!chat) {
      chat = { id: uid('chat'), userId: user.id, userName: user.name, userPhone: user.phone, status: 'bot', messages: [], updatedAt: new Date().toISOString() };
      db.chats.push(chat);
    }
    const text = String(body.text || '').trim();
    if (!text) return send(res, 400, { error: 'Empty message' });
    chat.messages.push({ id: uid('m'), from: 'user', text, time: new Date().toISOString() });
    chat.updatedAt = new Date().toISOString();

    // Bot auto-replies if still in bot mode
    if (chat.status === 'bot') {
      const lower = text.toLowerCase();
      let reply = null;
      if (/vip|membership|plan|subscribe|upgrade/.test(lower)) {
        reply = 'For VIP membership, open the Plans page, choose a plan, and request payment details. An admin will provide the account number.';
      } else if (/withdraw|payout|cash.?out|money/.test(lower)) {
        reply = 'Withdrawals require an active VIP. Open Withdraw, enter your details, and submit. Admin reviews pending requests.';
      } else if (/balance|bonus|earn/.test(lower)) {
        reply = 'Your balance updates after admin approves daily activity rewards or bonuses. Check History for details.';
      } else if (/agent|human|person|support|help|complaint/.test(lower)) {
        chat.status = 'waiting_agent';
        reply = 'Connecting you to a support agent. Please wait — an admin will reply here shortly.';
      } else {
        chat.status = 'waiting_agent';
        reply = 'Thanks for your message. Let me connect you to an agent for further help.';
      }
      chat.messages.push({ id: uid('m'), from: 'bot', text: reply, time: new Date().toISOString() });
    }
    await saveDB(db);
    return send(res, 200, { chat });
  }
  if (pathname === '/api/admin/chats' && method === 'GET') {

    // purge chats older than 24h
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    db.chats = (db.chats || []).filter(c => new Date(c.updatedAt || 0).getTime() > dayAgo);

    await saveDB(db);
    const list = (db.chats || []).slice().sort((a,b)=>new Date(b.updatedAt)-new Date(a.updatedAt));
    return send(res, 200, { chats: list });
  }
  if (pathname === '/api/admin/chat/reply' && method === 'POST') {
    const body = await parseBody(req);
    const chat = (db.chats || []).find(c => c.id === body.chatId);
    if (!chat) return send(res, 404, { error: 'Chat not found' });
    const text = String(body.text || '').trim();
    if (!text) return send(res, 400, { error: 'Empty' });
    chat.status = 'agent';
    chat.messages.push({ id: uid('m'), from: 'agent', text, time: new Date().toISOString() });
    chat.updatedAt = new Date().toISOString();
    await saveDB(db);
    return send(res, 200, { chat });
  }


  if (pathname === '/api/admin/send-otp' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.phone === body.phone && u.role === 'user');
    if (!user) return send(res, 404, { error: 'User not found' });
    const otp = String(Math.floor(100000 + Math.random() * 900000));
    user.resetOtp = hash(otp);
    user.resetOtpExpiry = Date.now() + 15 * 60 * 1000; // 15 min
    await saveDB(db);
    // Admin sees OTP once (shown in response) - for manual delivery via chat/WhatsApp
    return send(res, 200, { ok: true, phone: user.phone, name: user.name, otp, expiresIn: '15 minutes' });
  }
  if (pathname === '/api/reset-password' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.phone === body.phone);
    if (!user) return send(res, 404, { error: 'User not found' });
    if (!user.resetOtp || !user.resetOtpExpiry || Date.now() > user.resetOtpExpiry)
      return send(res, 400, { error: 'OTP expired or not requested. Contact support.' });
    if (user.resetOtp !== hash(String(body.otp || '')))
      return send(res, 400, { error: 'Invalid OTP' });
    if (!body.newPassword || String(body.newPassword).length < 6)
      return send(res, 400, { error: 'Password min 6 characters' });
    user.password = hash(body.newPassword);
    user.resetOtp = null;
    user.resetOtpExpiry = null;
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/remove-vip' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.phone === body.phone && u.role === 'user');
    if (!user) return send(res, 404, { error: 'User not found' });
    user.vipLevel = 0;
    await saveDB(db);
    return send(res, 200, { ok: true, name: user.name });
  }
  
  if (pathname === '/api/notifications' && method === 'GET') {
    const userId = (url.parse(req.url, true).query || {}).userId;
    const list = (db.notifications || []).filter(n => n.userId === userId).sort((a,b)=>new Date(b.date)-new Date(a.date)).slice(0, 50);
    const unread = list.filter(n => !n.read).length;
    return send(res, 200, { notifications: list, unread });
  }
  if (pathname === '/api/notifications/read' && method === 'POST') {
    const body = await parseBody(req);
    (db.notifications || []).forEach(n => {
      if (n.userId === body.userId && !n.read) n.read = true;
    });
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/notify-user' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.phone === body.phone && u.role === 'user');
    if (!user) return send(res, 404, { error: 'User not found' });
    pushNotif(db, user.id, body.title || 'Message from Aurora', body.body || '', 'admin');
    await saveDB(db);
    return send(res, 200, { ok: true, name: user.name });
  }
  if (pathname === '/api/admin/alerts' && method === 'GET') {
    return send(res, 200, { alerts: (db.adminAlerts || []).slice().reverse().slice(0, 40) });
  }
  if (pathname === '/api/admin/alerts/read' && method === 'POST') {
    (db.adminAlerts || []).forEach(a => { a.read = true; });
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/block' && method === 'POST') {
    const body = await parseBody(req);
    const phone = String(body.phone || '').trim();
    if (!/^\d{11}$/.test(phone)) return send(res, 400, { error: 'Invalid phone' });
    if (!db.blockedPhones.includes(phone)) db.blockedPhones.push(phone);
    // suspend if exists
    const user = db.users.find(u => u.phone === phone);
    if (user) user.status = 'suspended';
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/unblock' && method === 'POST') {
    const body = await parseBody(req);
    db.blockedPhones = (db.blockedPhones || []).filter(p => p !== body.phone);
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  

  if (pathname === '/api/admin/delete-user' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId || u.phone === body.phone);
    if (!user || user.role === 'admin') return send(res, 404, { error: 'User not found' });
    const uid_del = user.id;
    const phone = user.phone;
    if (body.block && !(db.blockedPhones || []).includes(phone)) {
      if (!db.blockedPhones) db.blockedPhones = [];
      db.blockedPhones.push(phone);
    }
    db.users = db.users.filter(u => u.id !== uid_del);
    db.transactions = (db.transactions || []).filter(t => t.userId !== uid_del);
    db.withdrawals = (db.withdrawals || []).filter(w => w.userId !== uid_del);
    db.completedTasks = (db.completedTasks || []).filter(t => t.userId !== uid_del);
    db.notifications = (db.notifications || []).filter(n => n.userId !== uid_del);
    db.chats = (db.chats || []).filter(c => c.userId !== uid_del);
    db.vipRequests = (db.vipRequests || []).filter(r => r.userId !== uid_del);
    db.referrals = (db.referrals || []).filter(r => r.referrerId !== uid_del && r.referredId !== uid_del);
    db.waRequests = (db.waRequests || []).filter(r => r.userId !== uid_del);
    await saveDB(db);
    return send(res, 200, { ok: true, blocked: !!body.block, phone });
  }


  if (pathname === '/api/wa/request' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    const region = body.region || user.region || 'NG';
    // cancel old open requests
    (db.waRequests || []).forEach(r => { if (r.userId === user.id && ['pending','assigned'].includes(r.status)) r.status = 'closed'; });
    const reqRow = {
      id: uid('wa'), userId: user.id, userName: user.name, userPhone: user.phone,
      region, status: 'pending', waNumber: null, agentLabel: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    if (!db.waRequests) db.waRequests = [];
    db.waRequests.push(reqRow);
    pushAdminAlert(db, 'WhatsApp assist request', user.name + ' (' + user.phone + ') requested WhatsApp support · region ' + region, 'wa');
    await saveDB(db);
    return send(res, 200, { request: reqRow });
  }
  if (pathname.startsWith('/api/wa/request/') && method === 'GET') {
    const userId = pathname.split('/')[4];
    const list = (db.waRequests || []).filter(r => r.userId === userId).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
    return send(res, 200, { requests: list });
  }
  if (pathname === '/api/admin/wa-requests' && method === 'GET') {
    return send(res, 200, { requests: (db.waRequests || []).slice().sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)) });
  }
  if (pathname === '/api/admin/wa-assign' && method === 'POST') {
    const body = await parseBody(req);
    const r = (db.waRequests || []).find(x => x.id === body.requestId);
    if (!r) return send(res, 404, { error: 'Not found' });
    r.waNumber = String(body.waNumber || '').replace(/\D/g, '');
    r.agentLabel = body.agentLabel || 'Support Agent';
    r.status = 'assigned';
    r.updatedAt = new Date().toISOString();
    pushNotif(db, r.userId, 'WhatsApp support ready', 'Your regional assistant number is ready. Open Support to chat on WhatsApp.', 'support');
    await saveDB(db);
    return send(res, 200, { request: r });
  }
  if (pathname === '/api/admin/wa-close' && method === 'POST') {
    const body = await parseBody(req);
    const r = (db.waRequests || []).find(x => x.id === body.requestId);
    if (!r) return send(res, 404, { error: 'Not found' });
    r.status = 'closed';
    r.updatedAt = new Date().toISOString();
    await saveDB(db);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/admin/vapid-public' && method === 'GET') {
    return send(res, 200, { publicKey: vapidPublic || '' });
  }
  if (pathname === '/api/admin/push-subscribe' && method === 'POST') {
    const body = await parseBody(req);
    if (!body.subscription) return send(res, 400, { error: 'No subscription' });
    if (!db.pushSubs) db.pushSubs = [];
    const ep = body.subscription.endpoint;
    db.pushSubs = db.pushSubs.filter(s => s.endpoint !== ep);
    db.pushSubs.push(body.subscription);
    await saveDB(db);
    return send(res, 200, { ok: true });
  }


  if (pathname === '/api/admin/push-test' && method === 'POST') {
    pushAdminAlert(db, 'Test notification', 'Aurora Admin push is working on this device.', 'test');
    await saveDB(db);
    return send(res, 200, { ok: true, subs: (db.pushSubs || []).length });
  }


  if (pathname === '/api/admin/withdraw-code' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.phone === body.phone && u.role === 'user');
    if (!user) return send(res, 404, { error: 'User not found' });
    if (user.withdrawUnlocked === true) return send(res, 400, { error: 'User already unlocked for withdrawals' });
    const code = String(Math.floor(100000 + Math.random() * 900000));
    user.withdrawUnlockCode = hash(code);
    user.withdrawCodeExpiry = Date.now() + 30 * 60 * 1000; // 30 min
    await saveDB(db);
    pushNotif(db, user.id, 'Withdrawal verification code', 'Your agent has issued a verification code. Enter it on the Withdraw page within 30 minutes.', 'info');
    await saveDB(db);
    return send(res, 200, { ok: true, phone: user.phone, name: user.name, code, expiresIn: '30 minutes' });
  }
  if (pathname === '/api/withdraw/unlock' && method === 'POST') {
    const body = await parseBody(req);
    const user = db.users.find(u => u.id === body.userId);
    if (!user) return send(res, 404, { error: 'User not found' });
    if (user.withdrawUnlocked === true) return send(res, 200, { ok: true, already: true, user: safeUser(user) });
    if (!user.withdrawUnlockCode || !user.withdrawCodeExpiry || Date.now() > user.withdrawCodeExpiry)
      return send(res, 400, { error: 'No active code. Chat with Support to request a new code from an agent.' });
    if (user.withdrawUnlockCode !== hash(String(body.code || '')))
      return send(res, 400, { error: 'Invalid code. Only the code from your Support agent works.' });
    user.withdrawUnlocked = true;
    user.withdrawUnlockCode = null;
    user.withdrawCodeExpiry = null;
    pushNotif(db, user.id, 'Withdrawals unlocked', 'Your account is verified for withdrawals. You can submit a withdrawal now.', 'success');
    await saveDB(db);
    return send(res, 200, { ok: true, user: safeUser(user) });
  }

  if (pathname === '/api/admin/announce' && method === 'POST') {
    const body = await parseBody(req);
    if (!body.text) return send(res, 400, { error: 'Empty' });
    if (!db.announcements) db.announcements = [];
    db.announcements.push({ text: body.text, date: new Date().toISOString() });
    if (db.announcements.length > 30) db.announcements = db.announcements.slice(-30);
    await saveDB(db);
    return send(res, 200, { ok: true });
  }

  send(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;
  if (pathname.startsWith('/api/')) {
    try { return await handleAPI(req, res, pathname); }
    catch (e) { console.error(e); return send(res, 500, { error: 'Server error' }); }
  }

  let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
  res.writeHead(200, { 'Content-Type': types[ext] || 'text/plain' });
  fs.createReadStream(filePath).pipe(res);
});

(async () => {
  await pgInit();
  if (!pool) {
    console.log('WARNING: No DATABASE_URL – using file storage (data LOST on Render restart)');
  }
  server.listen(PORT, () => console.log('Aurora Trades on port ' + PORT + ' persistent=' + !!pool));
})();
