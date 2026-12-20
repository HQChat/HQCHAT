// Media blobs to and from a real local HTTPS server: exactly the presigned
// headers, no cookie and no authorization, https only, and a download that
// stops at its cap.

package hqchat.app

import hqchat.core.Header
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MediaTransfersTest {
    private val server = MockWebServer()
    private val cert = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()

    @BeforeTest
    fun start() {
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory())
        server.start()
    }

    @AfterTest
    fun stop() = server.close()

    private fun transfer(): OkHttpMediaTransfer {
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        return OkHttpMediaTransfer(mediaClient(OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)))
    }

    @Test
    fun anUploadPutsTheBlobWithItsPresignedHeadersAndNothingOfOurs() =
        runBlocking {
            server.enqueue(MockResponse.Builder().code(200).build())
            val blob = ByteArray(5_000) { it.toByte() }
            val headers = listOf(Header("content-length", "5000"), Header("x-amz-checksum-sha256", "abc="))
            val status = transfer().upload(server.url("/blob?X-Amz-Signature=s").toString(), headers, blob)
            assertEquals(200.toUShort(), status)
            val seen = server.takeRequest()
            assertEquals("PUT", seen.method)
            assertEquals("abc=", seen.headers["x-amz-checksum-sha256"])
            assertNull(seen.headers["Authorization"])
            assertNull(seen.headers["Cookie"])
            assertNull(seen.headers["Content-Type"], "no type of ours on a presigned PUT")
            assertContentEquals(blob, seen.body?.toByteArray())
        }

    @Test
    fun aDownloadReadsTheBodyAsStoredWithinItsCap() =
        runBlocking {
            val blob = ByteArray(10_000) { (it % 7).toByte() }
            server.enqueue(MockResponse.Builder().code(200).body(okio.Buffer().write(blob)).build())
            val answer = transfer().download(server.url("/b/1").toString(), 10_000u)
            assertEquals(200.toUShort(), answer.status)
            assertContentEquals(blob, answer.body)
            val seen = server.takeRequest()
            assertEquals("identity", seen.headers["Accept-Encoding"])
            assertNull(seen.headers["Authorization"])
        }

    @Test
    fun aBodyPastItsCapIsAFailureWhateverItsLengthSays() =
        runBlocking {
            server.enqueue(MockResponse.Builder().code(200).body(okio.Buffer().write(ByteArray(2_000))).build())
            assertEquals(0.toUShort(), transfer().download(server.url("/declared").toString(), 1_999u).status)
            // No length declared: the read itself stops one byte past the cap.
            server.enqueue(MockResponse.Builder().code(200).chunkedBody(okio.Buffer().write(ByteArray(70_000)), 4_096).build())
            val chunked = transfer().download(server.url("/chunked").toString(), 65_536u)
            assertEquals(0.toUShort(), chunked.status)
            assertTrue(chunked.body.isEmpty())
        }

    @Test
    fun anErrorStatusComesBackWithoutItsBody() =
        runBlocking {
            server.enqueue(MockResponse.Builder().code(404).body("<html>gone</html>").build())
            val answer = transfer().download(server.url("/gone").toString(), 1_000u)
            assertEquals(404.toUShort(), answer.status)
            assertTrue(answer.body.isEmpty())
        }

    @Test
    fun aRedirectIsNotFollowed() =
        runBlocking {
            server.enqueue(MockResponse.Builder().code(302).addHeader("Location", server.url("/elsewhere").toString()).build())
            assertEquals(302.toUShort(), transfer().download(server.url("/moved").toString(), 1_000u).status)
            assertEquals(1, server.requestCount)
        }

    @Test
    fun aRangeAsksForItsBytesAndTakesExactlyThose() =
        runBlocking {
            val part = ByteArray(1_000) { (it % 13).toByte() }
            server.enqueue(
                MockResponse.Builder().code(206).addHeader("Content-Range", "bytes 500-1499/9000").body(okio.Buffer().write(part)).build(),
            )
            val answer = transfer().downloadRange(server.url("/b/1").toString(), 500u, 1_000u, 9_000u)
            assertEquals(206.toUShort(), answer.status)
            assertContentEquals(part, answer.body)
            val seen = server.takeRequest()
            assertEquals("bytes=500-1499", seen.headers["Range"])
            assertNull(seen.headers["Authorization"])
            assertNull(seen.headers["Cookie"])
        }

    @Test
    fun aRangeFromElsewhereOrCutShortIsAFailure() =
        runBlocking {
            server.enqueue(
                MockResponse.Builder().code(206).addHeader("Content-Range", "bytes 0-999/9000").body(okio.Buffer().write(ByteArray(1_000))).build(),
            )
            assertEquals(0.toUShort(), transfer().downloadRange(server.url("/b").toString(), 500u, 1_000u, 9_000u).status, "other bytes")
            server.enqueue(
                MockResponse.Builder().code(206).addHeader("Content-Range", "bytes 500-1499/9000").body(okio.Buffer().write(ByteArray(900))).build(),
            )
            assertEquals(0.toUShort(), transfer().downloadRange(server.url("/b").toString(), 500u, 1_000u, 9_000u).status, "short")
            assertEquals(0.toUShort(), transfer().downloadRange(server.url("/b").toString(), 0u, 10_000u, 9_000u).status, "past the blob")
            assertEquals(2, server.requestCount)
        }

    @Test
    fun aServerThatIgnoresRangesGivesTheWholeBlobWithinItsCap() =
        runBlocking {
            val blob = ByteArray(3_000) { it.toByte() }
            server.enqueue(MockResponse.Builder().code(200).body(okio.Buffer().write(blob)).build())
            val whole = transfer().downloadRange(server.url("/b").toString(), 0u, 1_000u, 3_000u)
            assertEquals(200.toUShort(), whole.status)
            assertContentEquals(blob, whole.body)
            server.enqueue(MockResponse.Builder().code(200).body(okio.Buffer().write(blob)).build())
            assertEquals(0.toUShort(), transfer().downloadRange(server.url("/b").toString(), 0u, 1_000u, 2_999u).status)
        }

    @Test
    fun onlyHttpsIsFetched() =
        runBlocking {
            val plain = "http://localhost:${server.port}/b"
            assertEquals(0.toUShort(), transfer().download(plain, 1_000u).status)
            assertEquals(0.toUShort(), transfer().upload(plain, emptyList(), byteArrayOf(1)))
            assertEquals(0.toUShort(), transfer().download("not a url", 1_000u).status)
            assertEquals(0.toUShort(), transfer().downloadRange(plain, 0u, 10u, 1_000u).status)
            assertEquals(0, server.requestCount)
        }
}
