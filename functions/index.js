/**
 * Vignesh Hospital Attendance — automatic WhatsApp reminders
 *
 * Runs every minute (Asia/Kolkata). For every staff member it works out the
 * IN / OUT time the same way the web page does:
 *   branch timing ON  -> that branch's IN/OUT time
 *   branch timing OFF -> common default time (config/main start / end)
 * When a reminder is due it sends the staff member's personal attendance link
 * on WhatsApp (WhatsApp Cloud API template message) and records it in the
 * "remind" collection, so the admin page shows "Sent" and nothing is sent twice.
 *
 * Secrets (set once):
 *   firebase functions:secrets:set WA_TOKEN      (WhatsApp Cloud API permanent token)
 *   firebase functions:secrets:set WA_PHONE_ID   (WhatsApp phone number ID)
 */
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret, defineString } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const logger = require("firebase-functions/logger");

initializeApp();
const db = getFirestore();

const WA_TOKEN = defineSecret("WA_TOKEN");
const WA_PHONE_ID = defineSecret("WA_PHONE_ID");
const TEMPLATE_LANG = defineString("TEMPLATE_LANG", { default: "en" }); // language code of the approved template
const SKIP_SUNDAY = defineString("SKIP_SUNDAY", { default: "true" });
const LATE_WINDOW_MIN = 60; // do not send a reminder more than 60 min after it was due

const pad = (n) => String(n).padStart(2, "0");
const toMin = (t) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + m; };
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
    in: on ? b.inTime : cfg.start || "09:00",
    out: on ? b.outTime : cfg.end || "17:00",
    branchName: b ? b.name : "",
  };
}

function phoneE164(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.length === 10) d = "91" + d;
  return d;
}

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
  { schedule: "every 1 minutes", timeZone: "Asia/Kolkata", region: "asia-south1", secrets: [WA_TOKEN, WA_PHONE_ID] },
  async () => {
    const cfgSnap = await db.collection("config").doc("main").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    if (!cfg.autoSend) return;

    const { date, hm, weekday } = nowIST();
    if (SKIP_SUNDAY.value() === "true" && weekday === "Sun") return;
    if (!cfg.url) { logger.warn("config.main.url (app link) is empty — set it in the admin page"); return; }

    const nowMin = toMin(hm);
    const before = Number(cfg.before) || 0;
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
