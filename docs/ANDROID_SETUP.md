# Android Agent Setup (Honor & Samsung)

## 1. Build the APK

Open `/android` in **Android Studio** (or build via Gradle CLI with JDK 17+ and Android SDK 34):

```bash
cd android
./gradlew assembleDebug
```

Install onto your Honor phone or Samsung tablet via USB (`adb install app/build/outputs/apk/debug/app-debug.apk`) or copy the APK directly.

## 2. Pair with Your Friend's Console

1. Your friend opens the web dashboard and clicks **+ Pair**.
2. Enter a device label (e.g. `Honor Phone` or `Samsung Tablet`) to get a one-time **6-character pairing code** (valid 15 min).
3. On the Android app, enter your server URL (e.g. `https://buddy.example.com` or `http://192.168.1.10:4310` on local Wi-Fi) and the pairing code, then tap **Pair device**.

## 3. Grant Required Permissions

Inside the app, complete each button in order:

1. **Usage Access** — required for daily screen time & app limits.
2. **Accessibility Service** — enables instant app blocking, browser URL blocking, and on-demand Android 11+ screen snapshots.
3. **Lock Overlay** — allows showing the lockout screen over blocked apps.
4. **DNS Website Blocker** — starts the ultra-low-battery local DNS-only VPN (`10.255.255.1`).
5. **Device Admin** — allows `DevicePolicyManager.lockNow()` when your friend hits **Lock device**.
6. **Ignore Battery Optimization** — critical so Eco Mode check-ins aren't delayed or killed.

## 4. Honor (MagicOS) & Samsung (One UI) Battery Settings

Both manufacturers aggressively kill background apps. Tap **Open Honor / Samsung background app settings** inside the app and set:

### Honor (MagicOS)
- **Settings → Apps → App launch → Self-Control Buddy**
- Switch from *Manage automatically* to **Manage manually**
- Enable **Auto-launch**, **Secondary launch**, and **Run in background**
- Optional: Lock the app in the Recent Apps switcher so swiping away doesn't kill it.

### Samsung (One UI)
- **Settings → Apps → Self-Control Buddy → Battery → Unrestricted**
- **Settings → Device care → Battery → Background usage limits → Never sleeping apps → Add Self-Control Buddy**

## 5. Strong Anti-Bypass (Optional Device Owner Mode)

Standard Device Admin already prevents easy accidental uninstall, but if you want true self-control accountability where **you cannot force-stop, clear data, or uninstall the app without your friend**, enable **Device Owner** mode via `adb`:

1. Temporarily remove all Google/Honor/Samsung accounts from Settings (or do it right after factory reset — no reset needed if accounts are removed temporarily).
2. Enable USB debugging and run:
   ```bash
   adb shell dpm set-device-owner com.selfcontrolbuddy.agent/.service.BuddyDeviceAdminReceiver
   ```
3. Add your accounts back.

> **Important:** Save a recovery path! Your friend can generate a **one-time emergency release code** from **Settings → Generate release code** in the web dashboard to unlock the device at any time.

## 6. Optional: Instant Wake-Up Push via Firebase (FCM)

By default, **Eco Mode** works with zero Firebase setup by checking in every 15–120 minutes (default 45 min).

If you want your friend's **Lock Device**, **Active Mode**, or **Snapshot** buttons to wake your phone *immediately* while keeping Eco Mode battery usage ultra low:

1. Create a free Firebase project and register `com.selfcontrolbuddy.agent`.
2. Generate a Service Account JSON key under **Project Settings → Service accounts**.
3. Set in `server/.env`:
   ```env
   FCM_PROJECT_ID=your-project-id
   FCM_SERVICE_ACCOUNT_PATH=/path/to/service-account.json
   ```
4. Add `google-services.json` and the `com.google.firebase:firebase-messaging-ktx` dependency + a `FirebaseMessagingService` calling `EcoSyncWorker.triggerImmediate(this)` to `android/app/`.
