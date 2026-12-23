package com.selfcontrolbuddy.agent.service

import android.app.Notification
import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import com.selfcontrolbuddy.agent.BuddyApp
import com.selfcontrolbuddy.agent.data.ApiClient
import com.selfcontrolbuddy.agent.data.DevicePolicy
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.data.RemoteCommand
import com.selfcontrolbuddy.agent.util.PermissionHelper
import com.selfcontrolbuddy.agent.worker.CommandExecutor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

/**
 * Short-lived WebSocket foreground service started ONLY when the partner switches
 * this device to Active Mode. Automatically shuts itself down and reverts to Eco Mode
 * when `activeUntil` expires so it never accidentally drains the battery.
 */
class ActiveRealtimeService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mainHandler = Handler(Looper.getMainLooper())
    private lateinit var prefs: Prefs
    private lateinit var api: ApiClient
    private var ws: WebSocket? = null

    private val revertRunnable = Runnable {
        prefs.powerMode = "eco"
        prefs.activeUntil = 0L
        closeSocket()
        stopSelf()
    }

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        api = ApiClient(prefs)
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!prefs.isPaired) {
            stopSelf()
            return START_NOT_STICKY
        }

        val remainingMs = prefs.activeUntil - System.currentTimeMillis()
        if (prefs.powerMode != "active" || remainingMs <= 0L) {
            prefs.powerMode = "eco"
            stopSelf()
            return START_NOT_STICKY
        }

        startForeground(NOTIFICATION_ID, buildNotification())
        mainHandler.removeCallbacks(revertRunnable)
        mainHandler.postDelayed(revertRunnable, remainingMs)
        connectSocket()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(revertRunnable)
        closeSocket()
        scope.cancel()
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun connectSocket() {
        closeSocket()
        val wsUrl = prefs.serverUrl
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://") + "/ws/device"

        val req = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer ${prefs.deviceToken}")
            .build()

        ws = api.httpClient.newWebSocket(req, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                scope.launch {
                    runCatching {
                        val msg = JSONObject(text)
                        when (msg.optString("type")) {
                            "command" -> {
                                val cmd = RemoteCommand.fromJson(msg.getJSONObject("command"))
                                CommandExecutor.execute(this@ActiveRealtimeService, prefs, api, cmd)
                            }
                            "policy_updated" -> {
                                val policy = DevicePolicy.fromJson(msg.getJSONObject("policy"))
                                prefs.applyPolicy(policy)
                            }
                            "enter_eco" -> {
                                prefs.powerMode = "eco"
                                prefs.activeUntil = 0L
                                stopSelf()
                            }
                        }
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                // Stop quietly if expired; next Eco sync or push will re-trigger if still active
                if (prefs.activeUntil <= System.currentTimeMillis()) {
                    stopSelf()
                }
            }
        })
    }

    fun sendLiveState(appPackage: String, appLabel: String, url: String?) {
        val socket = ws ?: return
        val (battery, charging) = PermissionHelper.getBatteryStatus(this)
        val payload = JSONObject().apply {
            put("type", "live_state")
            put("batteryLevel", battery)
            put("isCharging", charging)
            put("currentAppPackage", appPackage)
            put("currentAppLabel", appLabel)
            if (url != null) put("currentUrl", url)
        }
        socket.send(payload.toString())
    }

    private fun closeSocket() {
        runCatching { ws?.close(1000, "eco_mode") }
        ws = null
    }

    private fun buildNotification(): Notification {
        return NotificationCompat.Builder(this, BuddyApp.CHANNEL_ACTIVE)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Active check-in mode")
            .setContentText("Connected to partner console — auto-reverts to Eco Mode")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    companion object {
        private const val NOTIFICATION_ID = 2002

        @Volatile
        var instance: ActiveRealtimeService? = null
    }
}
