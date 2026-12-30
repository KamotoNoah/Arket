package org.arket.wallet

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.net.Uri
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

private const val CHANNEL = "trade_updates"
private const val NOTICE_ID = 1
private const val SYNC_CHANNEL = "trade_sync"
private const val SYNC_ID = 2
private const val TEST_ID = 3
private const val REMINDER_ID = 4

private val Context.openUpdatesAction get() = "${packageName}.OPEN_UPDATES"

private fun Context.openUpdates(tag: String = "") = PendingIntent.getActivity(this, tag.hashCode(),
    Intent(this, MainActivity::class.java).setAction(openUpdatesAction).putExtra("notice", tag),
    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

private fun Context.alert(title: String, body: String, tag: String): NotificationCompat.Builder {
    val open = openUpdates(tag)
    fun builder() = NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_arket_notification)
        .setLocalOnly(true)
        .setAutoCancel(true)
        .setContentIntent(open)
    return builder().setContentTitle(title).setContentText(body)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setPublicVersion(builder().setContentTitle("Arket").setContentText("New update").setSilent(true).build())
}

internal fun Context.clearReminder() {
    getSystemService(NotificationManager::class.java)?.cancel(REMINDER_ID)
}

private fun NotificationManager.ensureTradeChannel() {
    if (Build.VERSION.SDK_INT >= 26 && getNotificationChannel(CHANNEL) == null) {
        createNotificationChannel(NotificationChannel(
            CHANNEL, "Trade updates", NotificationManager.IMPORTANCE_DEFAULT
        ))
    }
}

internal fun Context.showReminder(title: String, body: String, tag: String, until: Long): Boolean {
    val manager = getSystemService(NotificationManager::class.java) ?: return false
    val left = until * 1000 - System.currentTimeMillis()
    if (left <= 0 || !manager.areNotificationsEnabled()) return false
    // Permission can be granted in system settings before trade sync has run.
    manager.ensureTradeChannel()
    if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return false
    manager.notify(REMINDER_ID, alert(title, body, tag).setTimeoutAfter(left).build())
    return true
}

internal class TradeNotifications(private val activity: Activity) {
    private val manager = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private enum class Mode { OFF, UNLOCKED, LOCKED }
    private var mode = Mode.OFF
    private val armed get() = mode != Mode.OFF
    private val activation = TradeActivation()

    // Match a tag against the unlocked wallet only. Never forward a trade
    // link to the payment inbox or interpolate it into a WebView event.
    fun acceptTap(intent: Intent): Boolean {
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return false
        if (intent.action == Intent.ACTION_VIEW && intent.scheme.equals("arket-trade", ignoreCase = true)) {
            val link = intent.dataString.orEmpty()
            intent.action = null
            intent.data = null
            return activation.open(link, SystemClock.elapsedRealtime())
        }
        if (intent.action != activity.openUpdatesAction) return false
        val tag = intent.getStringExtra("notice") ?: return false
        activation.tap(tag)
        intent.action = null
        intent.removeExtra("notice")
        return true
    }

    fun takeTap(): String? = activation.take(SystemClock.elapsedRealtime())

    private fun permitted() = Build.VERSION.SDK_INT < 33 ||
        activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun channels() {
        if (Build.VERSION.SDK_INT >= 26) {
            manager.ensureTradeChannel()
            manager.createNotificationChannel(NotificationChannel(
                SYNC_CHANNEL, "Trade sync", NotificationManager.IMPORTANCE_LOW
            ).apply { setShowBadge(false) })
        }
    }

    fun prepare() {
        if (!armed) channels()
        mode = Mode.UNLOCKED
        visible(activity.hasWindowFocus())
        if (canAsk()) askPermission()
    }

    fun locked() {
        if (armed) mode = Mode.LOCKED
        visible(false)
        // A screen lock doesn't mean the user read a banner. Keep the
        // original tap destination without the portrait or trade details.
        for (notice in manager.activeNotifications) {
            if (notice.id != NOTICE_ID && notice.id != REMINDER_ID) continue
            val hidden = notice.notification.publicVersion ?: continue
            if (Build.VERSION.SDK_INT >= 26 && notice.notification.timeoutAfter > 0) {
                // Reposting an expiring deadline must not extend its lifetime.
                val left = notice.postTime + notice.notification.timeoutAfter - System.currentTimeMillis()
                if (left <= 0) activity.clearReminder()
                else manager.notify(notice.id, NotificationCompat.Builder(activity, hidden).setTimeoutAfter(left).build())
            } else manager.notify(notice.id, hidden)
        }
    }

    fun visible(foreground: Boolean) {
        // A focused unlock screen cannot show the deadlines in the inbox.
        TradeReminders.visible = foreground && mode == Mode.UNLOCKED
    }

    private fun canAsk() = !permitted() &&
        !activity.getPreferences(Context.MODE_PRIVATE).getBoolean("askedForNotifications", false)

    private fun askPermission() {
        if (!activity.hasWindowFocus()) return
        activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
        activity.getPreferences(Context.MODE_PRIVATE).edit().putBoolean("askedForNotifications", true).apply()
    }

    private fun enabled(channel: String) = Build.VERSION.SDK_INT < 26 ||
        manager.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE

    fun status(): String = when {
        canAsk() -> "unknown"
        !permitted() || !manager.areNotificationsEnabled() || !enabled(CHANNEL) -> "blocked"
        !enabled(SYNC_CHANNEL) -> "sync_blocked"
        else -> "enabled"
    }

    fun settings() {
        channels()
        // Granting permission from an empty inbox must not start trade sync.
        if (canAsk()) return askPermission()
        val intent = if (Build.VERSION.SDK_INT >= 26) {
            val channel = permitted() && manager.areNotificationsEnabled()
            Intent(if (channel) Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS else Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, if (!enabled(SYNC_CHANNEL) && enabled(CHANNEL)) SYNC_CHANNEL else CHANNEL)
        } else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${activity.packageName}"))
        activity.startActivity(intent)
    }

    // Start during the transition from the visible activity, never on a timer
    // or in response to a remote event. Android can still refuse the request.
    fun pause(start: Boolean): Boolean {
        if (!armed || activity.isFinishing || activity.isChangingConfigurations) return false
        return try {
            if (status() != "enabled") return false
            if (start) TradeSyncService.listen(activity)
            TradeSyncService.wanted
        } catch (_: RuntimeException) {
            false
        }
    }

    fun resume() {
        if (armed) TradeSyncService.stopListening(activity)
    }

    fun stop() {
        resume()
        mode = Mode.OFF
        visible(false)
    }

    fun clear() {
        manager.cancel(NOTICE_ID)
        activity.clearReminder()
    }

    fun test() {
        channels()
        check(status() == "enabled")
        show("Arket test", "Trade notifications can appear on this device.", "", "", true)
    }

    fun show(title: String, body: String, portrait: String, tag: String, test: Boolean = false) {
        if (!armed && !test) channels()
        if (!permitted() || status() == "blocked") return
        val notice = activity.alert(title, body, tag)
        decodePortrait(portrait)?.let { notice.setLargeIcon(it) }
        if (test) notice.setTimeoutAfter(60_000L)
        manager.notify(if (test) TEST_ID else NOTICE_ID, notice.build())
    }

    // Read the dimensions before allocating a bitmap. Artwork is optional.
    private fun decodePortrait(encoded: String): Bitmap? {
        if (encoded.isEmpty() || encoded.length > 65536) return null
        val bytes = try { Base64.decode(encoded, Base64.NO_WRAP) }
            catch (_: IllegalArgumentException) { return null }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outMimeType != "image/png" || bounds.outWidth != 96 || bounds.outHeight != 96) return null
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    }
}

// Keep the existing WebView subscription in this process eligible to run.
// The service owns no network connection, wallet keys, or restart state.
class TradeSyncService : Service() {
    private val handler = Handler(Looper.getMainLooper())

    // Activity and service callbacks run on the same main thread. A tap can
    // pause and resume the activity before Android delivers onStartCommand.
    // Every accepted launch must reach startForeground, even in that case.
    companion object {
        internal var wanted = false
            private set
        private var starting = false

        fun listen(context: Context) {
            if (!wanted && !starting) {
                ContextCompat.startForegroundService(context, Intent(context, TradeSyncService::class.java))
                starting = true
            }
            wanted = true
        }

        fun stopListening(context: Context) {
            if (!wanted) return
            wanted = false
            if (!starting) context.stopService(Intent(context, TradeSyncService::class.java))
        }
    }

    override fun onBind(intent: Intent) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        starting = false
        val status = NotificationCompat.Builder(this, SYNC_CHANNEL)
            .setSmallIcon(R.drawable.ic_arket_notification)
            .setContentTitle("Listening for trade updates")
            .setContentIntent(openUpdates())
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setOngoing(true)
            .setSilent(true)
            .setLocalOnly(true)
            .build()
        try {
            if (Build.VERSION.SDK_INT >= 29)
                startForeground(SYNC_ID, status, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            else startForeground(SYNC_ID, status)
            if (!wanted) stopSelf(startId)
            // Bound even pre-Android 15 devices below the six-hour system limit.
            else handler.postDelayed({
                // A timer from an older start must leave a newer request intact.
                if (stopSelfResult(startId)) wanted = false
            }, 6 * 60 * 60_000L - 60_000L)
        } catch (_: RuntimeException) {
            wanted = false
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        wanted = false
        stopSelf()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }
}
