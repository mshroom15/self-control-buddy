package com.selfcontrolbuddy.agent.worker

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.selfcontrolbuddy.agent.LockOverlayActivity
import com.selfcontrolbuddy.agent.data.ApiClient
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.data.RemoteCommand
import com.selfcontrolbuddy.agent.service.ActiveRealtimeService
import com.selfcontrolbuddy.agent.service.BuddyDeviceAdminReceiver
import com.selfcontrolbuddy.agent.service.MonitorAccessibilityService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

object CommandExecutor {

    suspend fun execute(context: Context, prefs: Prefs, api: ApiClient, command: RemoteCommand) {
        when (command.type) {
            "LOCK_DEVICE" -> {
                val message = command.payload.optString("message", prefs.lockMessage)
                prefs.isLocked = true
                prefs.lockMessage = message
                BuddyDeviceAdminReceiver.lockScreenNow(context)
                showLockOverlay(context, "Device locked", message, isDeviceLock = true)
                api.ackCommand(command.id, "completed", "Device locked")
            }

            "UNLOCK_DEVICE" -> {
                prefs.isLocked = false
                LockOverlayActivity.dismissIfShowing()
                api.ackCommand(command.id, "completed", "Device unlocked")
            }

            "SET_POWER_MODE" -> {
                val mode = command.payload.optString("mode", "eco")
                if (mode == "active") {
                    val activeUntil = command.payload.optLong("activeUntil", System.currentTimeMillis() + 15 * 60_000L)
                    prefs.powerMode = "active"
                    prefs.activeUntil = activeUntil
                    startActiveService(context)
                    api.ackCommand(command.id, "completed", "Entered Active Mode")
                } else {
                    prefs.powerMode = "eco"
                    prefs.activeUntil = 0L
                    stopActiveService(context)
                    EcoSyncWorker.schedule(context, prefs.ecoSyncMinutes, prefs.ecoWifiOnly)
                    api.ackCommand(command.id, "completed", "Entered Eco Mode")
                }
            }

            "TAKE_SNAPSHOT" -> {
                val service = MonitorAccessibilityService.instance
                if (service == null) {
                    api.ackCommand(command.id, "failed", "Accessibility service is not enabled on device")
                    return
                }
                withContext(Dispatchers.Main) {
                    service.captureAndUploadSnapshot(command.id)
                }
            }

            "SYNC_NOW" -> {
                EcoSyncWorker.triggerImmediate(context)
                api.ackCommand(command.id, "completed", "Immediate sync queued")
            }

            else -> api.ackCommand(command.id, "completed", "Acknowledged")
        }
    }

    fun showLockOverlay(context: Context, title: String, message: String, isDeviceLock: Boolean) {
        val intent = Intent(context, LockOverlayActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra("title", title)
            putExtra("message", message)
            putExtra("isDeviceLock", isDeviceLock)
        }
        context.startActivity(intent)
    }

    fun startActiveService(context: Context) {
        val intent = Intent(context, ActiveRealtimeService::class.java)
        runCatching { ContextCompat.startForegroundService(context, intent) }
    }

    fun stopActiveService(context: Context) {
        context.stopService(Intent(context, ActiveRealtimeService::class.java))
    }
}
