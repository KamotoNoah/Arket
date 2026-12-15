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
    private var paused = false
    private fun signal(event: String) {
        walletView?.evaluateJavascript("window.dispatchEvent(new Event('arket-$event'))", null)
    }

    private val screen = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_SCREEN_OFF) lock()
        }
    }

    private fun lock() {
        PrivateClipboard.expire(this, true)
        notices.stop()
        vault.cancel()
        signal("lock")
    }

    internal fun protectScreen(active: Boolean) {
        sensitive = active
        if (active || paused && Build.VERSION.SDK_INT < 33) window.addFlags(FLAG_SECURE)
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
        ContextCompat.registerReceiver(this, screen, IntentFilter(Intent.ACTION_SCREEN_OFF),
            ContextCompat.RECEIVER_NOT_EXPORTED)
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
        if (getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true) lock()
        notices.resume()
        if (paused) {
            paused = false
            protectScreen(sensitive)
            signal("wake")
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        TradeReminders.visible = hasFocus && !paused && notices.armed
        if (hasFocus) PrivateClipboard.expire(this)
    }

    override fun onPause() {
        signal("suspend")
        paused = true
        TradeReminders.visible = false
        protectScreen(sensitive)
        notices.pause()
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
