package com.srivani.booking.checkout

import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EvidenceFilterTest {
    private val ttd = "https://tirupatibalaji.ap.gov.in"
    private val mock = "http://127.0.0.1:18765"
    private val release = EvidenceFilter(ttd, null)
    private val debug = EvidenceFilter(mock, mock)

    private fun paytm(url: String, status: Int = 200, body: Any = "{}") =
        JSONObject().put("kind", "paytm").put("url", url).put("status", status).put("body", body).toString()

    private fun callback(url: String, body: Any = "ORDERID=1") =
        JSONObject().put("kind", "callback").put("url", url).put("body", body).toString()

    private fun ack(location: String) = JSONObject().put("kind", "ack").put("location", location).toString()

    @Test
    fun paytmEventsNeedThePaytmOrigin() {
        val path = "/theia/v1/transactionStatus?mid=M&orderId=O"
        assertTrue(release.accept(paytm("https://securegw.paytm.in$path")))
        assertTrue(release.accept(paytm("https://SECUREGW.paytm.in:443$path")))
        assertFalse(release.accept(paytm("https://securegw.paytm.in.evil.example$path")))
        assertFalse(release.accept(paytm("https://evil.example$path")))
        assertFalse(release.accept(paytm("http://securegw.paytm.in$path")))
        assertFalse(release.accept(paytm("https://securegw.paytm.in/other?mid=M")))
        assertFalse(release.accept(paytm("https://securegw.paytm.in$path", status = 500)))
    }

    @Test
    fun mockOriginIsTrustedOnlyWhenGiven() {
        val url = "$mock/theia/v1/transactionStatus?mid=M&orderId=O"
        assertTrue(debug.accept(paytm(url)))
        assertFalse(release.accept(paytm(url)))
        assertFalse(debug.accept(paytm("http://127.0.0.1:9999/theia/v1/transactionStatus?mid=M&orderId=O")))
    }

    @Test
    fun callbackAndAckNeedTheTtdOrigin() {
        assertTrue(release.accept(callback("$ttd/wlpgpayment/getPaymentResponsePaytm")))
        assertFalse(release.accept(callback("https://securegw.paytm.in/wlpgpayment/getPaymentResponsePaytm")))
        assertFalse(release.accept(callback("$ttd/other")))
        assertTrue(release.accept(ack("$ttd/index.html#/acknowledgement_Srivani_currentday/O/10500")))
        assertFalse(release.accept(ack("https://evil.example/index.html#/acknowledgement_Srivani_currentday/O/10500")))
        assertFalse(release.accept(ack("$ttd/index.html#/payment-failed")))
        assertTrue(debug.accept(callback("$mock/wlpgpayment/getPaymentResponsePaytm")))
    }

    @Test
    fun oversizedAndMalformedEventsAreDropped() {
        val url = "https://securegw.paytm.in/theia/v1/transactionStatus?mid=M&orderId=O"
        assertTrue(release.accept(paytm(url, body = "x".repeat(EvidenceFilter.MAX_BODY))))
        assertFalse(release.accept(paytm(url, body = "x".repeat(EvidenceFilter.MAX_BODY + 1))))
        assertFalse(release.accept(paytm(url, body = 5)))
        assertFalse(release.accept("not json"))
        assertFalse(release.accept(null))
        assertFalse(release.accept("{}"))
        assertFalse(release.accept("""{"kind":"other","url":"$url"}"""))
    }
}
