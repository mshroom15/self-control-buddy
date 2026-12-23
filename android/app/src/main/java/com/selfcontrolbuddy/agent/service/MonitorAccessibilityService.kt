package com.selfcontrolbuddy.agent.service

import android.accessibilityservice.AccessibilityService
import android.graphics.Bitmap
import android.os.Build
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.selfcontrolbuddy.agent.data.ApiClient
import com.selfcontrolbuddy.agent.data.HistoryEvent
import com.selfcontrolbuddy.agent.data.Prefs
import com.selfcontrolbuddy.agent.worker.CommandExecutor
import com.selfcontrolbuddy.agent.worker.UsageCollector
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream

class MonitorAccessibilityService : AccessibilityService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var prefs: Prefs
    private var lastPackage: String = ""
    private var lastUrlCheckAt: Long = 0L
    private var lastReportedUrl: String = ""

    private val browserUrlNodeIds = mapOf(
        "com.android.chrome" to "com.android.chrome:id/url_bar",
        "com.sec.android.app.sbrowser" to "com.sec.android.app.sbrowser:id/location_bar_edit_text",
        "com.brave.browser" to "com.brave.browser:id/url_bar",
        "com.microsoft.emmx" to "com.microsoft.emmx:id/url_bar",
        "org.mozilla.firefox" to "org.mozilla.firefox:id/mozac_browser_toolbar_url_view",
        "com.hihonor.browser" to "com.hihonor.browser:id/url_bar",
        "com.huawei.browser" to "com.huawei.browser:id/url_bar"
    )

    private val ignoredPackages = setOf(
        "com.android.systemui",
        "com.android.launcher",
        "com.android.launcher3",
        "com.sec.android.app.launcher",
        "com.hihonor.android.launcher",
        "com.huawei.android.launcher"
    )

    override fun onServiceConnected() {
        super.onServiceConnected()
        prefs = Prefs(this)
        instance = this
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onInterrupt() = Unit

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || !::prefs.isInitialized || !prefs.isPaired) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg == packageName) return

        // Always enforce full-device lockout first
        if (prefs.isLocked && pkg !in ignoredPackages) {
            CommandExecutor.showLockOverlay(this, "Device locked", prefs.lockMessage, isDeviceLock = true)
            return
        }

        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED && pkg !in ignoredPackages) {
            if (pkg != lastPackage) {
                lastPackage = pkg
                val appLabel = resolveAppLabel(pkg)

                // Check direct app block or exceeded daily limit
                if (pkg in prefs.getBlockedPackages()) {
                    prefs.queueHistoryEvent(
                        HistoryEvent("block", pkg, "$appLabel (blocked)", blocked = true)
                    )
                    CommandExecutor.showLockOverlay(
                        this,
                        "$appLabel is blocked",
                        "Your accountability partner paused access to this app.",
                        isDeviceLock = false
                    )
                    return
                }

                val limitMin = prefs.getAppDailyLimits()[pkg]
                if (limitMin != null && limitMin >= 0) {
                    val usedMin = UsageCollector.getAppTodayMinutes(this, pkg)
                    if (usedMin >= limitMin) {
                        prefs.queueHistoryEvent(
                            HistoryEvent("block", pkg, "$appLabel (daily limit reached)", blocked = true)
                        )
                        CommandExecutor.showLockOverlay(
                            this,
                            "Daily limit reached",
                            "You reached your $limitMin-minute daily limit for $appLabel.",
                            isDeviceLock = false
                        )
                        return
                    }
                }

                // Buffer lightweight app switch event for Eco batch sync
                prefs.queueHistoryEvent(HistoryEvent("app", pkg, appLabel))

                // If Active Mode WS is open, push live foreground update immediately
                ActiveRealtimeService.instance?.sendLiveState(pkg, appLabel, null)
            }
        }

        // Only inspect browser URL bars when a known browser is actually in front (battery optimization!)
        val urlNodeId = browserUrlNodeIds[pkg] ?: return
        val now = System.currentTimeMillis()
        if (now - lastUrlCheckAt < 1200L) return
        lastUrlCheckAt = now

        val root = rootInActiveWindow ?: return
        val urlText = findUrlText(root, urlNodeId) ?: return
        if (urlText.isBlank()) return

        if (prefs.isDomainBlocked(urlText)) {
            prefs.queueHistoryEvent(HistoryEvent("block", urlText, "Blocked website", blocked = true))
            performGlobalAction(GLOBAL_ACTION_HOME)
            CommandExecutor.showLockOverlay(
                this,
                "Website blocked",
                "Access to $urlText is paused by your accountability partner.",
                isDeviceLock = false
            )
        } else {
            val host = urlText.lowercase()
                .removePrefix("https://")
                .removePrefix("http://")
                .substringBefore("/")
                .substringBefore("?")
            if (host.contains('.') && host != lastReportedUrl) {
                lastReportedUrl = host
                prefs.queueHistoryEvent(HistoryEvent("web", host, host))
                ActiveRealtimeService.instance?.sendLiveState(pkg, resolveAppLabel(pkg), host)
            }
        }
    }

    private fun findUrlText(root: AccessibilityNodeInfo, nodeId: String): String? {
        val nodes = runCatching { root.findAccessibilityNodeInfosByViewId(nodeId) }.getOrNull() ?: return null
        for (node in nodes) {
            val txt = node.text?.toString()?.trim()
            if (!txt.isNullOrBlank()) return txt
        }
        return null
    }

    private fun resolveAppLabel(pkg: String): String = runCatching {
        val info = packageManager.getApplicationInfo(pkg, 0)
        packageManager.getApplicationLabel(info).toString()
    }.getOrDefault(pkg)

    /**
     * Captures a single lightweight JPEG snapshot on demand using AccessibilityService.takeScreenshot()
     * (Android 11 / API 30+). Zero idle battery drain and no recurring system prompts.
     */
    fun captureAndUploadSnapshot(commandId: Long?) {
        val api = ApiClient(prefs)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            if (commandId != null) {
                scope.launch { api.ackCommand(commandId, "failed", "On-demand snapshots require Android 11+") }
            }
            return
        }

        takeScreenshot(
            Display.DEFAULT_DISPLAY,
            mainExecutor,
            object : TakeScreenshotCallback {
                override fun onSuccess(screenshot: ScreenshotResult) {
                    scope.launch {
                        runCatching {
                            val hwBuffer = screenshot.hardwareBuffer
                            val wrapped = Bitmap.wrapHardwareBuffer(hwBuffer, screenshot.colorSpace)
                            hwBuffer.close()
                            if (wrapped == null) throw IllegalStateException("Could not read screenshot bitmap")

                            val soft = wrapped.copy(Bitmap.Config.ARGB_8888, false)
                            wrapped.recycle()

                            val maxWidth = 720
                            val scaled = if (soft.width > maxWidth) {
                                val ratio = maxWidth.toFloat() / soft.width.toFloat()
                                Bitmap.createScaledBitmap(soft, maxWidth, (soft.height * ratio).toInt(), true)
                                    .also { soft.recycle() }
                            } else {
                                soft
                            }

                            val out = ByteArrayOutputStream()
                            scaled.compress(Bitmap.CompressFormat.JPEG, 70, out)
                            scaled.recycle()

                            val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
                            val activeLabel = if (lastPackage.isNotBlank()) resolveAppLabel(lastPackage) else null
                            api.uploadSnapshot(b64, activeLabel, commandId)
                        }.onFailure { err ->
                            if (commandId != null) {
                                api.ackCommand(commandId, "failed", err.message ?: "Snapshot upload failed")
                            }
                        }
                    }
                }

                override fun onFailure(errorCode: Int) {
                    if (commandId != null) {
                        scope.launch { api.ackCommand(commandId, "failed", "Screenshot failed (code $errorCode)") }
                    }
                }
            }
        )
    }

    companion object {
        @Volatile
        var instance: MonitorAccessibilityService? = null
    }
}
