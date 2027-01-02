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

    private val dir = java.nio.file.Files.createTempDirectory("transfer-")
    private val store = FileStore(dir.resolve("profile"))

    @BeforeTest
    fun start() {
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory())
        server.start()
    }

    @AfterTest
    fun stop() {
        server.close()
        dir.toFile().deleteRecursively()
    }

    private fun transfer(): OkHttpMediaTransfer {
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        return OkHttpMediaTransfer(
            mediaClient(OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)),
            store::file,
        )
    }

    @Test
    fun anUploadPutsTheBlobWithItsPresignedHeadersAndNothingOfOurs() =
        runBlocking {
            server.enqueue(MockResponse.Builder().code(200).build())
            val blob = ByteArray(5_000) { it.toByte() }
            val headers = listOf(Header("content-length", "5000"), Header("x-amz-checksum-sha256", "abc="))
            // Written a run at a time, as the core writes a sealed video.
            store.append("media/aa/bb", blob.copyOfRange(0, 3_000))
            store.append("media/aa/bb", blob.copyOfRange(3_000, 5_000))
            val status = transfer().upload(server.url("/blob?X-Amz-Signature=s").toString(), headers, "media/aa/bb")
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
    fun anUploadSaysHowMuchOfTheBlobHasLeft() =
        runBlocking {
            server.enqueue(MockResponse.Builder().code(200).build())
            store.append("media/aa/dd", ByteArray(300_000) { 7 })
            val heard = java.util.concurrent.CopyOnWriteArrayList<Pair<Long, Long>>()
            val status = transfer().upload(server.url("/blob").toString(), emptyList(), "media/aa/dd") { sent, total -> heard += sent to total }
            assertEquals(200.toUShort(), status)
            assertTrue(heard.size > 1, "more than once for a blob of several buffers")
            assertTrue(heard.all { it.second == 300_000L })
            assertEquals(heard.map { it.first }.sorted(), heard.map { it.first }, "only ever forward")
            assertEquals(300_000L, heard.last().first)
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
    fun onlyHttpsIsFetched() =
        runBlocking {
            val plain = "http://localhost:${server.port}/b"
            assertEquals(0.toUShort(), transfer().download(plain, 1_000u).status)
            store.put("media/aa/cc", byteArrayOf(1))
            assertEquals(0.toUShort(), transfer().upload(plain, emptyList(), "media/aa/cc"))
            assertEquals(0.toUShort(), transfer().download("not a url", 1_000u).status)
            assertEquals(0, server.requestCount)
        }

    @Test
    fun anUploadOfABlobTheStoreDoesNotHoldFailsWithoutARequest() =
        runBlocking {
            val url = server.url("/blob").toString()
            assertEquals(0.toUShort(), transfer().upload(url, emptyList(), "media/aa/none"))
            assertEquals(0.toUShort(), transfer().upload(url, emptyList(), "../state"))
            assertEquals(0, server.requestCount)
        }
}
