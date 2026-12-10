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
 * 3. attendanceReminders (scheduled) — automatic WhatsApp reminders.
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

async function isAdminUid(uid) {
  if (!uid) return false;
  return (await db.collection("admins").doc(uid).get()).exists;
}

/** 30-second rotating QR token (HMAC-SHA256) and verification. */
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
    if (Math.abs(nowSlot - slot) > 1) return { br: null, reason: "qrexp" };
    const expected = qrToken(b.qr, b.id, slot);
    const a = Buffer.from(expected, "utf8"), c = Buffer.from(String(q.t), "utf8");
    if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) return { br: null, reason: "qrbad" };
    return { br: b, reason: null };
  }
  if (rotOnly) return { br: null, reason: "qrexp" };
  return b.qr === q.t ? { br: b, reason: null } : { br: null, reason: "qrbad" };
}

/** Strict 1-to-1 phone lock: 1 staff <-> 1 phone. Admin can reset via devices/{sid}. */
async function bindDevice(sid, device) {
  if (typeof device !== "string" || !/^[a-f0-9]{32}$/.test(device)) throw fail("device");
  const ref = db.collection("devices").doc(sid);
  const ownerRef = db.collection("deviceOwners").doc(device);
  await db.runTransaction(async (tx) => {
    const [d, o] = await Promise.all([tx.get(ref), tx.get(ownerRef)]);
    if (d.exists && d.data().key !== device) throw fail("device");
    if (o.exists && o.data().sid !== sid) throw fail("deviceused");
    if (!d.exists) tx.set(ref, { key: device, at: FieldValue.serverTimestamp() });
    if (!o.exists) tx.set(ownerRef, { sid, at: FieldValue.serverTimestamp() });
  });
}

exports.attendance = onCall({ region: REGION }, async (request) => {
  const { action, sid, device } = request.data || {};
  const lat = Number(request.data?.lat), lng = Number(request.data?.lng), acc = Math.round(Number(request.data?.acc));
  const cfgSnap = await db.collection("config").doc("main").get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {}, R = rulesOf(cfg);
  const all = cfg.branches || [];
  const q = request.data?.qr || {};
  const qrCheck = verifyQr(all, q, R.rotQr);
  const qrBr = qrCheck.br;

  /* When a staff member scans a branch QR on a phone that hasn't selected their name yet */
  if (action === "staffList") {
    if (!qrBr) throw fail(qrCheck.reason || "qr");
    const staffListSnap = await db.collection("staff").orderBy("name").get();
    return {
      branch: { id: qrBr.id, name: qrBr.name },
      date: nowIST().date,
      staff: staffListSnap.docs.map((d) => ({ id: d.id, name: d.data().name, branch: d.data().branch || "" })),
    };
  }

  if (typeof sid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(sid)) throw fail("nostaff");

  const staffSnap = await db.collection("staff").doc(sid).get();
  if (!staffSnap.exists) throw fail("nostaff");
  const s = staffSnap.data();
  const now = nowIST(), nowMin = toMin(now.hm);

  // An admin opening a staff link (e.g. "Open link" in the admin page) only previews it:
  // the phone is not locked and nothing can be marked.
  const preview = await isAdminUid(request.auth?.uid);

  if (action === "hello") {
    if (!preview) await bindDevice(sid, device);
    return { name: s.name, date: now.date, needGps: R.reqGps, needQr: R.reqQr, preview,
      qr: q.t ? (qrBr ? qrBr.name : false) : null, qrReason: qrCheck.reason };
  }
  // in / out / perm (time range) / pout / pback / leave
  if (!["in", "out", "perm", "pout", "pback", "leave"].includes(action)) throw new HttpsError("invalid-argument", "action");
  if (preview) throw fail("admin");
  await bindDevice(sid, device);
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
  const ref = db.collection("att").doc(`${now.date}_${sid}`);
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
    logger.info(`${action} ${s.name} @ ${br.name} ${now.hm} ip=${ip}`);
    return { ok: true, kind: action, time: now.hm, bname: br.name, dist: geo ? geo.dist : null };
  });
});

/** Admin only: save the public IP of the Wi-Fi the admin is connected to, for one branch. */
exports.registerWifi = onCall({ region: REGION }, async (request) => {
  if (!(await isAdminUid(request.auth?.uid))) throw new HttpsError("permission-denied", "Admin only");
  const branch = request.data?.branch;
  const ip = clientIp(request.rawRequest), net = netKey(ip);
  /* The same Wi-Fi usually has both an IPv4 and an IPv6 address, and phones and laptops do not
     pick the same one. The admin page looks up both and sends them; the admin is trusted. */
  const extra = (Array.isArray(request.data?.extra) ? request.data.extra : []).slice(0, 4).map(netKey);
  const nets = [...new Set([net, ...extra].filter(Boolean))];
  logger.info("registerWifi", { branch, ip, nets, xff: request.rawRequest?.headers?.["x-forwarded-for"] });
  if (!nets.length) throw new HttpsError("failed-precondition", `Could not read the network address (${ip || "empty"})`);
  const ref = db.collection("config").doc("main");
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

exports.attendanceReminders = onSchedule(
  { schedule: "every 1 minutes", timeZone: "Asia/Kolkata", region: REGION, secrets: [WA_TOKEN, WA_PHONE_ID] },
  async () => {
    const cfgSnap = await db.collection("config").doc("main").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    if (!cfg.autoSend) return;

    const { date, hm, weekday } = nowIST();
    if (SKIP_SUNDAY.value() === "true" && weekday === "Sun") return;
    if (!/^https:\/\/(?!localhost|127\.|0\.0\.0\.0)/i.test(String(cfg.url || ""))) {
      logger.warn("config.main.url (app link) is empty or not a public https link — set it in the admin page");
      return;
    }

    const nowMin = toMin(hm);
    const before = cfg.before === undefined || cfg.before === "" ? 15 : Number(cfg.before) || 0; // default: 15 min before IN and OUT
    const template = cfg.tpl || "attendance_reminder";
    const base = String(cfg.url).split("#")[0];

    const [staffSnap, attSnap] = await Promise.all([
      db.collection("staff").get(),
      db.collection("att").where("date", "==", date).get(),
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

        const ref = db.collection("remind").doc(`${date}_${s.id}_${kind}`);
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
            params: [s.name, t12(shift[kind]), `${base}#s-${s.id}`], // {{1}} name, {{2}} time, {{3}} link
            token: WA_TOKEN.value(),
            phoneId: WA_PHONE_ID.value(),
          });
          await ref.set({ status: "sent" }, { merge: true });
          logger.info(`sent ${kind} reminder to ${s.name} (${shift.branchName})`);
        } catch (e) {
          await ref.set({ status: "failed", error: String(e.message || e) }, { merge: true });
          logger.error(`failed ${kind} reminder to ${s.name}: ${e.message}`);
        }
      }
    }
  }
);
