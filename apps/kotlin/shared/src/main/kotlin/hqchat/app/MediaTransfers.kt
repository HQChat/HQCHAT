package hqchat.app

import hqchat.core.Header
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.Buffer
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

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
class OkHttpMediaTransfer(private val client: OkHttpClient) : MediaTransfer {
    override suspend fun upload(url: String, headers: List<Header>, body: ByteArray): UShort {
        val target = url.toHttpUrlOrNull()?.takeIf { it.isHttps } ?: return 0u
        val request =
            try {
                Request.Builder().url(target).apply {
                    // The presigned signature covers these: sent as given, and no others of ours.
                    headers.forEach { header(it.name, it.value) }
                    put(body.toRequestBody(null))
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

    override suspend fun downloadRange(url: String, start: ULong, len: ULong, maxBytes: ULong): HttpAnswer {
        val target = url.toHttpUrlOrNull()?.takeIf { it.isHttps } ?: return FAILED
        if (len == 0uL || len > maxBytes || start > ULong.MAX_VALUE - len) return FAILED
        val request =
            Request.Builder().url(target)
                .header("Accept-Encoding", "identity")
                .header("Range", "bytes=$start-${start + len - 1u}")
                .get().build()
        return call(request) { response ->
            when (response.code) {
                // Exactly the bytes asked for, from where they were asked.
                206 -> {
                    val range = response.header("Content-Range")
                    if (range == null || !range.startsWith("bytes $start-${start + len - 1u}/")) {
                        FAILED
                    } else {
                        read(response, len).takeIf { it.body.size.toULong() == len } ?: FAILED
                    }
                }
                // A server that ignored the range: the whole blob, capped.
                200 -> read(response, maxBytes)
                else -> HttpAnswer(response.code.coerceIn(0, 0xFFFF).toUShort(), ByteArray(0))
            }
        } ?: FAILED
    }

    private fun read(response: Response, maxBytes: ULong): HttpAnswer {
        val status = response.code.coerceIn(0, 0xFFFF).toUShort()
        if (!response.isSuccessful) return HttpAnswer(status, ByteArray(0))
        val cap = maxBytes.coerceAtMost(Long.MAX_VALUE.toULong() - 1u).toLong()
        val declared = response.body.contentLength()
        if (declared > cap) return FAILED
        val source = response.body.source()
        val out = Buffer()
        // One byte past the cap tells a body that is too long from one that fits.
        while (out.size <= cap) {
            if (source.read(out, minOf(CHUNK, cap + 1 - out.size)) == -1L) break
        }
        return if (out.size > cap) FAILED else HttpAnswer(status, out.readByteArray())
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
        const val CHUNK = 64L * 1024
    }
}
