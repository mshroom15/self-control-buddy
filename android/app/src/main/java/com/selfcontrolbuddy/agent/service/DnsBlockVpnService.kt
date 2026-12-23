package com.selfcontrolbuddy.agent.service

import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.net.VpnService
import android.os.ParcelFileDescriptor
import androidx.core.app.NotificationCompat
import com.selfcontrolbuddy.agent.BuddyApp
import com.selfcontrolbuddy.agent.data.HistoryEvent
import com.selfcontrolbuddy.agent.data.Prefs
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Ultra-low-battery local DNS-only VPN.
 * Routes ONLY DNS queries destined for virtual DNS 10.255.255.1, so video/HTTP/gaming
 * traffic bypasses userspace completely. Returns NXDOMAIN immediately for blocked domains.
 */
class DnsBlockVpnService : VpnService() {

    private var vpnInterface: ParcelFileDescriptor? = null
    private var workerThread: Thread? = null
    private val running = AtomicBoolean(false)
    private lateinit var prefs: Prefs

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopVpn()
            stopSelf()
            return START_NOT_STICKY
        }

        startForeground(NOTIFICATION_ID, buildNotification())
        if (!running.getAndSet(true)) {
            startTunnel()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopVpn()
        super.onDestroy()
    }

    private fun startTunnel() {
        val builder = Builder()
            .setSession("Self-Control Buddy DNS")
            .addAddress(VPN_ADDR, 32)
            .addDnsServer(VIRTUAL_DNS)
            .addRoute(VIRTUAL_DNS, 32)
            .setBlocking(true)

        runCatching { builder.addDisallowedApplication(packageName) }

        vpnInterface = builder.establish() ?: run {
            running.set(false)
            prefs.vpnEnabled = false
            stopSelf()
            return
        }

        prefs.vpnEnabled = true
        val fd = vpnInterface!!.fileDescriptor

        workerThread = Thread({
            val input = FileInputStream(fd)
            val output = FileOutputStream(fd)
            val packet = ByteArray(32767)
            val upstreamAddr = InetAddress.getByName("1.1.1.1")

            while (running.get()) {
                val len = runCatching { input.read(packet) }.getOrElse { -1 }
                if (len <= 0) continue

                handleIpv4UdpPacket(packet, len, upstreamAddr, output)
            }
        }, "buddy-dns-vpn").apply { start() }
    }

    private fun handleIpv4UdpPacket(
        packet: ByteArray,
        length: Int,
        upstreamAddr: InetAddress,
        output: FileOutputStream
    ) {
        if (length < 28) return
        val version = (packet[0].toInt() shr 4) and 0xF
        if (version != 4) return

        val ihl = (packet[0].toInt() and 0xF) * 4
        val protocol = packet[9].toInt() and 0xFF
        if (protocol != 17 || length < ihl + 8) return // UDP only

        val srcIp = packet.copyOfRange(12, 16)
        val dstIp = packet.copyOfRange(16, 20)
        val srcPort = ((packet[ihl].toInt() and 0xFF) shl 8) or (packet[ihl + 1].toInt() and 0xFF)
        val dstPort = ((packet[ihl + 2].toInt() and 0xFF) shl 8) or (packet[ihl + 3].toInt() and 0xFF)
        if (dstPort != 53) return

        val dnsOffset = ihl + 8
        val dnsLen = length - dnsOffset
        if (dnsLen < 12) return

        val dnsQuery = packet.copyOfRange(dnsOffset, length)
        val queriedDomain = parseDnsQueryName(dnsQuery)

        val dnsResponse: ByteArray = if (queriedDomain != null && prefs.isDomainBlocked(queriedDomain)) {
            prefs.queueHistoryEvent(
                HistoryEvent("block", queriedDomain, "Blocked via DNS VPN", blocked = true)
            )
            buildNxDomainResponse(dnsQuery)
        } else {
            forwardDnsQuery(dnsQuery, upstreamAddr) ?: return
        }

        val reply = buildIpv4UdpReply(dstIp, srcIp, dstPort, srcPort, dnsResponse)
        runCatching { synchronized(output) { output.write(reply) } }
    }

    private fun parseDnsQueryName(dns: ByteArray): String? {
        var idx = 12
        val labels = mutableListOf<String>()
        while (idx < dns.size) {
            val len = dns[idx].toInt() and 0xFF
            if (len == 0) break
            if (len > 63 || idx + 1 + len > dns.size) return null
            labels.add(String(dns, idx + 1, len, Charsets.US_ASCII))
            idx += 1 + len
        }
        return if (labels.isEmpty()) null else labels.joinToString(".").lowercase()
    }

    private fun buildNxDomainResponse(query: ByteArray): ByteArray {
        val resp = query.copyOf()
        // QR = 1 (response), RD preserved, RA = 1, RCODE = 3 (NXDOMAIN)
        resp[2] = (0x80 or (query[2].toInt() and 0x01)).toByte()
        resp[3] = 0x83.toByte()
        resp[6] = 0; resp[7] = 0 // ANCOUNT = 0
        resp[8] = 0; resp[9] = 0 // NSCOUNT = 0
        resp[10] = 0; resp[11] = 0 // ARCOUNT = 0
        return resp
    }

    private fun forwardDnsQuery(query: ByteArray, upstream: InetAddress): ByteArray? {
        return runCatching {
            DatagramSocket().use { socket ->
                protect(socket)
                socket.soTimeout = 2500
                socket.send(DatagramPacket(query, query.size, upstream, 53))
                val buf = ByteArray(1500)
                val recv = DatagramPacket(buf, buf.size)
                socket.receive(recv)
                buf.copyOf(recv.length)
            }
        }.getOrNull()
    }

    private fun buildIpv4UdpReply(
        srcIp: ByteArray,
        dstIp: ByteArray,
        srcPort: Int,
        dstPort: Int,
        payload: ByteArray
    ): ByteArray {
        val totalLen = 20 + 8 + payload.size
        val buf = ByteBuffer.allocate(totalLen)

        // IPv4 header
        buf.put(0x45.toByte())
        buf.put(0)
        buf.putShort(totalLen.toShort())
        buf.putShort(0)
        buf.putShort(0x4000.toShort()) // DF
        buf.put(64.toByte())
        buf.put(17.toByte()) // UDP
        buf.putShort(0) // checksum placeholder
        buf.put(srcIp)
        buf.put(dstIp)

        // UDP header
        buf.putShort(srcPort.toShort())
        buf.putShort(dstPort.toShort())
        buf.putShort((8 + payload.size).toShort())
        buf.putShort(0)
        buf.put(payload)

        val bytes = buf.array()
        val ipChecksum = calcIpChecksum(bytes, 0, 20)
        bytes[10] = ((ipChecksum shr 8) and 0xFF).toByte()
        bytes[11] = (ipChecksum and 0xFF).toByte()
        return bytes
    }

    private fun calcIpChecksum(data: ByteArray, offset: Int, len: Int): Int {
        var sum = 0
        var i = offset
        while (i < offset + len) {
            val word = ((data[i].toInt() and 0xFF) shl 8) or (data[i + 1].toInt() and 0xFF)
            sum += word
            i += 2
        }
        while ((sum shr 16) != 0) {
            sum = (sum and 0xFFFF) + (sum shr 16)
        }
        return sum.inv() and 0xFFFF
    }

    private fun stopVpn() {
        running.set(false)
        prefs.vpnEnabled = false
        runCatching { vpnInterface?.close() }
        vpnInterface = null
        workerThread?.interrupt()
        workerThread = null
    }

    private fun buildNotification(): Notification {
        return NotificationCompat.Builder(this, BuddyApp.CHANNEL_DNS)
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentTitle("DNS website guard active")
            .setContentText("Low-battery domain blocking enabled")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
    }

    companion object {
        const val ACTION_STOP = "com.selfcontrolbuddy.agent.STOP_VPN"
        private const val NOTIFICATION_ID = 2001
        private const val VPN_ADDR = "10.255.255.2"
        private const val VIRTUAL_DNS = "10.255.255.1"
    }
}
