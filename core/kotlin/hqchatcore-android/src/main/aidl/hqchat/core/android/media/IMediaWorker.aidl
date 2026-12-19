// The isolated media worker's one call. The bytes go through pipes, not the
// Binder transaction, which holds about 1 MB: the app writes the encoded
// request to `request` and closes it; the worker writes its encoded answer
// to `answer` and closes it. One call per worker process.
package hqchat.core.android.media;

oneway interface IMediaWorker {
    void run(in ParcelFileDescriptor request, in ParcelFileDescriptor answer);
}
