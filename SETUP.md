# Vignesh Hospital Attendance — Deploy guide

```
vignesh-attendance/
├── public/index.html        ← the app (admin page + staff check-in page)
├── functions/index.js       ← automatic WhatsApp reminders (runs every minute)
├── functions/package.json
├── firebase.json
├── firestore.rules
└── firestore.indexes.json
```

## 1. Firebase project
1. https://console.firebase.google.com → **Add project** (e.g. `vignesh-attendance`).
2. **Build → Firestore Database → Create database** → location `asia-south1 (Mumbai)`.
3. **Project settings → Your apps → Web (</>)** → register → copy the `firebaseConfig` object.
4. For automatic WhatsApp reminders, switch the project to the **Blaze** plan (scheduled functions need it).

## 2. Fill the config in `public/index.html`
Find the `CONFIG` block near the top of the `<script>`:

```js
const FIREBASE_CONFIG = { apiKey:"...", authDomain:"...", projectId:"...", appId:"..." };
const APP_URL = "https://vignesh-attendance.web.app";       // your hosted link
```
If `FIREBASE_CONFIG` stays `null`, the page runs in demo mode (no login, data stays in that browser).
Set `APP_URL` to the public HTTPS hosting URL before sharing WhatsApp messages; local preview URLs such as `127.0.0.1` are blocked because recipients cannot open them.

## 3. Create the admin login
The admin page is protected by Firebase Authentication (the old PIN has been removed).

1. **Build → Authentication → Get started → Sign-in method → Email/Password → Enable.**
2. **Authentication → Users → Add user** → enter the admin's email and a strong password.
   Copy the **User UID** shown in the list.
3. **Firestore Database → Start collection** → collection ID `admins` → document ID = **that UID**
   → add any field (e.g. `name` = `Admin`) → Save.
   Repeat steps 2–3 for every person who should use the admin page.
   Only accounts listed in `admins` can open the admin page; anyone else is signed out.

## 4. Deploy
```bash
npm install -g firebase-tools
firebase login
cd vignesh-attendance
firebase use --add                 # pick your project
firebase deploy --only hosting,firestore
```
`--only firestore` uploads the security rules in `firestore.rules` — always deploy them.
Open `https://<project>.web.app/#admin` → sign in with the admin email and password.

## 5. First setup in the admin page
1. **பிரான்ச்கள் / Branches** → add each branch: name, Google Maps link, radius, IN time, OUT time, tick **பிரான்ச் நேரம் ஆன்**.
   The ON/OFF switch in the branch table: ON = branch's own time, OFF = common default time.
2. **ஊழியரைச் சேர்க்க / Add staff** → name, phone, department, branch (time comes from the branch).
3. **நேரம் & WhatsApp நினைவூட்டல்** → paste the app link, template name, tick automatic sending, **சேமி**.
4. Send each person their link with the **WhatsApp** button.

## 6. Automatic WhatsApp reminders (optional)
Needs a WhatsApp Business account on Meta (WhatsApp Cloud API).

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
3. Deploy the function:
   ```bash
   firebase deploy --only functions
   ```
The function checks every minute. For each staff member it sends the link at their branch's IN time
(minus the "minutes before" setting) and at OUT time (only if they marked IN). Staff on official leave
are skipped, Sundays are skipped (`SKIP_SUNDAY=false` to send on Sundays), and nothing is sent twice.
Sent / failed status shows in the admin page under **இன்றைய WhatsApp நினைவூட்டல்கள்**.

## 7. What the security rules allow
- **Admins** (signed in and listed in `admins`): read and change everything.
- **Staff** (no login, personal link): read only their own staff record and attendance record,
  mark **IN once** and **OUT once** for themselves. They cannot list other staff, change times
  afterwards, set leave, or touch settings, branches or reminders.
- **Everyone else**: can read branch settings (needed for the GPS check) and nothing more.
- The WhatsApp Cloud Function uses the Admin SDK and is not limited by the rules.

GPS works only over HTTPS — Firebase Hosting gives that.
