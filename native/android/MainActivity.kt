package org.arket.wallet

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import android.webkit.WebView
import android.widget.ImageView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    internal val notices by lazy { TradeNotifications(this) }
    internal val vault by lazy { DeviceVault(this) }
    private var walletView: WebView? = null
    private var sensitive = false
    private var activityResumed = false
    private var walletPaused = false
    private val keyguardShowing get() = getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
    private fun signal(event: String, listening: Boolean = false) {
        walletView?.evaluateJavascript("window.dispatchEvent(new CustomEvent('arket-$event',{detail:$listening}))", null)
    }

    private val screen = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> lock()
                Intent.ACTION_USER_PRESENT -> wakeIfVisible()
            }
        }
    }

    private fun lock() {
        PrivateClipboard.expire(this, true)
        vault.cancel()
        pauseWallet("lock")
    }

    private fun pauseWallet(event: String) {
        // Screen-off and onPause can arrive in either order. Only the
        // transition out of the foreground may start a listener.
        val leaving = !walletPaused
        walletPaused = true
        notices.visible(false)
        protectScreen(sensitive)
        signal(event, notices.pause(start = leaving))
    }

    private fun wakeIfVisible() {
        // Android can resume behind the keyguard. Dismissing it can also
        // leave this activity in the background while another app is open.
        if (!activityResumed || !walletPaused || keyguardShowing) return
        walletPaused = false
        notices.resume()
        notices.visible(hasWindowFocus())
        TradeReminders.resume(this)
        protectScreen(sensitive)
        signal("wake")
    }

    internal fun protectScreen(active: Boolean) {
        sensitive = active
        if (active || walletPaused && Build.VERSION.SDK_INT < 33) window.addFlags(FLAG_SECURE)
        else window.clearFlags(FLAG_SECURE)
    }

    private val route = object : ConnectivityManager.NetworkCallback() {
        private var seen = false
        override fun onAvailable(network: Network) {
            if (seen) runOnUiThread { signal("network") }
            seen = true
        }
        override fun onLost(network: Network) { runOnUiThread { signal("offline") } }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val barStyle = SystemBarStyle.dark(Color.TRANSPARENT)
        enableEdgeToEdge(statusBarStyle = barStyle, navigationBarStyle = barStyle)
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawableResource(R.color.arket_launcher_background)
        // Wry replaces this view when the browser engine is ready.
        if (walletView == null) setContentView(ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER
            setImageResource(R.mipmap.ic_launcher_foreground)
        })
        // Task restoration reuses the original launch intent. Only consume
        // a fresh launch here. Later taps arrive through onNewIntent.
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        val filter = IntentFilter(Intent.ACTION_SCREEN_OFF).apply { addAction(Intent.ACTION_USER_PRESENT) }
        ContextCompat.registerReceiver(this, screen, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        runCatching { getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(route) }
        if (savedInstanceState == null && !notices.acceptTap(intent))
            PaymentInbox.accept(this, intent) { signal("request-ready") }
        // Keep the entire bundled WebView inside the actual system bars and cutout.
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            // Leave IME insets available to the WebView for password entry.
            WindowInsetsCompat.Builder(insets)
                .setInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(), androidx.core.graphics.Insets.NONE)
                .build()
        }
        ViewCompat.requestApplyInsets(content)
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.setBackgroundColor(getColor(R.color.arket_launcher_background))
        walletView = webView
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (notices.acceptTap(intent)) {
            signal("notice-tap")
        } else PaymentInbox.accept(this, intent) { signal("request-ready") }
    }

    override fun onResume() {
        super.onResume()
        activityResumed = true
        if (keyguardShowing) lock() else wakeIfVisible()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            wakeIfVisible()
            PrivateClipboard.expire(this)
        }
        notices.visible(hasFocus && !walletPaused)
    }

    override fun onPause() {
        activityResumed = false
        pauseWallet("suspend")
        super.onPause()
    }

    override fun onStop() {
        vault.cancel()
        super.onStop()
    }

    override fun onDestroy() {
        notices.stop()
        vault.cancel()
        unregisterReceiver(screen)
        runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(route) }
        walletView = null
        super.onDestroy()
    }
}
