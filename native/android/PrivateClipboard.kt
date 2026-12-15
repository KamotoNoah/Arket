package org.arket.wallet

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import java.util.UUID

// Never read pasteboard contents or clear a subsequent copy. Android may
// withhold even the description in the background. Recheck on return.
internal object PrivateClipboard {
    private const val MARK = "org.arket.copy"
    private val handler = Handler(Looper.getMainLooper())
    private var token: String? = null
    private var until = 0L

    fun write(context: Context, text: String) {
        val manager = context.getSystemService(ClipboardManager::class.java)!!
        val id = UUID.randomUUID().toString()
        val clip = ClipData.newPlainText("Arket", text)
        clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
            putString(MARK, id)
        }
        manager.setPrimaryClip(clip)
        token = id
        until = SystemClock.elapsedRealtime() + 60_000
        val app = context.applicationContext
        handler.removeCallbacksAndMessages(null)
        handler.postDelayed({ expire(app) }, 60_000)
    }

    fun expire(context: Context, now: Boolean = false) {
        val id = token ?: return
        if (now) until = 0
        if (SystemClock.elapsedRealtime() < until) return
        try {
            val manager = context.getSystemService(ClipboardManager::class.java) ?: return
            val clip = manager.primaryClipDescription ?: return
            if (clip.extras?.getString(MARK) == id) {
                if (Build.VERSION.SDK_INT >= 28) manager.clearPrimaryClip()
                else manager.setPrimaryClip(ClipData.newPlainText("", ""))
            }
            token = null
        } catch (_: RuntimeException) { /* OS denied access. Retry on focus. */ }
    }
}
