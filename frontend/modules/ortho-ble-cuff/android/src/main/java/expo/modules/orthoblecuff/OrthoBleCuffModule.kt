package expo.modules.orthoblecuff

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.UUID

// Bluetooth BP cuff (standard Blood Pressure Service 0x1810, measurement
// characteristic 0x2A35). Nothing runs at startup: scan starts only when
// JS calls start() after the doctor taps Bluetooth cuff connect.
@SuppressLint("MissingPermission")
class OrthoBleCuffModule : Module() {
  private val handler = Handler(Looper.getMainLooper())
  private var gatt: BluetoothGatt? = null
  private var scanning = false

  private val bpService: UUID = UUID.fromString("00001810-0000-1000-8000-00805f9b34fb")
  private val bpMeasurement: UUID = UUID.fromString("00002a35-0000-1000-8000-00805f9b34fb")
  private val cccd: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

  private val scanCallback = object : ScanCallback() {
    override fun onScanResult(callbackType: Int, result: ScanResult) {
      stopScan()
      connect(result.device)
    }
    override fun onScanFailed(errorCode: Int) {
      scanning = false
      sendEvent("error", mapOf<String, Any>("message" to "Bluetooth scan failed. Turn Bluetooth on, allow permission, repeat."))
    }
  }

  private val gattCallback = object : BluetoothGattCallback() {
    override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
      if (newState == BluetoothProfile.STATE_CONNECTED) {
        sendEvent("status", mapOf<String, Any>("message" to "Cuff connected. Measure BP on cuff; result will show here."))
        g.discoverServices()
      } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
        sendEvent("status", mapOf<String, Any>("message" to "Bluetooth cuff disconnected."))
      }
    }
    override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
      val ch = g.getService(bpService)?.getCharacteristic(bpMeasurement)
      if (ch == null) {
        sendEvent("error", mapOf<String, Any>("message" to "This cuff does not expose standard BP service. Use manual cuff entry."))
        return
      }
      g.setCharacteristicNotification(ch, true)
      val descriptor = ch.getDescriptor(cccd)
      if (descriptor != null) {
        if (Build.VERSION.SDK_INT >= 33) {
          g.writeDescriptor(descriptor, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
        } else {
          @Suppress("DEPRECATION")
          descriptor.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
          @Suppress("DEPRECATION")
          g.writeDescriptor(descriptor)
        }
      }
    }
    @Deprecated("Deprecated in Java")
    override fun onCharacteristicChanged(g: BluetoothGatt, ch: BluetoothGattCharacteristic) {
      @Suppress("DEPRECATION")
      emitMeasurement(ch.value)
    }
    override fun onCharacteristicChanged(g: BluetoothGatt, ch: BluetoothGattCharacteristic, value: ByteArray) {
      emitMeasurement(value)
    }
  }

  private fun emitMeasurement(bytes: ByteArray?) {
    if (bytes == null || bytes.isEmpty()) return
    sendEvent("measurement", mapOf<String, Any>("bytes" to bytes.map { it.toInt() and 0xFF }))
  }

  private fun adapter(): BluetoothAdapter? {
    val ctx = appContext.reactContext ?: return null
    val manager = ctx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    return manager?.adapter
  }

  private fun stopScan() {
    if (!scanning) return
    scanning = false
    try { adapter()?.bluetoothLeScanner?.stopScan(scanCallback) } catch (_: Exception) {}
  }

  private fun connect(device: BluetoothDevice) {
    val ctx = appContext.reactContext ?: return
    try { gatt?.close() } catch (_: Exception) {}
    gatt = device.connectGatt(ctx, false, gattCallback)
  }

  override fun definition() = ModuleDefinition {
    Name("OrthoBleCuff")
    Events("status", "measurement", "error")

    Function("start") {
      val adapter = adapter()
      if (adapter == null || !adapter.isEnabled) {
        sendEvent("error", mapOf<String, Any>("message" to "Bluetooth is off. Turn Bluetooth on, then connect cuff."))
        return@Function null
      }
      val scanner = adapter.bluetoothLeScanner
      if (scanner == null) {
        sendEvent("error", mapOf<String, Any>("message" to "Bluetooth not available on this phone. Use manual cuff entry."))
        return@Function null
      }
      sendEvent("status", mapOf<String, Any>("message" to "Searching Bluetooth cuff. Press Bluetooth/start on cuff."))
      val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(bpService)).build()
      val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
      scanning = true
      try {
        scanner.startScan(listOf(filter), settings, scanCallback)
      } catch (e: SecurityException) {
        scanning = false
        sendEvent("error", mapOf<String, Any>("message" to "Bluetooth permission denied. Allow Nearby devices permission, repeat."))
        return@Function null
      }
      handler.postDelayed({
        if (scanning) {
          stopScan()
          sendEvent("error", mapOf<String, Any>("message" to "Bluetooth cuff not found. Keep cuff in pairing mode close to phone. Not every cuff model is supported."))
        }
      }, 30000)
      Unit
    }

    Function("stop") {
      handler.removeCallbacksAndMessages(null)
      stopScan()
      try { gatt?.disconnect(); gatt?.close() } catch (_: Exception) {}
      gatt = null
    }

    OnDestroy {
      handler.removeCallbacksAndMessages(null)
      stopScan()
      try { gatt?.close() } catch (_: Exception) {}
      gatt = null
    }
  }
}
