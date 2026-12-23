package com.selfcontrolbuddy.agent

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.widget.EditText
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.selfcontrolbuddy.agent.data.ApiClient
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.databinding.ActivityLockOverlayBinding
import com.selfcontrolbuddy.agent.worker.EcoSyncWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class LockOverlayActivity : AppCompatActivity() {

    private lateinit var binding: ActivityLockOverlayBinding
    private lateinit var prefs: Prefs
    private var isDeviceLock: Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityLockOverlayBinding.inflate(layoutInflater)
        setContentView(binding.root)
        prefs = Prefs(this)
        activeInstance = this

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        isDeviceLock = intent.getBooleanExtra("isDeviceLock", prefs.isLocked)
        binding.txtLockTitle.text = intent.getStringExtra("title") ?: if (isDeviceLock) "Device locked" else "Access paused"
        binding.txtLockMessage.text = intent.getStringExtra("message") ?: prefs.lockMessage
        binding.txtLockBadge.text = if (isDeviceLock) "DEVICE LOCKED" else "BLOCKED"

        // Prevent bypassing lock screen with Back button
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (!isDeviceLock) goHome()
            }
        })

        binding.btnCheckUnlock.setOnClickListener {
            EcoSyncWorker.triggerImmediate(this)
            Toast.makeText(this, "Checking status with partner console…", Toast.LENGTH_SHORT).show()
        }

        binding.btnGoHome.setOnClickListener {
            if (!isDeviceLock) goHome()
            else Toast.makeText(this, "Ask your accountability partner to unlock this device.", Toast.LENGTH_SHORT).show()
        }

        binding.btnReleaseCode.setOnClickListener { promptReleaseCode() }
    }

    override fun onDestroy() {
        if (activeInstance === this) activeInstance = null
        super.onDestroy()
    }

    private fun goHome() {
        startActivity(
            Intent(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_HOME)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
        )
        finish()
    }

    private fun promptReleaseCode() {
        val input = EditText(this).apply { hint = "e.g. AB12CD-9XY" }
        AlertDialog.Builder(this)
            .setTitle("Partner release code")
            .setMessage("Enter the one-time release code generated in your friend's dashboard.")
            .setView(input)
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Unlock") { _, _ ->
                val code = input.text.toString().trim()
                lifecycleScope.launch {
                    val valid = withContext(Dispatchers.IO) {
                        runCatching { ApiClient(prefs).verifyReleaseCode(code) }.getOrDefault(false)
                    }
                    if (valid) {
                        prefs.clearLockForRelease()
                        Toast.makeText(this@LockOverlayActivity, "Release code accepted", Toast.LENGTH_SHORT).show()
                        finish()
                    } else {
                        Toast.makeText(this@LockOverlayActivity, "Invalid release code", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            .show()
    }

    companion object {
        @Volatile
        private var activeInstance: LockOverlayActivity? = null

        fun dismissIfShowing() {
            activeInstance?.runOnUiThread {
                activeInstance?.finish()
            }
        }
    }
}
