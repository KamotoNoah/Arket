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
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

private const val CHANNEL = "trade_updates"
private const val NOTICE_ID = 1
private const val SYNC_CHANNEL = "trade_sync"
private const val SYNC_ID = 2

internal val Context.openUpdatesAction get() = "${packageName}.OPEN_UPDATES"

private fun Context.openUpdates() = PendingIntent.getActivity(this, 0,
    Intent(this, MainActivity::class.java).setAction(openUpdatesAction), PendingIntent.FLAG_IMMUTABLE)

internal class TradeNotifications(private val activity: Activity) {
    private val manager = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private var armed = false

    private fun permitted() = Build.VERSION.SDK_INT < 33 ||
        activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun prepare() {
        if (!armed && Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel(
                CHANNEL, "Trade updates", NotificationManager.IMPORTANCE_DEFAULT
            ))
            manager.createNotificationChannel(NotificationChannel(
                SYNC_CHANNEL, "Trade sync", NotificationManager.IMPORTANCE_LOW
            ).apply { setShowBadge(false) })
        }
        armed = true
        if (activity.hasWindowFocus() && !permitted()) {
            val prefs = activity.getPreferences(Context.MODE_PRIVATE)
            if (prefs.getBoolean("askedForNotifications", false)) return
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
            prefs.edit().putBoolean("askedForNotifications", true).apply()
        }
    }

    // Start during the transition from the visible activity, never on a timer
    // or in response to a remote event. Android can still refuse the request.
    fun pause() {
        if (!armed || activity.isFinishing || activity.isChangingConfigurations) return
        try {
            if (!permitted() || !manager.areNotificationsEnabled()) return
            if (Build.VERSION.SDK_INT >= 26 &&
                (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE ||
                 manager.getNotificationChannel(SYNC_CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE)) return
            ContextCompat.startForegroundService(activity, Intent(activity, TradeSyncService::class.java))
        } catch (_: RuntimeException) {
            // The wallet can resume on its normal foreground path.
        }
    }

    fun resume() {
        if (armed) activity.stopService(Intent(activity, TradeSyncService::class.java))
    }

    fun stop() {
        resume()
        armed = false
    }

    fun clear() = manager.cancel(NOTICE_ID)

    fun show(title: String, body: String, portrait: String) {
        if (!permitted() || !manager.areNotificationsEnabled()) return
        val open = activity.openUpdates()
        fun builder() = NotificationCompat.Builder(activity, CHANNEL)
            .setSmallIcon(R.drawable.ic_arket_notification)
            .setLocalOnly(true)
            .setAutoCancel(true)
            .setContentIntent(open)

        val notice = builder()
            .setContentTitle(title)
            .setContentText(body)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(builder().setContentTitle("Arket").setContentText("New update").build())
        decodePortrait(portrait)?.let { notice.setLargeIcon(it) }
        manager.notify(NOTICE_ID, notice.build())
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

    override fun onBind(intent: Intent) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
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
            // Bound even pre-Android 15 devices below the six-hour system limit.
            handler.postDelayed({ stopSelf() }, 6 * 60 * 60_000L - 60_000L)
        } catch (_: RuntimeException) {
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) = stopSelf()

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }
}
