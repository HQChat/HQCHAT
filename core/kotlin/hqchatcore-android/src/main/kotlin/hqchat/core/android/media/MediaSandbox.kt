// Runs media jobs in MediaWorkerService, each in a new isolated process,
// and checks every answer in the core before returning it. The app decodes
// media from other people only through here, and only once selfTest() has
// passed on this device.

package hqchat.core.android.media

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.RemoteException
import hqchat.core.MediaException
import hqchat.core.MediaJob
import hqchat.core.MediaLimits
import hqchat.core.MediaOutput
import hqchat.core.mediaAcceptIsolated
import hqchat.core.mediaAnswerCap
import hqchat.core.mediaDefaultLimits
import hqchat.core.mediaRequest
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

class MediaSandbox(context: Context, private val limits: MediaLimits = mediaDefaultLimits()) {
    private val context = context.applicationContext

    /** A worker starts isolated and echoes. Throws [MediaException] if not. Blocks. */
    fun selfTest() {
        val probe = "hqchat media sandbox self-test".toByteArray()
        if (run(MediaJob.SELF_TEST, probe) !is MediaOutput.Bytes) throw MediaException.Worker()
    }

    /**
     * Runs [job] on [input] in a new isolated worker, within the wall-clock
     * limit. Throws [MediaException]: [MediaException.Timeout] past the
     * deadline, [MediaException.Worker] for a worker that could not start,
     * died or answered wrongly, and the file's own reason otherwise. Blocks:
     * call it off the main thread.
     */
    fun run(job: MediaJob, input: ByteArray): MediaOutput {
        val request = mediaRequest(job, input, limits)
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(limits.wallSeconds.toLong())
        val connection = Connection()
        val intent = Intent(context, MediaWorkerService::class.java)
        // A new instance name is a new process: nothing from an earlier job
        // is left in the worker. Letters, digits and underscores only.
        val instance = "job_" + UUID.randomUUID().toString().replace("-", "")
        if (!context.bindIsolatedService(intent, Context.BIND_AUTO_CREATE, instance, callbacks, connection)) {
            context.unbindService(connection)
            throw MediaException.Worker()
        }
        try {
            val worker = connection.worker.await(deadline)
            val answer = exchange(worker, request, deadline)
            return mediaAcceptIsolated(job, input, answer, limits)
        } finally {
            // Unbound, the isolated process has no service left and the
            // system kills it ("isolated not needed"): also how a worker past
            // its deadline is stopped. Its CPU cap stops one that spins
            // before then.
            context.unbindService(connection)
        }
    }

    private fun exchange(worker: IMediaWorker, request: ByteArray, deadline: Long): ByteArray {
        val (requestRead, requestWrite) = ParcelFileDescriptor.createPipe()
        val (answerRead, answerWrite) = ParcelFileDescriptor.createPipe()
        try {
            worker.run(requestRead, answerWrite)
        } catch (e: RemoteException) {
            listOf(requestWrite, answerRead).forEach { it.close() }
            throw MediaException.Worker()
        } finally {
            // The worker holds its own copies now.
            requestRead.close()
            answerWrite.close()
        }
        val requestOut = ParcelFileDescriptor.AutoCloseOutputStream(requestWrite)
        val answerIn = ParcelFileDescriptor.AutoCloseInputStream(answerRead)
        // Both directions on their own threads: a worker that stops reading
        // or never answers cannot hold the app past the deadline.
        val writing =
            CompletableFuture.runAsync({
                // A worker that stops early closes the pipe; its answer says why.
                runCatching { requestOut.use { it.write(request) } }
            }, pipes)
        val reading =
            CompletableFuture.supplyAsync({
                answerIn.use { readAtMost(it, mediaAnswerCap(limits)) }
            }, pipes)
        return try {
            reading.await(deadline)
        } finally {
            // Past the deadline the threads may still be blocked on the
            // pipes: closing the streams wakes them, so none outlives the job.
            writing.cancel(true)
            runCatching { requestOut.close() }
            runCatching { answerIn.close() }
        }
    }

    private class Connection : ServiceConnection {
        val worker = CompletableFuture<IMediaWorker>()

        override fun onServiceConnected(name: ComponentName, service: IBinder) {
            worker.complete(IMediaWorker.Stub.asInterface(service))
        }

        // Before an answer, the worker is gone: the read sees the pipe close.
        override fun onServiceDisconnected(name: ComponentName) {}

        override fun onBindingDied(name: ComponentName) {
            worker.completeExceptionally(MediaException.Worker())
        }

        override fun onNullBinding(name: ComponentName) {
            worker.completeExceptionally(MediaException.Worker())
        }
    }

    private companion object {
        /** Where the system delivers connection callbacks; never blocked. */
        val callbacks = Executors.newSingleThreadExecutor()

        /** The threads that write requests and read answers. */
        val pipes = Executors.newCachedThreadPool()
    }
}

/** Waits until [deadline] (System.nanoTime) for the result. */
private fun <T> CompletableFuture<T>.await(deadline: Long): T =
    try {
        get(maxOf(0, deadline - System.nanoTime()), TimeUnit.NANOSECONDS)
    } catch (e: TimeoutException) {
        throw MediaException.Timeout()
    } catch (e: ExecutionException) {
        throw (e.cause as? MediaException) ?: MediaException.Worker()
    }

/**
 * Reads [stream] to its end, or to [cap] bytes, whichever comes first. A
 * caller reading [cap] bytes knows the stream was at least that long.
 */
internal fun readAtMost(stream: InputStream, cap: ULong): ByteArray {
    val out = ByteArrayOutputStream()
    val chunk = ByteArray(64 * 1024)
    var left = cap
    while (left > 0u) {
        val n = stream.read(chunk, 0, minOf(left, chunk.size.toULong()).toInt())
        if (n < 0) break
        out.write(chunk, 0, n)
        left -= n.toULong()
    }
    return out.toByteArray()
}
