package com.selfcontrolbuddy.agent.data

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

class Prefs(context: Context) {
    private val sp: SharedPreferences =
        context.applicationContext.getSharedPreferences("buddy_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = sp.getString("server_url", "")?.trimEnd('/') ?: ""
        set(value) = sp.edit().putString("server_url", value.trim().trimEnd('/')).apply()

    var deviceToken: String
        get() = sp.getString("device_token", "") ?: ""
        set(value) = sp.edit().putString("device_token", value).apply()

    var deviceId: String
        get() = sp.getString("device_id", "") ?: ""
        set(value) = sp.edit().putString("device_id", value).apply()

    var deviceName: String
        get() = sp.getString("device_name", "Android Device") ?: "Android Device"
        set(value) = sp.edit().putString("device_name", value).apply()

    val isPaired: Boolean
        get() = serverUrl.isNotBlank() && deviceToken.isNotBlank()

    var powerMode: String
        get() = sp.getString("power_mode", "eco") ?: "eco"
        set(value) = sp.edit().putString("power_mode", value).apply()

    var activeUntil: Long
        get() = sp.getLong("active_until", 0L)
        set(value) = sp.edit().putLong("active_until", value).apply()

    var ecoSyncMinutes: Int
        get() = sp.getInt("eco_sync_minutes", 45)
        set(value) = sp.edit().putInt("eco_sync_minutes", value.coerceIn(15, 180)).apply()

    var ecoWifiOnly: Boolean
        get() = sp.getBoolean("eco_wifi_only", false)
        set(value) = sp.edit().putBoolean("eco_wifi_only", value).apply()

    var isLocked: Boolean
        get() = sp.getBoolean("is_locked", false)
        set(value) = sp.edit().putBoolean("is_locked", value).apply()

    var lockMessage: String
        get() = sp.getString("lock_message", "Device locked by your accountability partner.")
            ?: "Device locked by your accountability partner."
        set(value) = sp.edit().putString("lock_message", value).apply()

    var lastSyncAt: Long
        get() = sp.getLong("last_sync_at", 0L)
        set(value) = sp.edit().putLong("last_sync_at", value).apply()

    var vpnEnabled: Boolean
        get() = sp.getBoolean("vpn_enabled", false)
        set(value) = sp.edit().putBoolean("vpn_enabled", value).apply()

    var fcmToken: String
        get() = sp.getString("fcm_token", "") ?: ""
        set(value) = sp.edit().putString("fcm_token", value).apply()

    fun getBlockedPackages(): Set<String> =
        sp.getStringSet("blocked_packages", emptySet())?.toSet() ?: emptySet()

    fun getBlockedDomains(): Set<String> =
        sp.getStringSet("blocked_domains", emptySet())?.toSet() ?: emptySet()

    fun getAppDailyLimits(): Map<String, Int> {
        val raw = sp.getString("app_daily_limits", "{}") ?: "{}"
        val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return emptyMap()
        val map = mutableMapOf<String, Int>()
        val keys = obj.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            map[k] = obj.optInt(k)
        }
        return map
    }

    fun applyPolicy(policy: DevicePolicy) {
        val blockedPkgs = policy.appRules.filter { it.blocked }.map { it.packageName }.toSet()
        val blockedDomains = policy.domainRules.filter { it.blocked }.map { it.domain.lowercase() }.toSet()
        val limitsObj = JSONObject()
        for (rule in policy.appRules) {
            if (rule.dailyLimitMinutes != null && rule.dailyLimitMinutes >= 0) {
                limitsObj.put(rule.packageName, rule.dailyLimitMinutes)
            }
        }

        sp.edit()
            .putString("power_mode", policy.powerMode)
            .putLong("active_until", policy.activeUntil ?: 0L)
            .putInt("eco_sync_minutes", policy.ecoSyncMinutes)
            .putBoolean("eco_wifi_only", policy.ecoWifiOnly)
            .putBoolean("is_locked", policy.isLocked)
            .putString("lock_message", policy.lockMessage)
            .putStringSet("blocked_packages", blockedPkgs)
            .putStringSet("blocked_domains", blockedDomains)
            .putString("app_daily_limits", limitsObj.toString())
            .apply()
    }

    @Synchronized
    fun queueHistoryEvent(event: HistoryEvent) {
        val arr = runCatching { JSONArray(sp.getString("pending_history", "[]")) }.getOrNull() ?: JSONArray()
        arr.put(event.toJson())
        // Cap queue at 400 items to keep Eco storage tiny
        val trimmed = if (arr.length() > 400) {
            val next = JSONArray()
            for (i in (arr.length() - 400) until arr.length()) next.put(arr.get(i))
            next
        } else {
            arr
        }
        sp.edit().putString("pending_history", trimmed.toString()).apply()
    }

    @Synchronized
    fun drainHistoryEvents(): JSONArray {
        val arr = runCatching { JSONArray(sp.getString("pending_history", "[]")) }.getOrNull() ?: JSONArray()
        sp.edit().putString("pending_history", "[]").apply()
        return arr
    }

    @Synchronized
    fun restoreHistoryEvents(events: JSONArray) {
        if (events.length() == 0) return
        val existing = runCatching { JSONArray(sp.getString("pending_history", "[]")) }.getOrNull() ?: JSONArray()
        val combined = JSONArray()
        for (i in 0 until events.length()) combined.put(events.get(i))
        for (i in 0 until existing.length()) combined.put(existing.get(i))
        sp.edit().putString("pending_history", combined.toString()).apply()
    }

    fun isDomainBlocked(hostOrUrl: String): Boolean {
        val cleaned = hostOrUrl.trim().lowercase()
            .removePrefix("https://")
            .removePrefix("http://")
            .substringBefore("/")
            .substringBefore("?")
            .substringBefore(":")
            .removePrefix("www.")
        if (cleaned.isEmpty()) return false
        return getBlockedDomains().any { blocked ->
            cleaned == blocked || cleaned.endsWith(".$blocked")
        }
    }

    fun clearLockForRelease() {
        sp.edit().putBoolean("is_locked", false).apply()
    }
}
