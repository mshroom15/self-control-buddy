package com.selfcontrolbuddy.agent.data

import org.json.JSONArray
import org.json.JSONObject

data class AppRule(
    val packageName: String,
    val appLabel: String,
    val blocked: Boolean,
    val dailyLimitMinutes: Int?
)

data class DomainRule(
    val domain: String,
    val blocked: Boolean
)

data class DevicePolicy(
    val rulesVersion: Int,
    val powerMode: String, // "eco" or "active"
    val activeUntil: Long?,
    val ecoSyncMinutes: Int,
    val ecoWifiOnly: Boolean,
    val isLocked: Boolean,
    val lockMessage: String,
    val appRules: List<AppRule>,
    val domainRules: List<DomainRule>
) {
    companion object {
        fun fromJson(obj: JSONObject): DevicePolicy {
            val apps = mutableListOf<AppRule>()
            val appArr = obj.optJSONArray("appRules") ?: JSONArray()
            for (i in 0 until appArr.length()) {
                val r = appArr.getJSONObject(i)
                val limit = if (r.isNull("dailyLimitMinutes")) null else r.optInt("dailyLimitMinutes")
                apps.add(
                    AppRule(
                        packageName = r.getString("packageName"),
                        appLabel = r.optString("appLabel", r.getString("packageName")),
                        blocked = r.optBoolean("blocked", false),
                        dailyLimitMinutes = limit
                    )
                )
            }

            val domains = mutableListOf<DomainRule>()
            val domArr = obj.optJSONArray("domainRules") ?: JSONArray()
            for (i in 0 until domArr.length()) {
                val r = domArr.getJSONObject(i)
                domains.add(
                    DomainRule(
                        domain = r.getString("domain").lowercase(),
                        blocked = r.optBoolean("blocked", false)
                    )
                )
            }

            return DevicePolicy(
                rulesVersion = obj.optInt("rulesVersion", 1),
                powerMode = obj.optString("powerMode", "eco"),
                activeUntil = if (obj.isNull("activeUntil")) null else obj.optLong("activeUntil"),
                ecoSyncMinutes = obj.optInt("ecoSyncMinutes", 45).coerceIn(15, 180),
                ecoWifiOnly = obj.optBoolean("ecoWifiOnly", false),
                isLocked = obj.optBoolean("isLocked", false),
                lockMessage = obj.optString("lockMessage", "Device locked by your accountability partner."),
                appRules = apps,
                domainRules = domains
            )
        }
    }
}

data class RemoteCommand(
    val id: Long,
    val type: String,
    val payload: JSONObject
) {
    companion object {
        fun fromJson(obj: JSONObject): RemoteCommand {
            return RemoteCommand(
                id = obj.getLong("id"),
                type = obj.getString("type"),
                payload = obj.optJSONObject("payload") ?: JSONObject()
            )
        }
    }
}

data class SyncResult(
    val policy: DevicePolicy,
    val commands: List<RemoteCommand>
)

data class DailyUsageItem(
    val date: String,
    val packageName: String,
    val appLabel: String,
    val foregroundMs: Long,
    val launchCount: Int
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("date", date)
        put("packageName", packageName)
        put("appLabel", appLabel)
        put("foregroundMs", foregroundMs)
        put("launchCount", launchCount)
    }
}

data class HistoryEvent(
    val eventType: String, // app, web, block, system
    val target: String,
    val label: String,
    val durationMs: Long? = null,
    val blocked: Boolean = false,
    val occurredAt: Long = System.currentTimeMillis()
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("eventType", eventType)
        put("target", target)
        put("label", label)
        if (durationMs != null) put("durationMs", durationMs)
        put("blocked", blocked)
        put("occurredAt", occurredAt)
    }
}
