package org.arket.wallet

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONArray
import org.json.JSONObject

// One inexact alarm, even for many trades. The receiver can only display
// local reminders. It never opens a WebView or starts the sync service.
class TradeReminders : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        runCatching { refresh(context) }
    }

    companion object {
        var visible = false
        private const val PRIVATE_TITLE = "Arket"
        private const val PRIVATE_BODY = "Open the app to check your updates."

        fun resume(context: Context) {
            if (context.getSharedPreferences("trade-reminders", Context.MODE_PRIVATE).getBoolean("blocked", false))
                runCatching { refresh(context) }
        }

        // The receiver can run long after the wallet has closed. Change the
        // saved copy independently of alarm permissions or a fresh snapshot.
        fun hideDetails(context: Context) {
            val preferences = context.getSharedPreferences("trade-reminders", Context.MODE_PRIVATE)
            val items = JSONArray(preferences.getString("events", "[]"))
            for (i in 0 until items.length()) {
                items.getJSONObject(i).put("title", PRIVATE_TITLE).put("body", PRIVATE_BODY)
            }
            check(preferences.edit().putString("events", items.toString()).remove("posted").commit())
        }

        fun refresh(context: Context, replacement: JSONArray? = null) {
            val preferences = context.getSharedPreferences("trade-reminders", Context.MODE_PRIVATE)
            val previous = if (replacement?.length() == 0) JSONArray() else JSONArray(preferences.getString("events", "[]"))
            // Android can deliver a batched alarm late. A fresh plan arriving
            // first must still deliver a previously queued, still valid item.
            val queued = (0 until previous.length()).mapTo(HashSet()) { previous.getJSONObject(it).getString("tag") }
            val items = replacement ?: previous
            val now = System.currentTimeMillis() / 1000
            val posted = preferences.getString("posted", null)?.split(',').orEmpty()
            var keepPosted = false
            val future = JSONArray()
            var next = Long.MAX_VALUE
            val due = ArrayList<JSONObject>()
            for (i in 0 until items.length()) {
                val item = items.getJSONObject(i)
                val at = item.getLong("at")
                if (item.getLong("until") <= now) continue
                if (at <= now && item.getString("tag") in posted) keepPosted = true
                if (at > now) {
                    future.put(item)
                    next = minOf(next, at)
                } else if (item.getString("tag") in queued) {
                    due.add(item)
                }
            }
            // Replacing an authenticated snapshot cancels withdrawn or
            // rescheduled alarms. A late broadcast reads only the latest plan.
            val alarm = context.getSystemService(AlarmManager::class.java)!!
            val operation = PendingIntent.getBroadcast(context, 0,
                Intent(context, TradeReminders::class.java), PendingIntent.FLAG_IMMUTABLE)
            val changes = preferences.edit().remove("blocked")
            // An updated trade can invalidate a warning that is already
            // in the notification shade, even while the app is hidden.
            if (replacement != null && posted.isNotEmpty() && !keepPosted) {
                context.clearReminder()
                changes.remove("posted")
            }
            if (due.isNotEmpty() && !visible) {
                val item = due.singleOrNull()
                val sent = runCatching {
                    if (item != null) context.showReminder(item.getString("title"), item.getString("body"), item.getString("tag"), item.getLong("until"))
                    else context.showReminder(PRIVATE_TITLE, PRIVATE_BODY, "", due.maxOf { it.getLong("until") })
                }.getOrDefault(false)
                // Keep a blocked reminder for the next wake or permission
                // change. Never set another alarm for a time in the past.
                if (sent) changes.putString("posted", due.joinToString(",") { it.getString("tag") })
                else {
                    changes.putBoolean("blocked", true)
                    due.forEach { future.put(it) }
                }
            }
            changes.putString("events", future.toString()).apply()
            if (next == Long.MAX_VALUE) alarm.cancel(operation)
            else alarm.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next * 1000, operation)
        }
    }
}
