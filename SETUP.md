# Vignesh Hospital Attendance — Deploy guide

```
vignesh-attendance/
├── public/index.html        ← the app (admin page + staff check-in page)
├── functions/index.js       ← server: attendance check (Wi-Fi + GPS + time), Wi-Fi registration, WhatsApp reminders
├── functions/package.json
├── firebase.json
├── firestore.rules
└── firestore.indexes.json
```

## How staff attendance is checked
Staff open their personal link **once** on their own phone (this registers the phone). After that they mark IN / OUT by
**scanning the QR code put up at the branch**. The **server** accepts it only if:

1. **Branch QR code** (main check, on by default) — the scan carries the branch's secret QR code. Admin page → Branches →
   **QR code** shows it; **Print** it and stick it at the entrance. **New QR** replaces the code — old printouts stop working
   (use it if a photo of the QR is being passed around).
2. **Branch Wi-Fi** (optional, off by default) — the phone is connected to a branch's Wi-Fi (its public IP matches one registered with **Register Wi-Fi here**).
3. **GPS** (optional, off by default) — the phone's location is inside that branch's radius and accurate enough.
   Turn 2 and 3 on in **Attendance rules** if you want extra checks on top of the QR.
4. **Time window** — IN opens 15 min before the branch's IN time and closes 2 hours after it (both adjustable). Marking after the IN time shows as **Late**; OUT before the OUT time shows as **Early**.
5. **Own phone** — each link is locked to the first phone that opens it. The admin can **Reset phone** when someone changes phones.
6. **Once a day** — one IN and one OUT per person per day. The time is taken from the server (India time), not the phone.

Staff cannot write to the database directly. When something fails (phone dead, router down) the admin uses **Mark IN / Mark OUT** in the admin page; that entry shows **By admin**.

## 1. Firebase project
1. https://console.firebase.google.com → **Add project** (e.g. `vignesh-attendance`).
2. **Build → Firestore Database → Create database** → location `asia-south1 (Mumbai)`.
3. **Project settings → Your apps → Web (</>)** → register → copy the `firebaseConfig` object.
4. Switch the project to the **Blaze** plan. The attendance check runs as a Cloud Function, which needs Blaze.
   A card is required, but a hospital's usage stays inside the free monthly allowance
   (2 million function calls). Set a **budget alert** (e.g. ₹100) in Google Cloud Billing to be safe.

## 2. Fill the config in `public/index.html`
Find the `CONFIG` block near the top of the `<script>`:

```js
const FIREBASE_CONFIG = { apiKey:"...", authDomain:"...", projectId:"...", appId:"..." };
const APP_URL = "https://vignesh-attendance.web.app";       // your hosted link
```
If `FIREBASE_CONFIG` stays `null`, the page runs in demo mode (no login, data stays in that browser;
the Wi-Fi check, phone lock and time window only work in the live version).
Set `APP_URL` to the public HTTPS hosting URL before sharing WhatsApp messages; local preview URLs such as `127.0.0.1` are blocked because recipients cannot open them.

## 3. Create the admin login
1. **Build → Authentication → Get started → Sign-in method → Email/Password → Enable.**
2. **Authentication → Users → Add user** → enter the admin's email and a strong password.
   Copy the **User UID** shown in the list.
3. **Firestore Database → Start collection** → collection ID `admins` → document ID = **that UID**
   → add any field (e.g. `name` = `Admin`) → Save.
   Repeat steps 2–3 for every person who should use the admin page (e.g. each branch in-charge).
   Only accounts listed in `admins` can open the admin page; anyone else is signed out.

## 4. Deploy
```bash
npm install -g firebase-tools
firebase login
cd vignesh-attendance
firebase use --add                 # pick your project
cd functions && npm install && cd ..
firebase deploy --only hosting,firestore,functions:attendance,functions:registerWifi
```
- `firestore` uploads the security rules — always deploy them.
- `functions:attendance,functions:registerWifi` are **required** — without them staff cannot mark attendance.
- The WhatsApp reminder function is deployed separately (section 7) because it needs WhatsApp secrets.

Open `https://<project>.web.app/#admin` → sign in with the admin email and password.

## 5. First setup in the admin page
1. **பிரான்ச்கள் / Branches** → the 3 branches are created automatically at the first sign-in, with their timings:
   | Branch | IN | OUT |
   |---|---|---|
   | Vignesh Hospital | 10:00 AM | 8:30 PM |
   | Ruthra Clinic | 10:00 AM | 8:30 PM |
   | RagaTV Channel | 10:00 AM | 7:00 PM |

   Their **location is empty** ("Location not set"). For each branch: stand at the entrance, tap **மாற்று / Edit**
   → **இப்போதைய இடம் / Use my location** → **Save changes**.
   WhatsApp reminders go **15 minutes before** each IN and OUT time (setting "Send how many minutes before").
   - Radius: 50 m is strict. If genuine staff inside the building get "not inside any branch area", raise it to 75–100 m.
2. **Register each branch's Wi-Fi** — go to each branch, connect your phone to **that branch's Wi-Fi**
   (turn mobile data off), open the admin page, and tap **இங்கு Wi-Fi பதிவு / Register Wi-Fi here**
   on that branch's row (tap twice to confirm). The branch's network address appears in the Wi-Fi column.
   - **Check it once:** on the same phone open https://whatismyip.com — the IPv4 or IPv6 address shown there
     should match (for IPv6, the first four groups). If it does not, tell your developer before going live.
   - If a branch has a separate staff/guest Wi-Fi on a different internet line, register that too (up to 5 per branch).
3. **ஊழியரைச் சேர்க்க / Add staff** → name, phone, department, branch (time comes from the branch).
4. **வருகைப் பதிவு விதிகள் / Attendance rules** → check the defaults, **சேமி**:
   | Setting | Default | Meaning |
   |---|---|---|
   | IN opens (minutes before) | 15 | IN can be marked from 15 min before the branch IN time |
   | IN closes (minutes after) | 120 | after this, staff must ask the admin |
   | Max GPS error (m) | 100 | readings less accurate than this are refused |
   | Branch Wi-Fi required | on | refuse mobile data / other Wi-Fi |
   | GPS required | on | refuse if outside the branch radius |
   | Home branch only | off | on = staff can mark only at their own branch |
5. **நேரம் & WhatsApp நினைவூட்டல்** → paste the app link, **சேமி**.
6. Send each person their link with the **WhatsApp** button.

## 6. Tell the staff
- Open your link **on your own phone** the first time — it gets locked to that phone.
  Always open it in the same browser (e.g. Chrome). Clearing browser data or changing phones locks you out → ask the admin to **Reset phone**.
- At the branch: **scan the branch QR code** with the phone camera, choose **IN** and tap **Submit**. Before leaving, scan again, choose **OUT**, **Submit**.
- **Special time (permission)** — stepping out during the shift: scan, choose **Special time**, type a reason (optional),
  **Submit** ("Going out"). On return: scan again, **Submit** ("I'm back"). OUT is blocked while a permission is open.
  The admin sees each permission (times, duration, reason) in the register, and the monthly total in the summary.
  Scan with the same phone and browser where you opened your link (if it says "Phone not registered", open your link once, then scan again).
  If the Wi-Fi / GPS rules are switched on, also connect to the branch Wi-Fi and allow location.
- Tip: add the link to the home screen (Chrome menu → *Add to Home screen*).

### When the branch's internet IP changes
Most broadband gives a **dynamic** IP that can change after a router restart. Signs: everyone at one branch
suddenly gets "Connect to the branch Wi-Fi…" (the message shows their network address).
Fix: the admin (or branch in-charge with an admin login) taps **Register Wi-Fi here** again at that branch.
To avoid this, ask the internet provider for a **static IP** for each branch.

## 7. Automatic WhatsApp reminders (optional)
Needs a WhatsApp Business account on Meta (WhatsApp Cloud API). Meta charges per message.

1. In Meta Business Manager create and get approved a **utility** template named `attendance_reminder`
   (same name as in the admin page) with 3 body variables, for example:
   > வணக்கம் {{1}}, உங்கள் வருகை நேரம் {{2}}. இந்த லிங்க்கைத் திறந்து பதிவு செய்யவும்: {{3}}

   {{1}} = name, {{2}} = IN or OUT time, {{3}} = the staff member's personal link.
   If the template language is not English, set `TEMPLATE_LANG` (e.g. `ta`) when deploying.
2. Set the secrets:
   ```bash
   firebase functions:secrets:set WA_TOKEN       # permanent access token
   firebase functions:secrets:set WA_PHONE_ID    # phone number ID
   ```
3. Deploy all functions:
   ```bash
   firebase deploy --only functions
   ```
The function checks every minute. For each staff member it sends the link at their branch's IN time
(minus the "minutes before" setting) and at OUT time (only if they marked IN). Staff on official leave
are skipped, Sundays are skipped (`SKIP_SUNDAY=false` to send on Sundays), and nothing is sent twice.
Sent / failed status shows in the admin page under **இன்றைய WhatsApp நினைவூட்டல்கள்**.

## 8. What the security rules allow
- **Admins** (signed in and listed in `admins`): read and change everything, including manual marks and phone resets.
- **Staff** (no login, personal link): can only watch their own attendance record. All marking goes through the
  `attendance` Cloud Function, which applies every check above.
- **Everyone else**: nothing.
- Cloud Functions use the Admin SDK and are not limited by the rules.

GPS works only over HTTPS — Firebase Hosting gives that.

---

## Super admin / Reseller / Licence keys (added)

Files: `public/panel.html` (super admin + reseller panel), `public/core.js` (panel logic, Firebase config),
`public/index.html` (hospital admin login now = Username + Password + Serial key), `functions/index.js`, `firestore.rules`.

**Vignesh Hospital keeps all its data.** It is hospital `main`: its data stays where it is (root `config`, `staff`, `att` …).
New hospitals get their own data under `tenants/<id>/…`. Their staff / QR links carry `?t=<id>`; Vignesh links are unchanged.

### One-time setup
1. Firebase console → Authentication → Sign-in method → **Email/Password** must be enabled (it already is for the old admin login).
2. Set the setup secret, then deploy everything:
   ```bash
   firebase functions:secrets:set SETUP_CODE      # any private word
   firebase deploy --only hosting,functions,firestore:rules
   ```
3. Open `https://attendance-booking-site.web.app/panel.html` → **முதல் முறை அமைப்பு** → enter SETUP_CODE + your username + password → this creates the **super admin** (works only once).
4. Log in to the panel. **மாஸ்டர் பிராண்ட்** → name, colour, support phone, key prefix.
5. **கீ** → create one key (e.g. Unlimited or 1 Year) in your own stock.
6. **அட்மின்கள்** → hospital name "சேலம் விக்னேஷ் ஹாஸ்பிட்டல்", username, password, that key, and tick
   **இது விக்னேஷ் ஹாஸ்பிட்டல் (இப்போதுள்ள தரவு அப்படியே)**. From now on Vignesh's admin logs in at `#admin` with Username + Password + Serial key.
   Until you do step 6, the old e-mail admin login keeps working without a key.

### Every day
* **Keys:** Unlimited / 1 Year / 1 Month / Trial (1–7 days). Choose how many and whose stock (yours or a reseller's) — that is how you sell keys to resellers.
* **Resellers:** create login → they see only their own key stock and their own hospitals, and can create hospital admins from their stock.
* **Hospital admins:** create from the panel → send Username + Password + Serial key on WhatsApp.
* Days start on the admin's first login. Renew adds days from today or the current end date. Expired → admin page locks, staff marking and reminders stop for that hospital.

### Three separate panels
| Panel | Address | Who |
|---|---|---|
| Super admin | `/super.html` | only the super admin |
| Reseller | `/reseller.html` | only resellers |
| Hospital admin | `/#admin` | hospital admins (Username + Password + Serial key) |

Each page lets in only its own role. `/panel.html` now just opens `/super.html`.
