package com.selfcontrolbuddy.agent

import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.selfcontrolbuddy.agent.data.ApiClient
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.databinding.ActivityMainBinding
import com.selfcontrolbuddy.agent.service.BuddyDeviceAdminReceiver
import com.selfcontrolbuddy.agent.service.DnsBlockVpnService
import com.selfcontrolbuddy.agent.util.PermissionHelper
import com.selfcontrolbuddy.agent.worker.EcoSyncWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.DateFormat
import java.util.Date

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var prefs: Prefs

    private val vpnPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (result.resultCode == Activity.RESULT_OK) {
                ContextCompat.startForegroundService(this, Intent(this, DnsBlockVpnService::class.java))
                Toast.makeText(this, "DNS website blocker started", Toast.LENGTH_SHORT).show()
                refreshUi()
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        prefs = Prefs(this)

        binding.inputServerUrl.setText(prefs.serverUrl)

        binding.btnPair.setOnClickListener { pairDevice() }
        binding.btnSyncNow.setOnClickListener {
            EcoSyncWorker.triggerImmediate(this)
            Toast.makeText(this, "Sync scheduled", Toast.LENGTH_SHORT).show()
        }

        binding.btnPermUsage.setOnClickListener {
            startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
        }
        binding.btnPermAccessibility.setOnClickListener {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
        binding.btnPermOverlay.setOnClickListener {
            startActivity(
                Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))
            )
        }
        binding.btnPermVpn.setOnClickListener {
            val prep = VpnService.prepare(this)
            if (prep != null) vpnPermissionLauncher.launch(prep)
            else {
                ContextCompat.startForegroundService(this, Intent(this, DnsBlockVpnService::class.java))
                Toast.makeText(this, "DNS website blocker started", Toast.LENGTH_SHORT).show()
            }
        }
        binding.btnPermAdmin.setOnClickListener {
            val intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN).apply {
                putExtra(
                    DevicePolicyManager.EXTRA_DEVICE_ADMIN,
                    ComponentName(this@MainActivity, BuddyDeviceAdminReceiver::class.java)
                )
                putExtra(
                    DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                    "Enables remote screen locking by your accountability partner."
                )
            }
            startActivity(intent)
        }
        binding.btnPermBattery.setOnClickListener {
            runCatching {
                startActivity(
                    Intent(
                        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:$packageName")
                    )
                )
            }
        }
        binding.btnOemSettings.setOnClickListener {
            PermissionHelper.openOemBackgroundSettings(this)
        }
    }

    override fun onResume() {
        super.onResume()
        refreshUi()
    }

    private fun pairDevice() {
        val url = binding.inputServerUrl.text.toString().trim()
        val code = binding.inputPairCode.text.toString().trim().uppercase()
        if (url.isBlank() || code.length < 4) {
            binding.txtPairError.text = "Enter both the server URL and pairing code."
            binding.txtPairError.visibility = View.VISIBLE
            return
        }

        binding.txtPairError.visibility = View.GONE
        binding.btnPair.isEnabled = false

        lifecycleScope.launch {
            runCatching {
                withContext(Dispatchers.IO) {
                    val label = "${Build.MANUFACTURER} ${Build.MODEL}"
                    ApiClient(prefs).pair(url, code, label)
                }
            }.onSuccess { policy ->
                EcoSyncWorker.schedule(this@MainActivity, policy.ecoSyncMinutes, policy.ecoWifiOnly)
                EcoSyncWorker.triggerImmediate(this@MainActivity)
                Toast.makeText(this@MainActivity, "Paired successfully!", Toast.LENGTH_SHORT).show()
                refreshUi()
            }.onFailure { err ->
                binding.txtPairError.text = err.message ?: "Pairing failed"
                binding.txtPairError.visibility = View.VISIBLE
            }
            binding.btnPair.isEnabled = true
        }
    }

    private fun refreshUi() {
        val paired = prefs.isPaired
        binding.cardPair.visibility = if (paired) View.GONE else View.VISIBLE
        binding.cardStatus.visibility = if (paired) View.VISIBLE else View.GONE

        if (paired) {
            binding.txtDeviceName.text = prefs.deviceName
            val isActive = prefs.powerMode == "active" && prefs.activeUntil > System.currentTimeMillis()
            binding.txtPowerMode.text = if (isActive) {
                "Active Mode · Live connection"
            } else {
                "Eco Mode · Syncs every ${prefs.ecoSyncMinutes}m"
            }
            binding.txtLastSync.text = if (prefs.lastSyncAt > 0L) {
                "Last sync: ${DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(prefs.lastSyncAt))}"
            } else {
                "Last sync: Pending first check-in"
            }
        }

        val status = listOf(
            "Usage" to PermissionHelper.hasUsageAccess(this),
            "Accessibility" to PermissionHelper.hasAccessibility(this),
            "Overlay" to PermissionHelper.hasOverlay(this),
            "DNS VPN" to prefs.vpnEnabled,
            "Admin" to (PermissionHelper.isDeviceOwner(this) || PermissionHelper.isDeviceAdmin(this)),
            "Battery" to PermissionHelper.isBatteryExempt(this)
        )
        binding.txtPermSummary.text = status.joinToString(" · ") { (name, ok) ->
            "$name: ${if (ok) "OK" else "Off"}"
        }
    }
}
