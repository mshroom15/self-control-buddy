package com.selfcontrolbuddy.agent

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.worker.EcoSyncWorker

class BuddyApp : Application() {

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()

        val prefs = Prefs(this)
        if (prefs.isPaired) {
            EcoSyncWorker.schedule(this, prefs.ecoSyncMinutes, prefs.ecoWifiOnly)
        }
    }

    private fun createNotificationChannels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_DNS, "DNS Website Guard", NotificationManager.IMPORTANCE_MIN)
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ACTIVE, "Active Check-in Mode", NotificationManager.IMPORTANCE_LOW)
        )
    }

    companion object {
        const val CHANNEL_DNS = "buddy_dns_guard"
        const val CHANNEL_ACTIVE = "buddy_active_mode"
    }
}
