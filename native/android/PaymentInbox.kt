package org.arket.wallet

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import app.tauri.plugin.JSObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

// One short-lived input, fetched only once the wallet is open. Never forward
// arbitrary intents, providers, paths or JS to the WebView.
internal object PaymentInbox {
    private val main = Handler(Looper.getMainLooper())
    private val reader = Executors.newSingleThreadExecutor()
    private var generation = 0
    private var reading = false
    private var pending: JSObject? = null
    private var expires = 0L
    private val expire = Runnable { clear() }
    private const val MAX_IMAGE = 4 * 1024 * 1024
    private const val LIFETIME = 10 * 60_000L

    fun clear() {
        generation++
        pending = null
        expires = 0
        // An in-flight reader must still release its slot after logout.
        main.removeCallbacks(expire)
    }

    fun take(): JSObject {
        val item = pending?.takeIf { SystemClock.elapsedRealtime() < expires }
        if (pending != null) clear()
        return item ?: JSObject()
    }

    fun accept(context: Context, intent: Intent, ready: () -> Unit) {
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val view = intent.action == Intent.ACTION_VIEW
        if (!view && intent.action != Intent.ACTION_SEND) return
        if ((pending != null || reading) && SystemClock.elapsedRealtime() < expires) return
        clear()
        val ticket = generation
        expires = SystemClock.elapsedRealtime() + LIFETIME
        main.postDelayed(expire, LIFETIME)
        fun deliver(item: JSObject) {
            if (ticket != generation) return
            pending = item
            ready()
        }
        val invalid = JSObject().put("invalid", true)
        try {
            if ((intent.clipData?.itemCount ?: 0) > 1) {
                deliver(invalid)
                return
            }
            if (view || intent.type == "text/plain") {
                val raw = if (view) intent.dataString else intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                val text = raw?.trim().orEmpty()
                if (text.length !in 1..12000 || (view && intent.scheme?.lowercase() !in setOf("ark", "bitcoin", "lightning"))) {
                    deliver(invalid)
                } else deliver(JSObject().put("text", text))
                return
            }
            @Suppress("DEPRECATION")
            val uri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM) ?: intent.clipData?.getItemAt(0)?.uri
            if (reading || uri == null || uri.scheme != "content" || uri.authority.isNullOrBlank() ||
                uri.authority!!.contains('@') || uri.authority!!.startsWith(context.packageName) ||
                intent.type?.startsWith("image/") != true ||
                intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) {
                deliver(invalid)
                return
            }
            val resolver = context.applicationContext.contentResolver
            reading = true
            reader.execute {
                val item = try {
                    val bytes = ByteArrayOutputStream()
                    resolver.openInputStream(uri)!!.use { source ->
                        val chunk = ByteArray(16384)
                        while (true) {
                            val count = source.read(chunk)
                            if (count <= 0) break
                            check(bytes.size() + count <= MAX_IMAGE)
                            bytes.write(chunk, 0, count)
                        }
                    }
                    JSObject().put("image", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
                } catch (_: Exception) { invalid }
                main.post { reading = false; deliver(item) }
            }
        } catch (_: RuntimeException) { deliver(invalid) }
    }
}
