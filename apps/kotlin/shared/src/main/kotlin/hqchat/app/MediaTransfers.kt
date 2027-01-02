package hqchat.app

import hqchat.core.Header
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.Response
import okio.Buffer
import okio.BufferedSink
import okio.ForwardingSink
import okio.buffer
import java.io.IOException
import java.nio.file.Path
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.io.path.isRegularFile

/**
 * The client for the media domain: its own, so the home server's pins and
 * connections never meet a presigned URL, and blobs never ride the API's
 * client. No cookie jar (OkHttp keeps none by default), no redirects, and
 * longer timeouts, for files of a few megabytes on mobile data.
 */
fun mediaClient(base: OkHttpClient.Builder = OkHttpClient.Builder()): OkHttpClient =
    base
        .connectTimeout(MEDIA_CONNECT_S, TimeUnit.SECONDS)
        .readTimeout(MEDIA_IO_S, TimeUnit.SECONDS)
        .writeTimeout(MEDIA_IO_S, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .build()

private const val MEDIA_CONNECT_S = 15L
private const val MEDIA_IO_S = 60L

/**
 * [MediaTransfer] through OkHttp. Only `https://` URLs are fetched; anything
 * else, a refusal, a timeout or a body past its cap is status 0, which the
 * engine reads as a failed transfer.
 */
class OkHttpMediaTransfer(
    private val client: OkHttpClient,
    /** Where the store keeps the blob under a key ([FileStore.file]). */
    private val blob: (String) -> Path?,
) : MediaTransfer {
    override suspend fun upload(
        url: String,
        headers: List<Header>,
        key: String,
        sent: (Long, Long) -> Unit,
    ): UShort {
        val target = url.toHttpUrlOrNull()?.takeIf { it.isHttps } ?: return 0u
        val file = blob(key)?.takeIf { it.isRegularFile() }?.toFile() ?: return 0u
        val request =
            try {
                Request.Builder().url(target).apply {
                    // The presigned signature covers these: sent as given, and no others of ours.
                    headers.forEach { header(it.name, it.value) }
                    // Read from the disk as it goes, with its length known.
                    put(Counted(file.asRequestBody(null), sent))
                }.build()
            } catch (_: IllegalArgumentException) {
                return 0u
            }
        return call(request) { it.code.coerceIn(0, 0xFFFF).toUShort() } ?: 0u
    }

    override suspend fun download(url: String, maxBytes: ULong): HttpAnswer {
        val target = url.toHttpUrlOrNull()?.takeIf { it.isHttps } ?: return FAILED
        // Bytes as stored: no transparent decompression to grow past the cap.
        val request = Request.Builder().url(target).header("Accept-Encoding", "identity").get().build()
        return call(request) { response -> read(response, maxBytes) } ?: FAILED
    }

    private fun read(response: Response, maxBytes: ULong): HttpAnswer {
        val status = response.code.coerceIn(0, 0xFFFF).toUShort()
        if (!response.isSuccessful) return HttpAnswer(status, ByteArray(0))
        val cap = maxBytes.coerceAtMost(Long.MAX_VALUE.toULong() - 1u).toLong()
        val body = response.bodyUpTo(cap) ?: return FAILED
        return HttpAnswer(status, body)
    }

    private suspend fun <T> call(request: Request, answer: (Response) -> T): T? =
        suspendCancellableCoroutine { cont ->
            val call = client.newCall(request)
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) = cont.resume(null)

                    override fun onResponse(call: Call, response: Response) {
                        val value =
                            try {
                                response.use(answer)
                            } catch (_: IOException) {
                                null
                            }
                        cont.resume(value)
                    }
                },
            )
        }

    private companion object {
        val FAILED = HttpAnswer(0u, ByteArray(0))
    }
}

/** [body] as it is, telling [sent] how many of its bytes have been written and of how many. */
private class Counted(
    private val body: RequestBody,
    private val sent: (Long, Long) -> Unit,
) : RequestBody() {
    override fun contentType() = body.contentType()

    override fun contentLength() = body.contentLength()

    override fun writeTo(sink: BufferedSink) {
        val total = contentLength()
        val counting =
            object : ForwardingSink(sink) {
                var written = 0L

                override fun write(source: Buffer, byteCount: Long) {
                    super.write(source, byteCount)
                    written += byteCount
                    sent(written, total)
                }
            }.buffer()
        body.writeTo(counting)
        counting.flush()
    }
}

/**
 * The body of this response when it is at most [cap] bytes, null when it is
 * longer: a declared length past the cap is refused unread, and an
 * undeclared one is read one byte past the cap at most.
 */
internal fun Response.bodyUpTo(cap: Long): ByteArray? {
    if (body.contentLength() > cap) return null
    val source = body.source()
    val out = Buffer()
    // One byte past the cap tells a body that is too long from one that fits.
    while (out.size <= cap) {
        if (source.read(out, minOf(READ_CHUNK, cap + 1 - out.size)) == -1L) break
    }
    return if (out.size > cap) null else out.readByteArray()
}

private const val READ_CHUNK = 64L * 1024
