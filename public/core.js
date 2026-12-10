/* =====================================================================
   VH Attendance — shared core
   Login, master brand, licence keys, resellers, hospital admins.
   Used by panel.html (super admin / reseller) and index.html (hospital admin + staff).

   LIVE: paste your Firebase web config below (ONE place for all pages).
   DEMO: leave FIREBASE_CONFIG = null → everything is saved in this browser only.
   ===================================================================== */
(function () {
  const FIREBASE_CONFIG = {        // same project as index.html
    apiKey: "AIzaSyCYcSaS-WIE49S8ZVw66uep_a9_caXB4_Y",
    authDomain: "attendance-booking-site.firebaseapp.com",
    projectId: "attendance-booking-site",
    storageBucket: "attendance-booking-site.firebasestorage.app",
    messagingSenderId: "391441608835",
    appId: "1:391441608835:web:d050e248d0d6e9630a2bb6",
  };
  const FN_REGION = 'asia-south1';
  const LOGIN_DOMAIN = 'users.vhattendance.app';   // username "vignesh" → vignesh@users.vhattendance.app in Firebase Auth
  const DEMO = !FIREBASE_CONFIG;
  const DAY = 86400000;

  /* ---------- key types ---------- */
  const KEY_TYPES = {
    unlimited: { ta: 'அன்லிமிட்டட்', en: 'Unlimited', days: null },
    year: { ta: '1 வருடம்', en: '1 Year', days: 365 },
    month: { ta: '1 மாதம்', en: '1 Month', days: 30 },
    trial: { ta: 'ட்ரையல்', en: 'Trial', days: 7 },
  };
  const keyDays = k => k.type === 'trial' ? Math.min(7, Math.max(1, Math.round(+k.days || 1))) : (KEY_TYPES[k.type] ? KEY_TYPES[k.type].days : null);
  const typeLabel = (k, lang) => k.type === 'trial'
    ? (lang === 'en' ? `Trial ${keyDays(k)} day${keyDays(k) > 1 ? 's' : ''}` : `ட்ரையல் ${keyDays(k)} நாள்`)
    : (KEY_TYPES[k.type] ? KEY_TYPES[k.type][lang === 'en' ? 'en' : 'ta'] : k.type);
  const normUser = u => String(u || '').trim().toLowerCase();
  const validUser = u => /^[a-z0-9._]{3,30}$/.test(u);
  const normKey = s => String(s || '').toUpperCase().replace(/\s+/g, '');
  const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rnd = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => ALPH[b % ALPH.length]).join('');
  const newKey = prefix => `${String(prefix || 'VH').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'VH'}-${rnd(4)}-${rnd(4)}-${rnd(4)}`;
  const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), b => (b % 36).toString(36)).join('');

  /** licence state of a tenant (hospital) */
  function licence(t, now = Date.now()) {
    if (!t) return { state: 'none' };
    if (t.active === false) return { state: 'blocked' };
    if (!t.activatedAt) return { state: 'pending' };
    if (t.expiresAt == null) return { state: 'active', unlimited: true };
    const left = Math.ceil((t.expiresAt - now) / DAY);
    return left > 0 ? { state: left <= 7 ? 'expiring' : 'active', left } : { state: 'expired', left: 0 };
  }

  /* ---------- errors ---------- */
  const ERRS = {
    'bad-login': ['Username அல்லது Password தவறு', 'Wrong username or password'],
    'bad-key': ['சீரியல் கீ தவறு', 'Wrong serial key'],
    'key-missing': ['இந்த சீரியல் கீ இல்லை', 'This serial key does not exist'],
    'key-used': ['இந்த கீ ஏற்கனவே பயன்படுத்தப்பட்டது', 'This key is already used'],
    'key-blocked': ['இந்த கீ தடை செய்யப்பட்டுள்ளது', 'This key is blocked'],
    'not-your-key': ['இந்த கீ உங்கள் ஸ்டாக்கில் இல்லை', 'This key is not in your stock'],
    'user-taken': ['இந்த username ஏற்கனவே உள்ளது', 'This username is already taken'],
    'bad-username': ['Username: 3–30 எழுத்து, a-z 0-9 . _ மட்டும்', 'Username: 3–30 characters, a-z 0-9 . _ only'],
    'weak-password': ['Password குறைந்தது 6 எழுத்து வேண்டும்', 'Password must be at least 6 characters'],
    'not-allowed': ['இதற்கு அனுமதி இல்லை', 'Not allowed'],
    'blocked': ['இந்த கணக்கு நிறுத்தப்பட்டுள்ளது. உங்கள் விற்பனையாளரைத் தொடர்பு கொள்ளவும்', 'This account is blocked. Contact your seller'],
    'not-found': ['கிடைக்கவில்லை', 'Not found'],
    'bad-type': ['தவறான கீ வகை', 'Wrong key type'],
    'missing': ['எல்லா விவரங்களையும் நிரப்பவும்', 'Fill in all the details'],
    'main-exists': ['விக்னேஷ் ஹாஸ்பிட்டலுக்கு ஏற்கனவே அட்மின் கணக்கு உள்ளது', 'Vignesh Hospital already has an admin account'],
    'wrong-panel': ['இந்தக் கணக்கு இந்த பேனலுக்கானது அல்ல', 'This account is not for this panel'],
  };
  const errText = (e, lang) => {
    const c = (e && (e.code || e.message)) || '';
    const m = ERRS[c];
    return m ? m[lang === 'en' ? 1 : 0] : (lang === 'en' ? 'Error: ' : 'பிழை: ') + c;
  };
  const fail = c => { const e = new Error(c); e.code = c; throw e; };

  /* =====================================================================
     DEMO implementation — localStorage, same behaviour as the server
     ===================================================================== */
  function demoApi() {
    const K = 'vh_core_v1', SK = 'vh_core_session';
    let S; try { S = JSON.parse(localStorage.getItem(K)); } catch { }
    if (!S || !S.users) { S = seed(); try { localStorage.setItem(K, JSON.stringify(S)); } catch { } }
    const subs = new Set();
    const save = () => { try { localStorage.setItem(K, JSON.stringify(S)); } catch { } subs.forEach(f => f()); };
    addEventListener('storage', e => { if (e.key === K) { try { S = JSON.parse(e.newValue) || S; } catch { } subs.forEach(f => f()); } });
    const watch = sel => cb => { const f = () => cb(sel()); subs.add(f); f(); return () => subs.delete(f); };
    let sess = null; try { sess = localStorage.getItem(SK); } catch { }
    const pub = (uid, x) => { const { pass, ...r } = x; return { uid, ...r }; };
    const meDoc = () => (sess && S.users[sess]) ? pub(sess, S.users[sess]) : null;
    const need = (...roles) => { const m = meDoc(); if (!m || !m.active || !roles.includes(m.role)) fail('not-allowed'); return m; };
    const byName = u => Object.entries(S.users).find(([, x]) => x.username === u);
    const checkNew = (username, password) => {
      username = normUser(username);
      if (!validUser(username)) fail('bad-username');
      if (String(password || '').length < 6) fail('weak-password');
      if (byName(username)) fail('user-taken');
      return username;
    };
    const canManage = (m, uid) => { const u = S.users[uid]; if (!u) fail('not-found'); if (m.role === 'super' ? u.role === 'super' : u.parent !== m.uid) fail('not-allowed'); return u; };

    return {
      demo: true,
      async ready() { return meDoc(); },
      async login(u, p) {
        const f = byName(normUser(u));
        if (!f || f[1].pass !== p) fail('bad-login');
        if (!f[1].active) fail('blocked');
        sess = f[0]; try { localStorage.setItem(SK, sess); } catch { }
        return pub(f[0], f[1]);
      },
      async logout() { sess = null; try { localStorage.removeItem(SK); } catch { } },
      me: meDoc,
      brand: {
        watch: watch(() => S.brand),
        async set(b) { need('super'); S.brand = { ...S.brand, ...b }; save(); },
      },
      keys: {
        watch: watch(() => {
          const m = meDoc();
          return Object.entries(S.keys).map(([id, k]) => ({ id, ...k }))
            .filter(k => m && (m.role === 'super' || k.owner === m.uid)).sort((a, b) => b.created - a.created);
        }),
        async generate({ type, days, count, owner, note }) {
          need('super');
          if (!KEY_TYPES[type]) fail('bad-type');
          owner = owner || 'super';
          if (owner !== 'super' && (!S.users[owner] || S.users[owner].role !== 'reseller')) fail('not-found');
          count = Math.min(500, Math.max(1, Math.round(+count || 1)));
          const out = [], now = Date.now();
          for (let i = 0; i < count; i++) {
            let id; do id = newKey(S.brand.keyPrefix); while (S.keys[id]);
            S.keys[id] = { type, days: keyDays({ type, days }), owner, status: 'unused', created: now + i, note: note || '', tenantId: null, blocked: false };
            out.push(id);
          }
          save(); return out;
        },
        async block(id, on) { need('super'); const k = S.keys[id]; if (!k) fail('not-found'); k.blocked = !!on; save(); },
      },
      users: {
        watch: watch(() => {
          const m = meDoc();
          return Object.entries(S.users).filter(([, x]) => m && (m.role === 'super' ? x.role !== 'super' : x.parent === m.uid))
            .map(([uid, x]) => pub(uid, x)).sort((a, b) => b.created - a.created);
        }),
        async createReseller({ name, phone, username, password }) {
          need('super');
          if (!name) fail('missing');
          username = checkNew(username, password);
          const uid = rid();
          S.users[uid] = { role: 'reseller', username, pass: password, name, phone: phone || '', parent: 'super', active: true, created: Date.now() };
          save(); return { uid };
        },
        async createAdmin({ org, name, phone, username, password, key }) {
          const m = need('super', 'reseller');
          if (!org || !key) fail('missing');
          key = normKey(key);
          const k = S.keys[key];
          if (!k) fail('key-missing');
          if (k.blocked) fail('key-blocked');
          if (k.status !== 'unused') fail('key-used');
          const seller = m.role === 'super' ? 'super' : m.uid;
          if (k.owner !== seller) fail('not-your-key');
          username = checkNew(username, password);
          const uid = rid(), tid = rid(), now = Date.now();
          S.tenants[tid] = { name: org, adminUid: uid, reseller: seller, key, keyType: k.type, keyDays: k.days, activatedAt: null, expiresAt: null, active: true, created: now };
          S.users[uid] = { role: 'admin', username, pass: password, name: name || '', phone: phone || '', parent: seller, tenantId: tid, active: true, created: now };
          k.status = 'assigned'; k.tenantId = tid;
          save(); return { uid, tenantId: tid };
        },
        async setActive(uid, on) {
          const m = need('super', 'reseller'); const u = canManage(m, uid);
          u.active = !!on; if (u.tenantId && S.tenants[u.tenantId]) S.tenants[u.tenantId].active = !!on;
          save();
        },
        async resetPassword(uid, password) {
          const m = need('super', 'reseller'); const u = canManage(m, uid);
          if (String(password || '').length < 6) fail('weak-password');
          u.pass = password; save();
        },
      },
      tenants: {
        watch: watch(() => {
          const m = meDoc(); if (!m) return [];
          return Object.entries(S.tenants).map(([id, t]) => ({ id, ...t }))
            .filter(t => m.role === 'super' || (m.role === 'reseller' && t.reseller === m.uid) || (m.role === 'admin' && t.id === m.tenantId));
        }),
      },
      licence: {
        /** admin login step 3: serial key must be the hospital's current key; first use starts the clock */
        async activate(key) {
          const m = need('admin'); const t = S.tenants[m.tenantId]; if (!t) fail('not-found');
          if (normKey(key) !== t.key) fail('bad-key');
          const k = S.keys[t.key]; if (k && k.blocked) fail('key-blocked');
          if (!t.activatedAt) {
            const now = Date.now(), d = keyDays({ type: t.keyType, days: t.keyDays });
            t.activatedAt = now; t.expiresAt = d == null ? null : now + d * DAY;
            if (k) { k.status = 'active'; k.activatedAt = now; }
            save();
          }
          return { id: m.tenantId, ...t };
        },
        /** apply a new unused key to a hospital: extends from today or from the current expiry, whichever is later */
        async renew(key, tenantId) {
          const m = need('admin', 'reseller', 'super');
          const tid = m.role === 'admin' ? m.tenantId : tenantId;
          const t = S.tenants[tid]; if (!t) fail('not-found');
          if (m.role === 'reseller' && t.reseller !== m.uid) fail('not-allowed');
          key = normKey(key); const k = S.keys[key];
          if (!k) fail('key-missing'); if (k.blocked) fail('key-blocked'); if (k.status !== 'unused') fail('key-used');
          if (m.role === 'reseller' && k.owner !== m.uid) fail('not-your-key');
          if (m.role === 'admin' && k.owner !== t.reseller) fail('not-your-key');
          const now = Date.now(), d = keyDays(k);
          const base = Math.max(now, t.expiresAt || now);
          t.expiresAt = (d == null || (t.activatedAt && t.expiresAt == null)) ? null : base + d * DAY;
          t.activatedAt = t.activatedAt || now;
          t.key = key; t.keyType = k.type; t.keyDays = k.days; t.active = true;
          k.status = 'active'; k.tenantId = tid; k.activatedAt = now;
          save(); return { id: tid, ...t };
        },
      },
      async staffLookup(tenantId, phone) {
        let A; try { A = JSON.parse(localStorage.getItem('vh_geo_att_v3_' + tenantId)); } catch { }
        const d = String(phone || '').replace(/\D/g, '').slice(-10);
        const hit = A && Object.entries(A.staff || {}).find(([, s]) => String(s.phone).replace(/\D/g, '').slice(-10) === d);
        if (!hit) fail('not-found'); return { staffId: hit[0] };
      },
    };
  }

  function seed() {
    const now = Date.now();
    const S = { brand: { name: 'VH Attendance', tagline: 'ஜியோ + QR ஊழியர் வருகைப் பதிவு', color: '#0b4f8a', support: '9876543210', keyPrefix: 'VH' }, users: {}, keys: {}, tenants: {} };
    const mk = (type, days, owner, extra = {}) => { const id = newKey('VH'); S.keys[id] = { type, days, owner, status: 'unused', created: now - Math.round(Math.random() * 20 * DAY), note: '', tenantId: null, blocked: false, ...extra }; return id; };
    S.users.su = { role: 'super', username: 'super', pass: 'super123', name: 'Super Admin', phone: '', parent: null, active: true, created: now - 90 * DAY };
    S.users.r1 = { role: 'reseller', username: 'salemsoft', pass: 'reseller123', name: 'Salem Soft Solutions', phone: '9876500101', parent: 'super', active: true, created: now - 60 * DAY };
    S.users.r2 = { role: 'reseller', username: 'kovaitech', pass: 'reseller123', name: 'Kovai Tech Services', phone: '9876500102', parent: 'super', active: true, created: now - 30 * DAY };
    const tenant = (tid, uid, name, uname, seller, type, days, ago, person, phone) => {
      const k = mk(type, days, seller, { status: 'active', tenantId: tid, activatedAt: now - ago * DAY });
      S.tenants[tid] = { name, adminUid: uid, reseller: seller, key: k, keyType: type, keyDays: days, activatedAt: now - ago * DAY, expiresAt: days == null ? null : now + (days - ago) * DAY, active: true, created: now - ago * DAY };
      S.users[uid] = { role: 'admin', username: uname, pass: uname + '123', name: person, phone, parent: seller, tenantId: tid, active: true, created: now - ago * DAY };
    };
    tenant('demo1', 'a1', 'சேலம் விக்னேஷ் ஹாஸ்பிட்டல்', 'vignesh', 'super', 'year', 365, 40, 'Dr. Vignesh', '9876500201');
    tenant('demo2', 'a2', 'Sri Sakthi Clinic, Attur', 'sakthi', 'r1', 'trial', 7, 5, 'Sakthi R', '9876500202');
    tenant('demo3', 'a3', 'Ganga Dental Care', 'ganga', 'r1', 'month', 30, 35, 'Dr. Ganga', '9876500203');
    tenant('demo4', 'a4', 'Kovai Ortho Centre', 'kovaiortho', 'r2', 'unlimited', null, 12, 'Dr. Prakash', '9876500204');
    for (let i = 0; i < 3; i++) mk('year', 365, 'super');
    for (let i = 0; i < 2; i++) mk('month', 30, 'super');
    mk('unlimited', null, 'super'); mk('trial', 7, 'super'); mk('trial', 3, 'super');
    for (let i = 0; i < 4; i++) mk('month', 30, 'r1');
    for (let i = 0; i < 2; i++) mk('year', 365, 'r1');
    for (let i = 0; i < 3; i++) mk('trial', 7, 'r1');
    for (let i = 0; i < 5; i++) mk('month', 30, 'r2');
    mk('year', 365, 'r2');
    return S;
  }

  /* =====================================================================
     LIVE implementation — Firebase Auth + Firestore + Cloud Functions
     ===================================================================== */
  function liveApi() {
    let app, auth, fs, fns, meCache = null, booting;
    const load = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(new Error('Could not load ' + src)); document.head.appendChild(s); });
    const boot = () => booting || (booting = (async () => {
      for (const f of ['app', 'auth', 'firestore', 'functions']) await load(`https://www.gstatic.com/firebasejs/10.12.2/firebase-${f}-compat.js`);
      app = firebase.initializeApp(FIREBASE_CONFIG); auth = firebase.auth(); fs = firebase.firestore(); fns = app.functions(FN_REGION);
    })());
    const call = async (name, data) => {
      await boot();
      try { return (await fns.httpsCallable(name)(data)).data; }
      catch (e) { const c = (e.details && e.details.code) || e.message; const er = new Error(c); er.code = c; throw er; }
    };
    const list = s => s.docs.map(d => ({ id: d.id, ...d.data() }));
    const loadMe = async u => {
      if (!u) { meCache = null; return null; }
      const d = await fs.collection('users').doc(u.uid).get();
      meCache = d.exists ? { uid: u.uid, ...d.data() } : null; return meCache;
    };
    const logErr = e => console.error(e);
    return {
      demo: false,
      async ready() { await boot(); const u = await new Promise(r => { const un = auth.onAuthStateChanged(x => { un(); r(x); }); }); return loadMe(u); },
      async login(u, p) {
        await boot();
        try { const c = await auth.signInWithEmailAndPassword(normUser(u) + '@' + LOGIN_DOMAIN, p); const m = await loadMe(c.user); if (!m) { await auth.signOut(); fail('bad-login'); } if (!m.active) { await auth.signOut(); fail('blocked'); } return m; }
        catch (e) { if (String(e.code || '').startsWith('auth/')) fail('bad-login'); throw e; }
      },
      async logout() { if (auth) await auth.signOut(); meCache = null; },
      me: () => meCache,
      brand: {
        watch: cb => { let un = () => { }; boot().then(() => { un = fs.collection('brand').doc('main').onSnapshot(s => cb(s.exists ? s.data() : {}), logErr); }); return () => un(); },
        set: async b => { await boot(); return fs.collection('brand').doc('main').set(b, { merge: true }); },
      },
      keys: {
        watch: cb => { let q = fs.collection('keys'); if (meCache.role !== 'super') q = q.where('owner', '==', meCache.uid); return q.onSnapshot(s => cb(list(s).sort((a, b) => b.created - a.created)), logErr); },
        generate: d => call('generateKeys', d),
        block: (id, on) => call('blockKey', { id, on }),
      },
      users: {
        watch: cb => { let q = fs.collection('users'); if (meCache.role !== 'super') q = q.where('parent', '==', meCache.uid); return q.onSnapshot(s => cb(list(s).filter(x => x.role !== 'super').map(x => ({ uid: x.id, ...x })).sort((a, b) => b.created - a.created)), logErr); },
        createReseller: d => call('createReseller', d),
        createAdmin: d => call('createAdmin', d),
        setActive: (uid, on) => call('setUserActive', { uid, on }),
        resetPassword: (uid, password) => call('resetPassword', { uid, password }),
      },
      tenants: {
        watch: cb => {
          if (meCache.role === 'admin') return fs.collection('tenants').doc(meCache.tenantId).onSnapshot(s => cb(s.exists ? [{ id: s.id, ...s.data() }] : []), logErr);
          let q = fs.collection('tenants'); if (meCache.role === 'reseller') q = q.where('reseller', '==', meCache.uid);
          return q.onSnapshot(s => cb(list(s)), logErr);
        },
      },
      licence: {
        activate: key => call('activateLicence', { key }),
        renew: (key, tenantId) => call('renewLicence', { key, tenantId }),
      },
      staffLookup: (tenantId, phone) => call('staffLookup', { tenantId, phone }),
      bootstrap: d => call('bootstrapSuper', d),
      firestore: async () => { await boot(); return fs; },
    };
  }

  const api = DEMO ? demoApi() : liveApi();
  window.Core = Object.assign(api, { DEMO, DAY, KEY_TYPES, keyDays, typeLabel, licState: licence, errText, normKey, normUser, validUser });
})();
