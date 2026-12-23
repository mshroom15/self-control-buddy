package com.selfcontrolbuddy.agent.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.worker.EcoSyncWorker

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val prefs = Prefs(context)
        if (!prefs.isPaired) return

        // Always restore low-battery periodic Eco sync after reboot
        EcoSyncWorker.schedule(context, prefs.ecoSyncMinutes, prefs.ecoWifiOnly)
        EcoSyncWorker.triggerImmediate(context)

        // Restore DNS website blocker if previously active
        if (prefs.vpnEnabled) {
            runCatching {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, DnsBlockVpnService::class.java)
                )
            }
        }
    }
}
