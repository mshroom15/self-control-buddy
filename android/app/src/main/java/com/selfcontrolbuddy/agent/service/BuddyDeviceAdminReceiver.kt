package com.selfcontrolbuddy.agent.service

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.Toast

class BuddyDeviceAdminReceiver : DeviceAdminReceiver() {

    override fun onEnabled(context: Context, intent: Intent) {
        Toast.makeText(context, "Self-Control Buddy Device Admin enabled", Toast.LENGTH_SHORT).show()
    }

    companion object {
        fun lockScreenNow(context: Context) {
            val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
            val admin = ComponentName(context, BuddyDeviceAdminReceiver::class.java)
            if (dpm.isAdminActive(admin)) {
                runCatching { dpm.lockNow() }
            }
        }
    }
}
