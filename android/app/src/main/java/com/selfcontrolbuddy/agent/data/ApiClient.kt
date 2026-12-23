package com.selfcontrolbuddy.agent.data

import android.os.Build
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class ApiClient(private val prefs: Prefs) {

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(25, TimeUnit.SECONDS)
        .build()

    fun pair(serverUrl: String, code: String, deviceName: String): DevicePolicy {
        val base = serverUrl.trim().trimEnd('/')
        val body = JSONObject().apply {
            put("code", code.trim().uppercase())
            put("deviceName", deviceName)
            put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
            put("platform", "android")
            put("osVersion", "Android ${Build.VERSION.RELEASE}")
            put("appVersion", "1.0.0")
            if (prefs.fcmToken.isNotBlank()) put("fcmToken", prefs.fcmToken)
        }

        val req = Request.Builder()
            .url("$base/api/device/pair")
            .post(body.toString().toRequestBody(jsonMedia))
            .build()

        httpClient.newCall(req).execute().use { resp ->
            val text = resp.body?.string() ?: "{}"
            val json = JSONObject(text)
            if (!resp.isSuccessful) {
                throw IllegalStateException(json.optString("error", "Pairing failed (${resp.code})"))
            }
            prefs.serverUrl = base
            prefs.deviceId = json.getString("deviceId")
            prefs.deviceToken = json.getString("deviceToken")
            prefs.deviceName = json.optString("deviceName", deviceName)
            val policy = DevicePolicy.fromJson(json.getJSONObject("policy"))
            prefs.applyPolicy(policy)
            return policy
        }
    }

    fun sync(
        reason: String,
        batteryLevel: Int,
        isCharging: Boolean,
        permissions: JSONObject,
        dailyUsage: JSONArray,
        historyEvents: JSONArray,
        alerts: JSONArray,
        currentAppPackage: String? = null,
        currentAppLabel: String? = null
    ): SyncResult {
        val body = JSONObject().apply {
            put("reason", reason)
            put("batteryLevel", batteryLevel)
            put("isCharging", isCharging)
            put("permissions", permissions)
            put("dailyUsage", dailyUsage)
            put("historyEvents", historyEvents)
            put("alerts", alerts)
            put("appVersion", "1.0.0")
            if (currentAppPackage != null) put("currentAppPackage", currentAppPackage)
            if (currentAppLabel != null) put("currentAppLabel", currentAppLabel)
        }

        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/device/sync")
            .header("Authorization", "Bearer ${prefs.deviceToken}")
            .post(body.toString().toRequestBody(jsonMedia))
            .build()

        httpClient.newCall(req).execute().use { resp ->
            val text = resp.body?.string() ?: "{}"
            if (!resp.isSuccessful) {
                throw IllegalStateException("Sync failed (${resp.code}): $text")
            }
            val json = JSONObject(text)
            val policy = DevicePolicy.fromJson(json.getJSONObject("policy"))
            val commands = mutableListOf<RemoteCommand>()
            val cmdArr = json.optJSONArray("commands") ?: JSONArray()
            for (i in 0 until cmdArr.length()) {
                commands.add(RemoteCommand.fromJson(cmdArr.getJSONObject(i)))
            }
            prefs.applyPolicy(policy)
            prefs.lastSyncAt = System.currentTimeMillis()
            return SyncResult(policy, commands)
        }
    }

    fun ackCommand(commandId: Long, status: String, message: String) {
        val body = JSONObject().apply {
            put("status", status)
            put("message", message)
        }
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/device/commands/$commandId/ack")
            .header("Authorization", "Bearer ${prefs.deviceToken}")
            .post(body.toString().toRequestBody(jsonMedia))
            .build()
        runCatching {
            httpClient.newCall(req).execute().use { }
        }
    }

    fun uploadSnapshot(imageBase64: String, activeApp: String?, commandId: Long?) {
        val body = JSONObject().apply {
            put("imageBase64", imageBase64)
            put("mimeType", "image/jpeg")
            if (activeApp != null) put("activeApp", activeApp)
            if (commandId != null) put("commandId", commandId)
        }
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/device/snapshot")
            .header("Authorization", "Bearer ${prefs.deviceToken}")
            .post(body.toString().toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IllegalStateException("Snapshot upload failed (${resp.code})")
            }
        }
    }

    fun verifyReleaseCode(code: String): Boolean {
        val body = JSONObject().apply { put("code", code.trim().uppercase()) }
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/device/verify-release")
            .header("Authorization", "Bearer ${prefs.deviceToken}")
            .post(body.toString().toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return false
            return JSONObject(resp.body?.string() ?: "{}").optBoolean("valid", false)
        }
    }
}
