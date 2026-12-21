// The media worker: an isolated service process (see AndroidManifest.xml)
// that answers one request with the core's decoder and nothing else. It
// holds no state between calls, and MediaSandbox binds a new instance, so a
// new process, for every job.

package hqchat.core.android.media

import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.Process
import hqchat.core.MediaException
import hqchat.core.mediaRequestCap
import hqchat.core.mediaWorkerConfine
import hqchat.core.mediaWorkerRespond

class MediaWorkerService : Service() {
    private val binder =
        object : IMediaWorker.Stub() {
            // A oneway call, on a Binder thread of this process only.
            override fun run(request: ParcelFileDescriptor, answer: ParcelFileDescriptor) {
                // The kernel kills a decoder that spins past the CPU cap. A
                // worker without the cap answers nothing, which the app takes
                // as a broken worker.
                try {
                    mediaWorkerConfine()
                } catch (_: MediaException) {
                    request.close()
                    answer.close()
                    return
                }
                val bytes =
                    ParcelFileDescriptor.AutoCloseInputStream(request).use {
                        readAtMost(it, mediaRequestCap())
                    }
                val out = mediaWorkerRespond(bytes, Process.isIsolated())
                // A host that gave up has closed its end: nothing to tell it.
                runCatching {
                    ParcelFileDescriptor.AutoCloseOutputStream(answer).use { it.write(out) }
                }
            }
        }

    override fun onBind(intent: Intent): IBinder = binder
}
