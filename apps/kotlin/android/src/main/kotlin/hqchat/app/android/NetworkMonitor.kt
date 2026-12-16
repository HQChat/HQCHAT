package hqchat.app.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import hqchat.app.NetworkChange
import hqchat.core.NetworkInfo

/**
 * The default network as the engine needs it (the Apple app's Reachability):
 * reports [onChange] only for a path lost, regained or moved to another
 * interface ([NetworkChange.classify]), with the engine's [NetworkInfo].
 */
class NetworkMonitor(
    context: Context,
    private val onChange: (NetworkChange, NetworkInfo) -> Unit,
) : AutoCloseable {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private var last: NetworkChange.Snapshot? = null

    private val callback =
        object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = report(caps)

            override fun onLost(network: Network) = report(null)
        }

    init {
        connectivity.registerDefaultNetworkCallback(callback)
    }

    /** The network now, for the engine's start. */
    fun current(): NetworkInfo = info(connectivity.getNetworkCapabilities(connectivity.activeNetwork))

    @Synchronized
    private fun report(caps: NetworkCapabilities?) {
        val snapshot = snapshot(caps)
        val change = NetworkChange.classify(last, snapshot)
        last = snapshot
        if (change != NetworkChange.NONE) onChange(change, info(caps))
    }

    override fun close() = connectivity.unregisterNetworkCallback(callback)

    companion object {
        fun snapshot(caps: NetworkCapabilities?): NetworkChange.Snapshot {
            val online = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            val primary =
                when {
                    caps == null || !online -> null
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> NetworkChange.Interface.WIFI
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> NetworkChange.Interface.CELLULAR
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> NetworkChange.Interface.WIRED
                    else -> NetworkChange.Interface.OTHER
                }
            return NetworkChange.Snapshot(online, primary)
        }

        /** Metered networks are expensive: the engine keeps its traffic down on them. */
        fun info(caps: NetworkCapabilities?): NetworkInfo =
            NetworkInfo(
                key = snapshot(caps).key,
                expensive = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true,
            )
    }
}
