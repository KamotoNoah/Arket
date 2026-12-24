package org.arket.wallet

// A link shares the single, in-memory notification tap slot. Check the
// original spelling so URI decoding cannot turn another path into a tag.
internal class TradeActivation {
    private val tag = Regex("[a-f0-9]{64}")
    private var pending: String? = null
    private var expires = 0L

    fun open(link: String, now: Long): Boolean {
        val prefix = "arket-trade://open/"
        if (link.length != prefix.length + 64 || !link.startsWith(prefix)) return false
        val value = link.substring(prefix.length)
        if (!tag.matches(value)) return false
        pending = value
        expires = now + 10 * 60_000L
        return true
    }

    fun tap(value: String) {
        pending = if (tag.matches(value)) value else "inbox"
        expires = Long.MAX_VALUE
    }

    fun take(now: Long): String? = pending?.takeIf { now < expires }.also { pending = null }
}
