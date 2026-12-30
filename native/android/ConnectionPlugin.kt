package org.arket.wallet

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.view.HapticFeedbackConstants as Haptic
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebViewOutcomeReceiver
import androidx.webkit.WebViewStartUpConfig
import androidx.webkit.WebViewStartUpResult
import androidx.webkit.WebViewStartupException
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import app.tauri.plugin.PluginManager
import java.io.File
import java.util.concurrent.Executor
import java.util.concurrent.ForkJoinPool

@InvokeArg
class ProxyEndpoint {
    var port: Int = 0
}

@TauriPlugin
class ConnectionPlugin(private val initial: Activity) : Plugin(initial) {
    // The Tauri plugin can outlive the activity after a configuration change.
    private val activity get() = (PluginManager.activity ?: initial) as MainActivity

    // Only a visible launch starts WebView. Loading its provider synchronously
    // in the first WebView constructor can block Android's input dispatcher.
    @Command
    fun prepareWebView(invoke: Invoke) {
        val config = WebViewStartUpConfig.Builder(ForkJoinPool.commonPool()).build()
        WebViewCompat.startUpWebView(activity.applicationContext, config,
            object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
                override fun onResult(result: WebViewStartUpResult) = invoke.resolve()
                override fun onError(error: WebViewStartupException) = invoke.reject("WebView startup unavailable")
            })
    }

    @Command
    fun takePaymentRequest(invoke: Invoke) = activity.runOnUiThread { invoke.resolve(PaymentInbox.take()) }

    @Command
    fun protectScreen(invoke: Invoke) = activity.runOnUiThread {
        activity.protectScreen(invoke.getArgs().getBoolean("active"))
        invoke.resolve()
    }

    @Command
    fun copyPrivate(invoke: Invoke) = activity.runOnUiThread {
        try {
            check(activity.hasWindowFocus())
            PrivateClipboard.write(activity, invoke.getArgs().getString("text"))
            invoke.resolve()
        } catch (_: RuntimeException) { invoke.reject("Could not copy") }
    }

    @Command
    fun tradeNotification(invoke: Invoke) = activity.runOnUiThread {
        val args = invoke.getArgs()
        val notices = activity.notices
        try {
            when (args.getString("kind")) {
                "prepare" -> notices.prepare()
                "locked" -> notices.locked()
                "discreet" -> {
                    notices.clear()
                    TradeReminders.hideDetails(activity)
                }
                "clear" -> notices.clear()
                "stop" -> notices.stop()
                "activation" -> return@runOnUiThread invoke.resolve(JSObject().apply { put("tag", notices.takeTap().orEmpty()) })
                "status" -> return@runOnUiThread invoke.resolve(JSObject().apply { put("status", notices.status()) })
                "settings" -> notices.settings()
                "test" -> notices.test()
                "schedule" -> TradeReminders.refresh(activity, args.getJSONArray("events"))
                "reset" -> {
                    if (args.getBoolean("logout")) {
                        PaymentInbox.clear()
                        PrivateClipboard.expire(activity, true)
                        activity.protectScreen(false)
                        TradeReminders.refresh(activity, org.json.JSONArray())
                    }
                    notices.stop()
                    notices.clear()
                    notices.takeTap()
                }
                "show" -> notices.show(args.getString("title"), args.getString("body"),
                    args.optString("portrait", ""), args.optString("tag", ""))
                else -> return@runOnUiThread invoke.reject("Unknown trade notification")
            }
            invoke.resolve()
        } catch (_: RuntimeException) {
            invoke.reject("Trade notifications unavailable")
        }
    }

    @Command
    fun tradeHaptic(invoke: Invoke) = activity.runOnUiThread {
        val effect = when (invoke.getArgs().getString("kind")) {
            "tick" -> if (Build.VERSION.SDK_INT >= 34) Haptic.SEGMENT_TICK else Haptic.CLOCK_TICK
            "press" -> Haptic.VIRTUAL_KEY
            "confirm" -> if (Build.VERSION.SDK_INT >= 30) Haptic.CONFIRM else Haptic.VIRTUAL_KEY
            "reject" -> if (Build.VERSION.SDK_INT >= 30) Haptic.REJECT else Haptic.LONG_PRESS
            else -> return@runOnUiThread invoke.reject("Unknown trade feedback")
        }
        // Use the device's own tuning and respect the system touch feedback setting.
        if (activity.hasWindowFocus()) activity.window.decorView.performHapticFeedback(effect)
        invoke.resolve()
    }

    @Command
    fun openTelegram(invoke: Invoke) = activity.runOnUiThread {
        val link = invoke.getArgs().getString("link")
        if (!activity.hasWindowFocus() ||
            !Regex("""https://t\.me/[a-zA-Z][a-zA-Z0-9_]{4,31}\?start=[A-Za-z0-9_-]{43}""").matches(link)) {
            return@runOnUiThread invoke.reject("Invalid Telegram link")
        }
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)).addCategory(Intent.CATEGORY_BROWSABLE))
            invoke.resolve()
        } catch (_: RuntimeException) {
            invoke.reject("Could not open Telegram")
        }
    }

    @Command
    fun sharePaymentRequest(invoke: Invoke) = activity.runOnUiThread {
        val send = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(android.content.Intent.EXTRA_TEXT, invoke.getArgs().getString("text"))
        }
        try {
            activity.startActivity(android.content.Intent.createChooser(send, null))
            invoke.resolve()
        } catch (_: android.content.ActivityNotFoundException) {
            invoke.reject("Sharing unavailable")
        }
    }

    @Command
    fun deviceVault(invoke: Invoke) = activity.vault.run(invoke)

    @Command
    fun executable(invoke: Invoke) = activity.runOnUiThread {
        val binary = File(activity.applicationInfo.nativeLibraryDir, "libarti_cli.so")
        val supported = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
        invoke.resolve(JSObject().put("path", if (supported && binary.canExecute()) binary.path else ""))
    }

    @Command
    fun applyProxy(invoke: Invoke) = activity.runOnUiThread {
        val port = invoke.parseArgs(ProxyEndpoint::class.java).port
        if (port !in 1..65535 || !WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            invoke.reject("Tor proxy unavailable")
            return@runOnUiThread
        }
        try {
            val config = ProxyConfig.Builder()
                .addProxyRule("socks5://127.0.0.1:$port")
                .removeImplicitRules()
                .build()
            val handler = Handler(Looper.getMainLooper())
            var waiting = true
            val expired = Runnable {
                waiting = false
                invoke.reject("The WebView did not apply Tor")
            }
            ProxyController.getInstance().setProxyOverride(config, Executor { handler.post(it) }) {
                if (waiting) {
                    waiting = false
                    handler.removeCallbacks(expired)
                    invoke.resolve()
                }
            }
            handler.postDelayed(expired, 5_000)
        } catch (_: RuntimeException) {
            invoke.reject("Could not apply Tor proxy")
        }
    }

    @Command
    fun closeProcess(invoke: Invoke) = activity.runOnUiThread {
        invoke.resolve()
        activity.finishAndRemoveTask()
        Process.killProcess(Process.myPid())
    }
}
