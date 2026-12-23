package com.selfcontrolbuddy.agent.util

import android.app.AppOpsManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import android.text.TextUtils
import com.selfcontrolbuddy.agent.service.BuddyDeviceAdminReceiver
import com.selfcontrolbuddy.agent.service.MonitorAccessibilityService
import org.json.JSONObject

object PermissionHelper {

    fun hasUsageAccess(context: Context): Boolean {
        val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        val mode = appOps.unsafeCheckOpNoThrow(
            AppOpsManager.OPSTR_GET_USAGE_STATS,
            Process.myUid(),
            context.packageName
        )
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun hasAccessibility(context: Context): Boolean {
        val expected = "${context.packageName}/${MonitorAccessibilityService::class.java.canonicalName}"
        val enabled = Settings.Secure.getString(
            context.contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        val splitter = TextUtils.SimpleStringSplitter(':')
        splitter.setString(enabled)
        while (splitter.hasNext()) {
            if (splitter.next().equals(expected, ignoreCase = true)) return true
        }
        return false
    }

    fun hasOverlay(context: Context): Boolean = Settings.canDrawOverlays(context)

    fun isBatteryExempt(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    fun isDeviceAdmin(context: Context): Boolean {
        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        return dpm.isAdminActive(ComponentName(context, BuddyDeviceAdminReceiver::class.java))
    }

    fun isDeviceOwner(context: Context): Boolean {
        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        return dpm.isDeviceOwnerApp(context.packageName)
    }

    fun permissionsJson(context: Context, vpnEnabled: Boolean): JSONObject = JSONObject().apply {
        put("usageAccess", hasUsageAccess(context))
        put("accessibility", hasAccessibility(context))
        put("overlay", hasOverlay(context))
        put("vpn", vpnEnabled)
        put("batteryExempt", isBatteryExempt(context))
        put("deviceAdmin", isDeviceAdmin(context))
        put("deviceOwner", isDeviceOwner(context))
    }

    fun buildAlerts(context: Context): List<Pair<String, String>> {
        val alerts = mutableListOf<Pair<String, String>>()
        if (!hasAccessibility(context)) {
            alerts.add("ACCESSIBILITY_OFF" to "Accessibility Service is disabled — app blocking and snapshots are paused.")
        }
        if (!hasUsageAccess(context)) {
            alerts.add("USAGE_ACCESS_OFF" to "Usage Access permission is disabled — daily screen time cannot be read.")
        }
        if (!isBatteryExempt(context)) {
            alerts.add("BATTERY_OPT_ACTIVE" to "Battery optimization is enabled — Honor/Samsung may stop Eco check-ins.")
        }
        return alerts
    }

    fun getBatteryStatus(context: Context): Pair<Int, Boolean> {
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        return pct to charging
    }

    /**
     * Deep-link helper for Honor (MagicOS) "App launch" and Samsung (One UI) "Sleeping apps"
     * settings, falling back to the app's detail settings screen.
     */
    fun openOemBackgroundSettings(context: Context) {
        val candidates = listOf(
            // Honor / Huawei MagicOS App Launch manager
            Intent().setComponent(
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")
            ),
            Intent().setComponent(
                ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity")
            ),
            // Samsung One UI Device Care / Battery
            Intent().setComponent(
                ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")
            ),
            Intent().setComponent(
                ComponentName("com.samsung.android.sm", "com.samsung.android.sm.battery.ui.BatteryActivity")
            ),
        )
        for (intent in candidates) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (intent.resolveActivity(context.packageManager) != null) {
                runCatching { context.startActivity(intent); return }
            }
        }
        val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.parse("package:${context.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(fallback)
    }
}
