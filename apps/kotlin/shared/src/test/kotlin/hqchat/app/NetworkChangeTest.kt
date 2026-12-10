// The rule that decides whether a network update drops a live broker link
// (ReachabilityTests.swift): Android reports capability, DNS and link-property
// changes as callbacks too, so reconnecting on each would tear down healthy
// links, while never reconnecting strands a socket on a stale address.

package hqchat.app

import hqchat.app.NetworkChange.Interface
import hqchat.app.NetworkChange.Snapshot
import kotlin.test.Test
import kotlin.test.assertEquals

class NetworkChangeTest {
    private val wifi = Snapshot(online = true, primary = Interface.WIFI)
    private val cell = Snapshot(online = true, primary = Interface.CELLULAR)
    private val wired = Snapshot(online = true, primary = Interface.WIRED)
    private val offline = Snapshot(online = false, primary = null)

    @Test
    fun theFirstReportIsNotAChange() = assertEquals(NetworkChange.NONE, NetworkChange.classify(null, wifi))

    @Test
    fun theSameInterfaceAgainIsNotAChange() = assertEquals(NetworkChange.NONE, NetworkChange.classify(wifi, wifi))

    @Test
    fun movingBetweenInterfacesIsAnInterfaceChange() {
        assertEquals(NetworkChange.INTERFACE_CHANGED, NetworkChange.classify(wifi, cell))
        assertEquals(NetworkChange.INTERFACE_CHANGED, NetworkChange.classify(cell, wifi))
        assertEquals(NetworkChange.INTERFACE_CHANGED, NetworkChange.classify(wifi, wired))
    }

    @Test
    fun losingAndRegainingThePath() {
        assertEquals(NetworkChange.WENT_OFFLINE, NetworkChange.classify(wifi, offline))
        assertEquals(NetworkChange.BECAME_ONLINE, NetworkChange.classify(offline, cell))
        assertEquals(NetworkChange.NONE, NetworkChange.classify(offline, offline))
    }

    @Test
    fun theEnginesNetworkKeyNamesTheInterfaceAndCost() {
        assertEquals("wifi", wifi.key)
        assertEquals("cellular", cell.key)
        assertEquals("offline", offline.key)
    }
}
