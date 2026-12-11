/**
 * Vignesh Hospital Attendance — server code
 *
 * 1. attendance (callable)   — the ONLY way staff can mark IN / OUT. Checks, on the server:
 *      - the staff link is locked to one phone (first phone that opens it)
 *      - the phone is on a branch Wi-Fi (public IP of the request matches the branch's registered IP)
 *      - the phone's GPS is inside the branch radius, with good accuracy
 *      - the time window (IN opens N min before the branch IN time, closes M min after)
 *      - one IN and one OUT per day
 *    and records the time from the server clock (India time), never the phone's clock.
 * 2. registerWifi (callable) — admin, standing at a branch on its Wi-Fi, saves that Wi-Fi's public IP.
 * 3. attendanceReminders (scheduled) — automatic WhatsApp reminders, for every hospital with a valid licence.
 * 4. Super admin / reseller / licence functions (bottom of this file): bootstrapSuper, createReseller,
 *    generateKeys, blockKey, createAdmin, setUserActive, resetPassword, activateLicence, renewLicence.
 *
 * Hospitals (tenants): "main" = Vignesh Hospital, data stays at the root (config/, staff/, att/ …) exactly as before.
 * Every other hospital's data lives under tenants/<id>/config, staff, att, remind, devices, deviceOwners.
 * Licence of each hospital: tenants/<id> (for main: tenants/main, created from the super admin panel).
 * Until tenants/main exists, Vignesh keeps working with the old "admins" login and no licence check.
 *
 * Secrets for WhatsApp (set once):
 *   firebase functions:secrets:set WA_TOKEN      (WhatsApp Cloud API permanent token)
 *   firebase functions:secrets:set WA_PHONE_ID   (WhatsApp phone number ID)
 */
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret, defineString } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const logger = require("firebase-functions/logger");
const crypto = require("crypto");

initializeApp();
const db = getFirestore();

const REGION = "asia-south1";
const LOGIN_DOMAIN = "users.vhattendance.app"; // must match public/core.js and public/index.html
const DAY = 86400000;

/* ---------------- hospitals (tenants) ---------------- */
const cleanTid = (t) => { const s = String(t || "main").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40); return s || "main"; };
/** where a hospital's data lives: main = root, others = tenants/<id> */
const base = (tid) => (tid === "main" ? db : db.collection("tenants").doc(tid));
function licenceOk(t, now = Date.now()) {
  return !!(t && t.active !== false && t.activatedAt && (t.expiresAt == null || t.expiresAt > now));
}
/** null = OK. main without a licence doc = legacy mode (allowed). */
async function licenceProblem(tid) {
  const t = await db.collection("tenants").doc(tid).get();
  if (!t.exists) return tid === "main" ? null : "nostaff";
  return licenceOk(t.data()) ? null : "licence";
}
const WA_TOKEN = defineSecret("WA_TOKEN");
const WA_PHONE_ID = defineSecret("WA_PHONE_ID");
const TEMPLATE_LANG = defineString("TEMPLATE_LANG", { default: "en" }); // language code of the approved template
const SKIP_SUNDAY = defineString("SKIP_SUNDAY", { default: "true" });
const LATE_WINDOW_MIN = 60; // do not send a reminder more than 60 min after it was due

const pad = (n) => String(n).padStart(2, "0");
const toMin = (t) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + m; };
const fromMin = (x) => { x = ((x % 1440) + 1440) % 1440; return `${pad(Math.floor(x / 60))}:${pad(x % 60)}`; };
const t12 = (t) => { let [h, m] = t.split(":").map(Number); const ap = h < 12 ? "AM" : "PM"; h = h % 12 || 12; return `${h}:${pad(m)} ${ap}`; };

/** Current date / time in India, independent of the server clock's zone. */
function nowIST() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(new Date()).map((x) => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, weekday: p.weekday };
}

/** Same rule as the web page: branch timing ON -> branch time, else common time. */
function shiftFor(staff, cfg) {
  const b = (cfg.branches || []).find((x) => x.id === staff.branch);
  const on = !!(b && b.timeOn && b.inTime && b.outTime);
  return {
    in: on ? b.inTime : cfg.start || "10:00",
    out: on ? b.outTime : cfg.end || "20:30",
    branchName: b ? b.name : "",
  };
}

function phoneE164(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "0") d = d.slice(1); // 098765 43210 -> 9876543210
  if (d.length === 10) d = "91" + d;
  return d;
}

/* ------------------------------------------------------------------ */
/* Attendance checks                                                   */
/* ------------------------------------------------------------------ */

const num = (v, d) => (v === "" || v === null || v === undefined || !Number.isFinite(Number(v)) ? d : Number(v));
const bool = (v, d) => (typeof v === "boolean" ? v : d);
/** Attendance rules from config/main, with safe defaults. */
const rulesOf = (cfg) => ({
  earlyMin: num(cfg.earlyMin, 0),   // 0 = no time window restriction
  inCutoff: num(cfg.inCutoff, 0),   // 0 = no cutoff restriction
  maxAcc: num(cfg.maxAcc, 100),     // reject GPS readings less accurate than this (metres)
  reqQr: bool(cfg.reqQr, true),     // main check: scan the branch's QR code
  rotQr: bool(cfg.rotQr, true),     // 30-second rotating QR (blocks photo/WhatsApp duplication)
  reqWifi: bool(cfg.reqWifi, false), // optional extra: branch Wi-Fi
  reqGps: bool(cfg.reqGps, false),   // optional extra: GPS inside the branch radius
  homeOnly: bool(cfg.homeOnly, false),
});

function distM(a, b, c, d) {
  const R = 6371000, r = (x) => (x * Math.PI) / 180, dl = r(c - a), dn = r(d - b);
  const h = Math.sin(dl / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(dn / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}
const nearest = (brs, lat, lng) =>
  brs.reduce((best, b) => { const d = distM(b.lat, b.lng, lat, lng); return !best || d < best.d ? { b, d } : best; }, null)?.b || null;

/**
 * Public IP of the phone. Behind Google's front end the real client address is the LAST
 * entry of X-Forwarded-For (anything before it could be sent by the client itself).
 */
function clientIp(req) {
  const xff = String(req?.headers?.["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : String(req?.ip || req?.socket?.remoteAddress || "");
}

/** Network key: IPv4 address as-is, IPv6 reduced to its /64 network (phones rotate the rest). */
function netKey(ip) {
  ip = String(ip || "").trim().toLowerCase().split("%")[0];
  const v4 = ip.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1];
  if (!ip.includes(":")) return "";
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return "";
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

/** Stop with a reason code the web page turns into a Tamil / English message. */
const fail = (reason, extra = {}) => {
  logger.warn("refused", { reason, ...extra }); // so a refused IN/OUT can be traced in the logs
  return new HttpsError("failed-precondition", reason, { reason, ...extra });
};

/** hospital admin of this tenant: new login (users/<uid>) or, for main, the old "admins" list */
async function isAdminUid(uid, tid = "main") {
  if (!uid) return false;
  const u = await db.collection("users").doc(uid).get();
  if (u.exists) { const d = u.data(); return d.role === "admin" && d.active !== false && d.tenantId === tid; }
  return tid === "main" && (await db.collection("admins").doc(uid).get()).exists;
}
/** tenant of a signed-in hospital admin, or null */
async function adminTenant(uid) {
  if (!uid) return null;
  const u = await db.collection("users").doc(uid).get();
  if (u.exists) { const d = u.data(); return d.role === "admin" && d.active !== false ? d.tenantId : null; }
  return (await db.collection("admins").doc(uid).get()).exists ? "main" : null;
}

/** 30-second rotating QR token (HMAC-SHA256) and verification. */
const QR_VALID_SLOTS = 10;   // 5 minutes after the QR was shown
function qrToken(secret, branchId, slot) {
  return crypto.createHmac("sha256", String(secret)).update(`${branchId}:${slot}`).digest("hex").slice(0, 16);
}
function verifyQr(all, q, rotOnly) {
  if (!q || typeof q.t !== "string" || q.t.length < 16) return { br: null, reason: "qr" };
  const b = all.find((x) => x.id === q.b && typeof x.qr === "string" && x.qr.length >= 16);
  if (!b) return { br: null, reason: "qrbad" };
  if (q.slot !== undefined && q.slot !== null && q.slot !== "") {
    const slot = Number(q.slot);
    if (!Number.isInteger(slot)) return { br: null, reason: "qrbad" };
    const nowSlot = Math.floor(Date.now() / 30000);
    // A scanned QR stays valid for 5 minutes (10 × 30 s), so staff have time to submit; 1 min of clock slack ahead.
    if (nowSlot - slot > QR_VALID_SLOTS || slot - nowSlot > 2) return { br: null, reason: "qrexp" };
    const expected = qrToken(b.qr, b.id, slot);
    const a = Buffer.from(expected, "utf8"), c = Buffer.from(String(q.t), "utf8");
    if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) return { br: null, reason: "qrbad" };
    return { br: b, reason: null };
  }
  if (rotOnly) return { br: null, reason: "qrexp" };
  return b.qr === q.t ? { br: b, reason: null } : { br: null, reason: "qrbad" };
}

/** Strict 1-to-1 phone lock: 1 staff <-> 1 phone. Admin can reset via devices/{sid}. */
async function bindDevice(B, sid, device, saved) {
  if (typeof device !== "string" || !/^[a-f0-9]{32}$/.test(device)) throw fail("device");
  const ref = B.collection("devices").doc(sid);
  const ownerRef = B.collection("deviceOwners").doc(device);
  await db.runTransaction(async (tx) => {
    const [d, o] = await Promise.all([tx.get(ref), tx.get(ownerRef)]);
    const dd = d.exists ? d.data() : null, locked = !!(dd && dd.key);
    // "Phone reset" was pressed: the old phone (its key kept in `revoked`) may not take this person back.
    if (!locked && dd && dd.revoked === device) throw fail("relink");
    // The phone used the staff ID it remembered (QR scan, no personal link) but the lock is gone:
    // make the phone forget that person instead of re-locking it.
    if (saved === true && !locked) throw fail("relink");
    if (locked && dd.key !== device) throw fail("device");
    // This phone is recorded as another person's. Only refuse if that lock is still real: the person
    // exists and their lock still points at this phone. Otherwise (deleted / reset / re-locked
    // elsewhere) the record is stale and is taken over.
    let takeOwner = !o.exists;
    const other = o.exists ? o.data().sid : null;
    if (other && other !== sid) {
      const [od, os] = await Promise.all([tx.get(B.collection("devices").doc(other)), tx.get(B.collection("staff").doc(other))]);
      if (os.exists && od.exists && od.data().key === device) throw fail("deviceused", { other: os.data().name || "" });
      takeOwner = true;
    }
    if (!locked) tx.set(ref, { key: device, at: FieldValue.serverTimestamp() });
    if (takeOwner) tx.set(ownerRef, { sid, at: FieldValue.serverTimestamp() });
  });
}

exports.attendance = onCall({ region: REGION }, async (request) => {
  const { action, sid, device } = request.data || {};
  const lat = Number(request.data?.lat), lng = Number(request.data?.lng), acc = Math.round(Number(request.data?.acc));
  const tid = cleanTid(request.data?.tenantId), B = base(tid);
  const lic = await licenceProblem(tid);
  if (lic) throw fail(lic);
  const cfgSnap = await B.collection("config").doc("main").get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {}, R = rulesOf(cfg);
  const all = cfg.branches || [];
  const q = request.data?.qr || {};
  const qrCheck = verifyQr(all, q, R.rotQr);
  const qrBr = qrCheck.br;

  /* When a staff member scans a branch QR on a phone that hasn't selected their name yet */
  if (action === "staffList") {
    if (!qrBr) throw fail(qrCheck.reason || "qr");
    const staffListSnap = await B.collection("staff").orderBy("name").get();
    return {
      org: cfg.orgName || "",
      branch: { id: qrBr.id, name: qrBr.name },
      date: nowIST().date,
      staff: staffListSnap.docs.map((d) => ({ id: d.id, name: d.data().name, branch: d.data().branch || "" })),
    };
  }

  if (typeof sid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(sid)) throw fail("nostaff");

  const staffSnap = await B.collection("staff").doc(sid).get();
  if (!staffSnap.exists) throw fail("nostaff");
  const s = staffSnap.data();
  const now = nowIST(), nowMin = toMin(now.hm);

  // An admin opening a staff link (e.g. "Open link" in the admin page) only previews it:
  // the phone is not locked and nothing can be marked.
  const preview = await isAdminUid(request.auth?.uid, tid);

  if (action === "hello") {
    if (!preview) await bindDevice(B, sid, device, request.data?.saved);
    const sh = shiftFor(s, cfg);
    return { org: cfg.orgName || "", name: s.name, date: now.date, needGps: R.reqGps, needQr: R.reqQr, preview,
      shiftIn: sh.in, shiftOut: sh.out,
      qr: q.t ? (qrBr ? qrBr.name : false) : null, qrReason: qrCheck.reason };
  }
  // in / out / perm (time range) / pout / pback / leave
  if (!["in", "out", "perm", "pout", "pback", "leave"].includes(action)) throw new HttpsError("invalid-argument", "action");
  if (preview) throw fail("admin");
  await bindDevice(B, sid, device, request.data?.saved);
  if (!all.length) throw fail("nobranch");

  // 1. Branch QR code (main check): the mark must come from scanning a branch's current QR.
  let br = null;
  if (R.reqQr) {
    if (!qrBr) throw fail(qrCheck.reason || "qr");
    br = qrBr;
  }

  // 2. Branch Wi-Fi (optional): the request must come from that branch's registered public IP.
  const ip = clientIp(request.rawRequest), net = netKey(ip);
  const located = all.filter((b) => Number.isFinite(b.lat) && Number.isFinite(b.lng));
  const hasPos = Number.isFinite(lat) && Number.isFinite(lng);
  const onWifi = net ? (br ? [br] : all).filter((b) => (b.wifi || []).includes(net)) : [];
  if (R.reqWifi && !onWifi.length) throw fail("wifi", { ip });
  if (!br && onWifi.length) br = (onWifi.length > 1 && hasPos && nearest(onWifi.filter((b) => located.includes(b)), lat, lng)) || onWifi[0];

  // 3. GPS (optional): good accuracy and inside the radius of that branch.
  let geo = null;
  if (R.reqGps && !hasPos) throw fail("nogps");
  if (hasPos) {
    const a = Number.isFinite(acc) ? acc : 9999;
    const target = br ? (located.includes(br) ? br : null) : nearest(located, lat, lng);
    if (target) {
      const dist = distM(target.lat, target.lng, lat, lng);
      const radius = Number(target.radius) || 50;
      geo = { lat, lng, acc: a, dist, inside: dist <= radius, branch: target.id, bname: target.name };
      if (R.reqGps) {
        if (a > R.maxAcc) throw fail("weak", { acc: a });
        if (!geo.inside) throw fail("far", { dist, bname: target.name });
      }
      if (!br) br = target;
    } else if (R.reqGps) throw fail("nobranch"); // GPS check is on but the branch location is not set
  }
  if (!br) br = all.find((b) => b.id === s.branch) || all[0]; // only if every check is switched off

  // 3. Home branch only (optional).
  if (R.homeOnly && br.id !== s.branch) throw fail("home");

  // 4. Time window, from the server clock (only enforced if > 0).
  const shift = shiftFor(s, cfg);
  if (action === "in") {
    const inMin = toMin(shift.in);
    if (R.earlyMin > 0 && nowMin < inMin - R.earlyMin) throw fail("early", { opens: fromMin(inMin - R.earlyMin) });
    if (R.inCutoff > 0 && nowMin > inMin + R.inCutoff) throw fail("closed");
  }

  // 5. Save attendance (IN / OUT / Permission / Leave).
  const ref = B.collection("att").doc(`${now.date}_${sid}`);
  const netRec = { ip, net, branch: onWifi.includes(br) ? br.id : "" };
  const via = R.reqQr ? "qr" : "link";
  const hmRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() || {};
    if (action === "leave") {
      if (cur.leave) throw fail("leave");
      const reason = String(request.data?.reason || "").replace(/\s+/g, " ").trim().slice(0, 100);
      tx.set(ref, {
        sid, name: s.name, date: now.date, month: now.date.slice(0, 7),
        leave: true, leaveReason: reason, leaveAt: FieldValue.serverTimestamp(), leaveBy: "self", leaveVia: via, leaveBranch: br.id,
      }, { merge: true });
    } else if (cur.leave) {
      throw fail("leave");
    } else if (action === "in") {
      if (cur.in) throw fail("donein");
      tx.set(ref, {
        sid, name: s.name, date: now.date, month: now.date.slice(0, 7),
        in: now.hm, inAt: FieldValue.serverTimestamp(), inGeo: geo, inNet: netRec, inBy: "self", inVia: via, inBranch: br.id,
        inShift: shift.in, // saved so "Late" stays correct even if the branch time changes later
      }, { merge: true });
    } else if (action === "perm") {
      if (cur.out) throw fail("doneout");
      const from = String(request.data?.from || "").trim();
      const to = String(request.data?.to || "").trim();
      if (!hmRe.test(from) || !hmRe.test(to) || to <= from) throw fail("permrange");
      const perms = Array.isArray(cur.perms) ? cur.perms.slice() : [];
      if (perms.length >= 6) throw fail("permmax");
      const reason = String(request.data?.reason || "").replace(/\s+/g, " ").trim().slice(0, 100);
      perms.push({ out: from, back: to, outAt: Date.now(), backAt: Date.now(), reason, branch: br.id, via });
      tx.set(ref, { sid, name: s.name, date: now.date, month: now.date.slice(0, 7), perms }, { merge: true });
    } else if (action === "pout" || action === "pback") {
      // Legacy permission toggle (still supported)
      if (!cur.in) throw fail("noin");
      if (cur.out) throw fail("doneout");
      const perms = Array.isArray(cur.perms) ? cur.perms.slice() : [];
      const open = perms.length && !perms[perms.length - 1].back ? perms[perms.length - 1] : null;
      if (action === "pout") {
        if (open) throw fail("permopen", { since: open.out });
        if (perms.length >= 6) throw fail("permmax");
        const reason = String(request.data?.reason || "").replace(/\s+/g, " ").trim().slice(0, 100);
        perms.push({ out: now.hm, outAt: Date.now(), reason, branch: br.id, via });
      } else {
        if (!open) throw fail("noperm");
        Object.assign(open, { back: now.hm, backAt: Date.now() });
      }
      tx.set(ref, { sid, name: s.name, date: now.date, month: now.date.slice(0, 7), perms }, { merge: true });
    } else {
      if (cur.out) throw fail("doneout");
      const perms = Array.isArray(cur.perms) ? cur.perms : [];
      if (perms.length && !perms[perms.length - 1].back) throw fail("permopen", { since: perms[perms.length - 1].out });
      tx.set(ref, {
        sid, name: s.name, date: now.date, month: now.date.slice(0, 7),
        out: now.hm, outAt: FieldValue.serverTimestamp(), outGeo: geo, outNet: netRec, outBy: "self", outVia: via, outBranch: br.id,
        outShift: shift.out,
      }, { merge: true });
    }
    logger.info(`[${tid}] ${action} ${s.name} @ ${br.name} ${now.hm} ip=${ip}`);
    return { ok: true, kind: action, time: now.hm, bname: br.name, dist: geo ? geo.dist : null };
  });
});

/** Admin only: save the public IP of the Wi-Fi the admin is connected to, for one branch. */
/** Public branch QR screens (no login). Without `branch`: the branch list for the main page.
 *  With `branch`: the current 30-second QR token. The branch secret never leaves the server. */
exports.qrScreen = onCall({ region: REGION }, async (request) => {
  const tid = cleanTid(request.data?.tenantId), B = base(tid);
  const lic = await licenceProblem(tid);
  if (lic) throw fail(lic);
  const ref = B.collection("config").doc("main");
  const cfg = (await ref.get()).data() || {};
  const all = cfg.branches || [];
  const id = request.data?.branch;
  if (!id) return { org: cfg.orgName || "", branches: all.map((b) => ({ id: b.id, name: b.name })) };
  let b = all.find((x) => x.id === id);
  if (!b) throw fail("nobranch");
  if (typeof b.qr !== "string" || b.qr.length < 16) {
    // first screen for this branch: create its secret (same format as the admin page)
    b = await db.runTransaction(async (tx) => {
      const c = (await tx.get(ref)).data() || {}, list = c.branches || [];
      const cur = list.find((x) => x.id === id);
      if (!cur) throw fail("nobranch");
      if (typeof cur.qr === "string" && cur.qr.length >= 16) return cur;
      const qr = crypto.randomBytes(12).toString("hex");
      tx.update(ref, { branches: list.map((x) => (x.id === id ? { ...x, qr } : x)) });
      return { ...cur, qr };
    });
  }
  const now = Date.now(), slot = Math.floor(now / 30000);
  return { org: cfg.orgName || "", name: b.name, slot, token: qrToken(b.qr, b.id, slot), now };
});

/** Admin "Phone reset": free the staff member's phone lock and block that old phone from re-locking.
 *  Pressing it again while no phone is locked clears the block (same phone may be used again). */
exports.resetDevice = onCall({ region: REGION }, async (request) => {
  const tid = await adminTenant(request.auth?.uid);
  if (!tid) throw new HttpsError("permission-denied", "Admin only");
  const sid = request.data?.sid;
  if (typeof sid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(sid)) throw new HttpsError("invalid-argument", "sid");
  const B = base(tid), ref = B.collection("devices").doc(sid);
  await db.runTransaction(async (tx) => {
    const d = await tx.get(ref), old = d.exists ? d.data().key || null : null;
    if (old) tx.delete(B.collection("deviceOwners").doc(old));
    tx.set(ref, { key: null, revoked: old, at: FieldValue.serverTimestamp() });
  });
  return { ok: true };
});

exports.registerWifi = onCall({ region: REGION }, async (request) => {
  const tid = await adminTenant(request.auth?.uid);
  if (!tid) throw new HttpsError("permission-denied", "Admin only");
  if (await licenceProblem(tid)) throw new HttpsError("failed-precondition", "Licence expired");
  const branch = request.data?.branch;
  const ip = clientIp(request.rawRequest), net = netKey(ip);
  /* The same Wi-Fi usually has both an IPv4 and an IPv6 address, and phones and laptops do not
     pick the same one. The admin page looks up both and sends them; the admin is trusted. */
  const extra = (Array.isArray(request.data?.extra) ? request.data.extra : []).slice(0, 4).map(netKey);
  const nets = [...new Set([net, ...extra].filter(Boolean))];
  logger.info("registerWifi", { branch, ip, nets, xff: request.rawRequest?.headers?.["x-forwarded-for"] });
  if (!nets.length) throw new HttpsError("failed-precondition", `Could not read the network address (${ip || "empty"})`);
  const ref = base(tid).collection("config").doc("main");
  return db.runTransaction(async (tx) => {
    const cfg = (await tx.get(ref)).data() || {};
    const brs = cfg.branches || [];
    const b = brs.find((x) => x.id === branch);
    if (!b) throw new HttpsError("not-found", "Branch not found");
    b.wifi = [...(b.wifi || []).filter((x) => !nets.includes(x)), ...nets].slice(-8); // keep the 8 most recent
    tx.set(ref, { branches: brs }, { merge: true });
    const others = brs.filter((x) => x.id !== b.id && (x.wifi || []).some((w) => nets.includes(w))).map((x) => x.name);
    return { ip, net, nets, bname: b.name, others };
  });
});

/* ------------------------------------------------------------------ */
/* Automatic WhatsApp reminders                                        */
/* ------------------------------------------------------------------ */

async function sendTemplate({ to, template, params, token, phoneId }) {
  const res = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: template,
        language: { code: TEMPLATE_LANG.value() },
        components: [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }],
      },
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
  return body;
}

async function remindTenant(tid, date, hm) {
    const B = base(tid);
    const cfgSnap = await B.collection("config").doc("main").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    if (!cfg.autoSend) return;

    if (!/^https:\/\/(?!localhost|127\.|0\.0\.0\.0)/i.test(String(cfg.url || ""))) {
      logger.warn(`[${tid}] ` + "config.main.url (app link) is empty or not a public https link — set it in the admin page");
      return;
    }

    const nowMin = toMin(hm);
    const before = cfg.before === undefined || cfg.before === "" ? 15 : Number(cfg.before) || 0; // default: 15 min before IN and OUT
    const template = cfg.tpl || "attendance_reminder";
    const link = String(cfg.url).split("#")[0].split("?")[0] + (tid === "main" ? "" : `?t=${tid}`);

    const [staffSnap, attSnap] = await Promise.all([
      B.collection("staff").get(),
      B.collection("att").where("date", "==", date).get(),
    ]);
    const att = Object.fromEntries(attSnap.docs.map((d) => [d.data().sid, d.data()]));

    for (const doc of staffSnap.docs) {
      const s = { id: doc.id, ...doc.data() };
      const a = att[s.id];
      if (a?.leave) continue;
      const shift = shiftFor(s, cfg);

      for (const kind of ["in", "out"]) {
        if (kind === "in" && a?.in) continue;          // already marked IN
        if (kind === "out" && (!a?.in || a?.out)) continue; // OUT only after IN, and not twice

        const due = (toMin(shift[kind]) - before + 1440) % 1440;
        const late = (nowMin - due + 1440) % 1440;
        if (late > LATE_WINDOW_MIN) continue;           // not due yet, or too late to send

        const ref = B.collection("remind").doc(`${date}_${s.id}_${kind}`);
        try {
          await ref.create({ sid: s.id, date, kind, at: hm, by: "auto", status: "sending" }); // claim: fails if already sent
        } catch { continue; }

        try {
          if (phoneE164(s.phone).length < 12) {
            throw new Error("staff phone is missing or invalid");
          }
          await sendTemplate({
            to: phoneE164(s.phone),
            template,
            params: [s.name, t12(shift[kind]), `${link}#s-${s.id}`], // {{1}} name, {{2}} time, {{3}} link
            token: WA_TOKEN.value(),
            phoneId: WA_PHONE_ID.value(),
          });
          await ref.set({ status: "sent" }, { merge: true });
          logger.info(`[${tid}] sent ${kind} reminder to ${s.name} (${shift.branchName})`);
        } catch (e) {
          await ref.set({ status: "failed", error: String(e.message || e) }, { merge: true });
          logger.error(`[${tid}] failed ${kind} reminder to ${s.name}: ${e.message}`);
        }
      }
    }
}

exports.attendanceReminders = onSchedule(
  { schedule: "every 1 minutes", timeZone: "Asia/Kolkata", region: REGION, secrets: [WA_TOKEN, WA_PHONE_ID] },
  async () => {
    const { date, hm, weekday } = nowIST();
    if (SKIP_SUNDAY.value() === "true" && weekday === "Sun") return;
    const ids = new Set(["main"]);
    (await db.collection("tenants").where("active", "==", true).get()).docs.forEach((d) => ids.add(d.id));
    for (const tid of ids) {
      if (await licenceProblem(tid)) continue; // expired / blocked → no reminders
      try { await remindTenant(tid, date, hm); } catch (e) { logger.error(`[${tid}] reminders: ${e.message}`); }
    }
  }
);

/* ================================================================== */
/* Super admin / reseller / licence                                    */
/* ================================================================== */
const { getAuth } = require("firebase-admin/auth");
const SETUP_CODE = defineSecret("SETUP_CODE");
const lfail = (code, status = "failed-precondition") => { throw new HttpsError(status, code, { code }); };
const KEY_TYPES = { unlimited: null, year: 365, month: 30, trial: 7 };
const keyDays = (type, days) => (type === "trial" ? Math.min(7, Math.max(1, Math.round(+days || 1))) : KEY_TYPES[type]);
const normUser = (u) => String(u || "").trim().toLowerCase();
const validUser = (u) => /^[a-z0-9._]{3,30}$/.test(u);
const normKey = (s) => String(s || "").toUpperCase().replace(/\s+/g, "");
const KEY_ALPH = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const rnd = (n) => Array.from({ length: n }, () => KEY_ALPH[crypto.randomInt(KEY_ALPH.length)]).join("");
const newKey = (prefix) => `${String(prefix || "VH").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4) || "VH"}-${rnd(4)}-${rnd(4)}-${rnd(4)}`;
const opts = { region: REGION };

async function caller(req, roles) {
  if (!req.auth) lfail("not-allowed", "unauthenticated");
  const d = await db.collection("users").doc(req.auth.uid).get();
  if (!d.exists) lfail("not-allowed", "permission-denied");
  const m = { uid: d.id, ...d.data() };
  if (!m.active || !roles.includes(m.role)) lfail("not-allowed", "permission-denied");
  return m;
}
async function newAuthUser(username, password, displayName) {
  username = normUser(username);
  if (!validUser(username)) lfail("bad-username", "invalid-argument");
  if (String(password || "").length < 6) lfail("weak-password", "invalid-argument");
  try {
    const u = await getAuth().createUser({ email: `${username}@${LOGIN_DOMAIN}`, password, displayName: displayName || username });
    return { uid: u.uid, username };
  } catch (e) {
    if (e.code === "auth/email-already-exists") lfail("user-taken", "already-exists");
    throw e;
  }
}
/** super: anyone but super; reseller: only users it created */
async function managed(m, uid) {
  const d = await db.collection("users").doc(String(uid || "")).get();
  if (!d.exists) lfail("not-found", "not-found");
  const u = d.data();
  if (m.role === "super" ? u.role === "super" : u.parent !== m.uid) lfail("not-allowed", "permission-denied");
  return { ref: d.ref, ...u };
}

/** one time: create the first super admin (needs the SETUP_CODE secret) */
exports.bootstrapSuper = onCall({ ...opts, secrets: [SETUP_CODE] }, async (req) => {
  const { username, password, name, setupCode } = req.data || {};
  if (!setupCode || setupCode !== SETUP_CODE.value()) lfail("not-allowed", "permission-denied");
  const any = await db.collection("users").where("role", "==", "super").limit(1).get();
  if (!any.empty) lfail("not-allowed", "already-exists");
  const u = await newAuthUser(username, password, name);
  await db.collection("users").doc(u.uid).set({ role: "super", username: u.username, name: name || "Super Admin", phone: "", parent: null, active: true, created: Date.now() });
  await db.collection("brand").doc("main").set({ name: "VH Attendance", tagline: "", color: "#0b4f8a", support: "", keyPrefix: "VH" }, { merge: true });
  return { uid: u.uid };
});

exports.createReseller = onCall(opts, async (req) => {
  await caller(req, ["super"]);
  const { name, phone, username, password } = req.data || {};
  if (!name) lfail("missing", "invalid-argument");
  const u = await newAuthUser(username, password, name);
  await db.collection("users").doc(u.uid).set({ role: "reseller", username: u.username, name, phone: phone || "", parent: "super", active: true, created: Date.now() });
  return { uid: u.uid };
});

exports.generateKeys = onCall(opts, async (req) => {
  await caller(req, ["super"]);
  let { type, days, count, owner, note } = req.data || {};
  if (!(type in KEY_TYPES)) lfail("bad-type", "invalid-argument");
  owner = owner || "super";
  if (owner !== "super") {
    const o = await db.collection("users").doc(owner).get();
    if (!o.exists || o.data().role !== "reseller") lfail("not-found", "not-found");
  }
  count = Math.min(500, Math.max(1, Math.round(+count || 1)));
  const brand = (await db.collection("brand").doc("main").get()).data() || {};
  const now = Date.now(), batch = db.batch(), out = [];
  for (let i = 0; i < count; i++) {
    const id = newKey(brand.keyPrefix);
    batch.create(db.collection("keys").doc(id), { type, days: keyDays(type, days), owner, status: "unused", created: now + i, note: String(note || "").slice(0, 80), tenantId: null, blocked: false, createdBy: req.auth.uid });
    out.push(id);
  }
  await batch.commit();
  return out;
});

exports.blockKey = onCall(opts, async (req) => {
  await caller(req, ["super"]);
  const ref = db.collection("keys").doc(normKey(req.data && req.data.id));
  if (!(await ref.get()).exists) lfail("not-found", "not-found");
  await ref.update({ blocked: !!(req.data && req.data.on) });
  return { ok: true };
});

/**
 * Hospital + admin login from one unused key of the caller's stock.
 * useMain (super admin only, once): the hospital is Vignesh — its existing root data is kept, nothing is moved.
 */
exports.createAdmin = onCall(opts, async (req) => {
  const m = await caller(req, ["super", "reseller"]);
  const { org, name, phone, username, password, useMain } = req.data || {};
  if (!org || !req.data.key) lfail("missing", "invalid-argument");
  if (useMain && m.role !== "super") lfail("not-allowed", "permission-denied");
  const seller = m.role === "super" ? "super" : m.uid;
  const keyRef = db.collection("keys").doc(normKey(req.data.key));
  const check = (k) => {
    if (!k.exists) lfail("key-missing", "not-found");
    const d = k.data();
    if (d.blocked) lfail("key-blocked");
    if (d.status !== "unused") lfail("key-used");
    if (d.owner !== seller) lfail("not-your-key", "permission-denied");
    return d;
  };
  check(await keyRef.get());
  const tRef = useMain ? db.collection("tenants").doc("main") : db.collection("tenants").doc();
  if (useMain && (await tRef.get()).exists) lfail("main-exists", "already-exists");
  const u = await newAuthUser(username, password, name || org);
  try {
    await db.runTransaction(async (tx) => {
      const k = check(await tx.get(keyRef));
      if (useMain && (await tx.get(tRef)).exists) lfail("main-exists", "already-exists");
      const now = Date.now();
      tx.update(keyRef, { status: "assigned", tenantId: tRef.id });
      tx.set(tRef, { name: org, adminUid: u.uid, reseller: seller, key: keyRef.id, keyType: k.type, keyDays: k.days, activatedAt: null, expiresAt: null, active: true, created: now });
      tx.set(db.collection("users").doc(u.uid), { role: "admin", username: u.username, name: name || "", phone: phone || "", parent: seller, tenantId: tRef.id, active: true, created: now });
      if (!useMain) {
        tx.set(tRef.collection("config").doc("main"), { orgName: org, start: "10:00", end: "20:30", before: 15, tpl: "attendance_reminder", autoSend: false, branches: [],
          earlyMin: 0, inCutoff: 0, maxAcc: 100, reqQr: true, rotQr: true, reqWifi: false, reqGps: false, homeOnly: false });
      }
    });
  } catch (e) {
    await getAuth().deleteUser(u.uid).catch(() => {});
    throw e;
  }
  return { uid: u.uid, tenantId: tRef.id };
});

exports.setUserActive = onCall(opts, async (req) => {
  const m = await caller(req, ["super", "reseller"]);
  const on = !!(req.data && req.data.on);
  const u = await managed(m, req.data && req.data.uid);
  await u.ref.update({ active: on });
  await getAuth().updateUser(u.ref.id, { disabled: !on });
  if (u.tenantId) await db.collection("tenants").doc(u.tenantId).update({ active: on });
  return { ok: true };
});

exports.resetPassword = onCall(opts, async (req) => {
  const m = await caller(req, ["super", "reseller"]);
  const password = String((req.data && req.data.password) || "");
  if (password.length < 6) lfail("weak-password", "invalid-argument");
  const u = await managed(m, req.data && req.data.uid);
  await getAuth().updateUser(u.ref.id, { password });
  return { ok: true };
});

/** hospital admin login, step 3: the serial key must be the hospital's current key; first use starts the clock */
exports.activateLicence = onCall(opts, async (req) => {
  const tid = await adminTenant(req.auth && req.auth.uid);
  if (!tid) lfail("not-allowed", "permission-denied");
  const tRef = db.collection("tenants").doc(tid);
  return db.runTransaction(async (tx) => {
    const t = await tx.get(tRef);
    if (!t.exists) { if (tid === "main") return { id: "main", legacy: true }; lfail("not-found", "not-found"); }
    const d = t.data();
    if (d.active === false) lfail("blocked", "permission-denied");
    if (normKey(req.data && req.data.key) !== d.key) lfail("bad-key", "permission-denied");
    const kRef = db.collection("keys").doc(d.key), k = await tx.get(kRef);
    if (k.exists && k.data().blocked) lfail("key-blocked");
    if (!d.activatedAt) {
      const now = Date.now(), days = keyDays(d.keyType, d.keyDays);
      d.activatedAt = now; d.expiresAt = days == null ? null : now + days * DAY;
      tx.update(tRef, { activatedAt: d.activatedAt, expiresAt: d.expiresAt });
      if (k.exists) tx.update(kRef, { status: "active", activatedAt: now });
    }
    return { id: t.id, ...d };
  });
});

/** apply a new unused key: admin (key from own seller), reseller (own stock, own hospitals), super (any) */
exports.renewLicence = onCall(opts, async (req) => {
  let role, uid = req.auth && req.auth.uid, tid;
  const u = uid ? await db.collection("users").doc(uid).get() : null;
  if (u && u.exists && u.data().active && ["super", "reseller"].includes(u.data().role)) { role = u.data().role; tid = cleanTid(req.data && req.data.tenantId); }
  else { tid = await adminTenant(uid); role = "admin"; if (!tid) lfail("not-allowed", "permission-denied"); }
  const tRef = db.collection("tenants").doc(tid);
  const kRef = db.collection("keys").doc(normKey(req.data && req.data.key));
  return db.runTransaction(async (tx) => {
    const t = await tx.get(tRef), k = await tx.get(kRef);
    if (!t.exists) lfail("not-found", "not-found");
    const d = t.data();
    if (role === "reseller" && d.reseller !== uid) lfail("not-allowed", "permission-denied");
    if (!k.exists) lfail("key-missing", "not-found");
    const kd = k.data();
    if (kd.blocked) lfail("key-blocked");
    if (kd.status !== "unused") lfail("key-used");
    if (role === "reseller" && kd.owner !== uid) lfail("not-your-key", "permission-denied");
    if (role === "admin" && kd.owner !== d.reseller) lfail("not-your-key", "permission-denied");
    const now = Date.now(), days = keyDays(kd.type, kd.days);
    const from = Math.max(now, d.expiresAt || now);
    const wasUnlimited = d.activatedAt && d.expiresAt == null;
    const upd = { expiresAt: days == null || wasUnlimited ? null : from + days * DAY, activatedAt: d.activatedAt || now, key: kRef.id, keyType: kd.type, keyDays: kd.days, active: true };
    tx.update(tRef, upd);
    tx.update(kRef, { status: "active", tenantId: tid, activatedAt: now });
    return { id: tid, ...d, ...upd };
  });
});
