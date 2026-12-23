package com.selfcontrolbuddy.agent.worker

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.selfcontrolbuddy.agent.data.ApiClient
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.util.PermissionHelper
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class EcoSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val prefs = Prefs(applicationContext)
        if (!prefs.isPaired) return Result.success()

        val api = ApiClient(prefs)
        val (batteryLevel, isCharging) = PermissionHelper.getBatteryStatus(applicationContext)
        val permissions = PermissionHelper.permissionsJson(applicationContext, prefs.vpnEnabled)

        val dailyUsage = JSONArray()
        if (PermissionHelper.hasUsageAccess(applicationContext)) {
            for (item in UsageCollector.collectTodayUsage(applicationContext)) {
                dailyUsage.put(item.toJson())
            }
        }

        val pendingHistory = prefs.drainHistoryEvents()
        val alerts = JSONArray()
        for ((code, msg) in PermissionHelper.buildAlerts(applicationContext)) {
            alerts.put(
                JSONObject().apply {
                    put("severity", if (code == "ACCESSIBILITY_OFF") "critical" else "warning")
                    put("code", code)
                    put("message", msg)
                }
            )
        }

        return try {
            val res = api.sync(
                reason = if (prefs.powerMode == "active") "active" else "eco",
                batteryLevel = batteryLevel,
                isCharging = isCharging,
                permissions = permissions,
                dailyUsage = dailyUsage,
                historyEvents = pendingHistory,
                alerts = alerts
            )

            // Sync local lock state & power mode
            if (res.policy.isLocked) {
                CommandExecutor.showLockOverlay(
                    applicationContext,
                    "Device locked",
                    res.policy.lockMessage,
                    isDeviceLock = true
                )
            }
            if (res.policy.powerMode == "active" && (res.policy.activeUntil ?: 0L) > System.currentTimeMillis()) {
                CommandExecutor.startActiveService(applicationContext)
            } else {
                CommandExecutor.stopActiveService(applicationContext)
                schedule(applicationContext, res.policy.ecoSyncMinutes, res.policy.ecoWifiOnly)
            }

            for (cmd in res.commands) {
                CommandExecutor.execute(applicationContext, prefs, api, cmd)
            }
            Result.success()
        } catch (_: Exception) {
            // Restore unsent history so nothing is lost while offline
            prefs.restoreHistoryEvents(pendingHistory)
            Result.retry()
        }
    }

    companion object {
        private const val PERIODIC_NAME = "eco_periodic_sync"
        private const val IMMEDIATE_NAME = "eco_immediate_sync"

        fun schedule(context: Context, intervalMinutes: Int, wifiOnly: Boolean) {
            val minutes = intervalMinutes.coerceIn(15, 180).toLong()
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .build()

            val request = PeriodicWorkRequestBuilder<EcoSyncWorker>(minutes, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                request
            )
        }

        fun triggerImmediate(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val request = OneTimeWorkRequestBuilder<EcoSyncWorker>()
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                IMMEDIATE_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        }
    }
}
