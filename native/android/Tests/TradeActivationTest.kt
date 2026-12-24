package org.arket.wallet

// Run with TradeActivation.kt on a plain JVM, without an emulator.
fun main() {
    val activation = TradeActivation()
    val tag = "0123456789abcdef".repeat(4)
    val prefix = "arket-trade://open/"
    val link = prefix + tag
    check(activation.open(link, 0))
    for (invalid in listOf(
        "ARKET-TRADE://open/$tag", "arket-trade://OPEN/$tag",
        "arket-trade://user@open/$tag", "arket-trade://open:1/$tag",
        "bitcoin:$tag", prefix + tag.uppercase(), link.dropLast(1),
        link + "0", link + "/", link + "?amount=1", link + "#",
        prefix + "%30" + tag.drop(1), prefix + "../open/" + tag, link + "\n"
    )) check(!activation.open(invalid, 0))
    check(activation.take(599_999) == tag)
    check(activation.take(599_999) == null)
    check(activation.open(link, 0))
    check(activation.take(600_000) == null)
    check(activation.open(link, 0))
    activation.tap("")
    check(activation.take(0) == "inbox")
    activation.tap(tag)
    check(activation.take(0) == tag)
}
