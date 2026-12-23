package com.selfcontrolbuddy.agent.worker

import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import com.selfcontrolbuddy.agent.data.DailyUsageItem
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

object UsageCollector {

    fun todayDateKey(): String =
        SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

    fun collectTodayUsage(context: Context): List<DailyUsageItem> {
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
        val pm = context.packageManager

        val cal = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val startMs = cal.timeInMillis
        val endMs = System.currentTimeMillis()
        val dateKey = todayDateKey()

        // Accurate foreground duration + launch counts from UsageEvents
        val events = usm.queryEvents(startMs, endMs)
        val event = UsageEvents.Event()
        val resumeTimes = mutableMapOf<String, Long>()
        val durations = mutableMapOf<String, Long>()
        val launches = mutableMapOf<String, Int>()

        while (events.hasNextEvent()) {
            events.getNextEvent(event)
            val pkg = event.packageName ?: continue
            when (event.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED -> {
                    resumeTimes[pkg] = event.timeStamp
                    launches[pkg] = (launches[pkg] ?: 0) + 1
                }
                UsageEvents.Event.ACTIVITY_PAUSED,
                UsageEvents.Event.ACTIVITY_STOPPED -> {
                    val started = resumeTimes.remove(pkg)
                    if (started != null && event.timeStamp > started) {
                        durations[pkg] = (durations[pkg] ?: 0L) + (event.timeStamp - started)
                    }
                }
            }
        }

        // Count still-foreground app up to now
        for ((pkg, started) in resumeTimes) {
            if (endMs > started) {
                durations[pkg] = (durations[pkg] ?: 0L) + (endMs - started)
            }
        }

        val items = mutableListOf<DailyUsageItem>()
        for ((pkg, ms) in durations) {
            if (ms < 5_000L || pkg == context.packageName) continue
            val label = runCatching {
                val appInfo = pm.getApplicationInfo(pkg, 0)
                pm.getApplicationLabel(appInfo).toString()
            }.getOrDefault(pkg)

            items.add(
                DailyUsageItem(
                    date = dateKey,
                    packageName = pkg,
                    appLabel = label,
                    foregroundMs = ms,
                    launchCount = launches[pkg] ?: 0
                )
            )
        }
        return items.sortedByDescending { it.foregroundMs }
    }

    fun getAppTodayMinutes(context: Context, packageName: String): Int {
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
        val cal = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, cal.timeInMillis, System.currentTimeMillis())
        val ms = stats.filter { it.packageName == packageName }.sumOf { it.totalTimeInForeground }
        return (ms / 60_000L).toInt()
    }
}
