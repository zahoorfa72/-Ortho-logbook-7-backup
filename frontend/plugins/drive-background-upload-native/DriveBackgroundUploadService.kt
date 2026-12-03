package __PACKAGE__

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.content.pm.ServiceInfo
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject

class DriveBackgroundUploadService : Service() {
  companion object {
    const val ACTION_START = "ortho.drive.upload.START"
    const val ACTION_DOWNLOAD = "ortho.drive.download.START"
    const val EXTRA_TASK_ID = "taskId"
    const val EXTRA_URL = "url"
    const val EXTRA_TOKEN = "token"
    const val EXTRA_FILE_URI = "fileUri"
    const val EXTRA_TOTAL_BYTES = "totalBytes"
    const val PREFS = "ortho_drive_background_upload"
    private const val CHANNEL = "ortho_drive_backup_upload"
    private const val NOTIFICATION_ID = 4872
    private const val CHUNK_SIZE = 2 * 1024 * 1024
  }

  private lateinit var taskId: String
  private lateinit var uploadUrl: String
  private lateinit var token: String
  private lateinit var file: File
  private var total = 0L
  private val prefs by lazy { getSharedPreferences(PREFS, 0) }

  private fun encryptSessionValue(value: String): String {
    val keyStore = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val alias = "ortho_drive_upload_session_v1"
    var secretKey = keyStore.getKey(alias, null) as? javax.crypto.SecretKey
    if (secretKey == null) {
      val generator = javax.crypto.KeyGenerator.getInstance(
        android.security.keystore.KeyProperties.KEY_ALGORITHM_AES,
        "AndroidKeyStore",
      )
      generator.init(
        android.security.keystore.KeyGenParameterSpec.Builder(
          alias,
          android.security.keystore.KeyProperties.PURPOSE_ENCRYPT or android.security.keystore.KeyProperties.PURPOSE_DECRYPT,
        )
          .setBlockModes(android.security.keystore.KeyProperties.BLOCK_MODE_GCM)
          .setEncryptionPaddings(android.security.keystore.KeyProperties.ENCRYPTION_PADDING_NONE)
          .setRandomizedEncryptionRequired(true)
          .build(),
      )
      secretKey = generator.generateKey()
    }
    val cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, secretKey)
    val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
    return android.util.Base64.encodeToString(cipher.iv + encrypted, android.util.Base64.NO_WRAP)
  }

  private fun decryptSessionValue(value: String): String {
    val bytes = android.util.Base64.decode(value, android.util.Base64.NO_WRAP)
    if (bytes.size < 29) throw IllegalStateException("Saved Drive upload credentials are damaged.")
    val iv = bytes.copyOfRange(0, 12)
    val encrypted = bytes.copyOfRange(12, bytes.size)
    val keyStore = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val secretKey = keyStore.getKey("ortho_drive_upload_session_v1", null) as? javax.crypto.SecretKey
      ?: throw IllegalStateException("Saved Drive upload key is unavailable. Reconnect Google Drive and retry.")
    val cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(javax.crypto.Cipher.DECRYPT_MODE, secretKey, javax.crypto.spec.GCMParameterSpec(128, iv))
    return String(cipher.doFinal(encrypted), Charsets.UTF_8)
  }

  private fun saveEncryptedSession(key: String, value: String) {
    val encrypted = encryptSessionValue(value)
    if (!prefs.edit().putString(key, encrypted).commit()) {
      throw IllegalStateException("Could not securely save the Drive upload session.")
    }
  }

  private fun readEncryptedSession(key: String): String {
    val encrypted = prefs.getString(key, null) ?: return ""
    return try { decryptSessionValue(encrypted) } catch (error: Exception) {
      android.util.Log.e("OrthoDriveUpload", "Could not decrypt saved Drive upload session", error)
      ""
    }
  }

  private fun clearSession(taskId: String, activeKey: String) {
    prefs.edit()
      .remove(activeKey)
      .remove("$taskId.url")
      .remove("$taskId.token")
      .remove("$taskId.fileUri")
      .remove("$taskId.totalBytes")
      .apply()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val command = intent ?: run {
      val savedUpload = prefs.getString("activeUploadTaskId", null)
      val savedDownload = prefs.getString("activeDownloadTaskId", null)
      val savedTask = savedUpload ?: savedDownload
      if (savedTask.isNullOrBlank()) {
        stopSelf(startId)
        return START_NOT_STICKY
      }
      val isUpload = !savedUpload.isNullOrBlank()
      Intent(this, DriveBackgroundUploadService::class.java).apply {
        action = if (isUpload) ACTION_START else ACTION_DOWNLOAD
        putExtra(EXTRA_TASK_ID, savedTask)
        putExtra(EXTRA_URL, readEncryptedSession("$savedTask.url"))
        putExtra(EXTRA_TOKEN, readEncryptedSession("$savedTask.token"))
        putExtra(EXTRA_FILE_URI, readEncryptedSession("$savedTask.fileUri").ifBlank { prefs.getString("$savedTask.fileUri", "") ?: "" })
        if (isUpload) putExtra(EXTRA_TOTAL_BYTES, prefs.getLong("$savedTask.totalBytes", 0L))
      }
    }
    if (command.action != ACTION_START && command.action != ACTION_DOWNLOAD) {
      stopSelf(startId)
      return START_NOT_STICKY
    }
    taskId = command.getStringExtra(EXTRA_TASK_ID) ?: run { stopSelf(startId); return START_NOT_STICKY }
    if (command.action == ACTION_DOWNLOAD) {
      startBackgroundDownload(command, startId)
      return START_STICKY
    }
    uploadUrl = command.getStringExtra(EXTRA_URL)?.takeIf { it.isNotBlank() } ?: run { fail("Missing or unreadable Drive upload session URL. Reconnect Google Drive and retry."); stopSelf(startId); return START_NOT_STICKY }
    token = command.getStringExtra(EXTRA_TOKEN)?.takeIf { it.isNotBlank() } ?: run { fail("Missing or unreadable Google access token. Reconnect Google Drive and retry."); stopSelf(startId); return START_NOT_STICKY }
    ensureChannel()
    val uploadNotification = notification(0, "Starting Google Drive backup…")
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(NOTIFICATION_ID, uploadNotification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      startForeground(NOTIFICATION_ID, uploadNotification)
    }
    val uri = Uri.parse(command.getStringExtra(EXTRA_FILE_URI) ?: "")
    file = File(uri.path ?: "")
    total = command.getLongExtra(EXTRA_TOTAL_BYTES, 0L)
    try {
      saveEncryptedSession("$taskId.url", uploadUrl)
      saveEncryptedSession("$taskId.token", token)
      saveEncryptedSession("$taskId.fileUri", uri.toString())
      if (!prefs.edit().putString("activeUploadTaskId", taskId).putLong("$taskId.totalBytes", total).commit()) {
        throw IllegalStateException("Could not save the active Drive upload task.")
      }
    } catch (error: Exception) {
      fail("Could not securely save the Drive upload session: " + (error.message ?: "unknown error"))
      stopSelf(startId)
      return START_NOT_STICKY
    }
    // Prefer the on-disk size. JS may pass a slightly stale total while the
    // staged file is still being finalized; never fail solely on a mismatch
    // when a real backup file exists.
    if (!file.isFile) {
      fail("Backup file is missing or its size changed before upload.")
      stopSelf(startId)
      return START_NOT_STICKY
    }
    val actualBytes = file.length()
    if (actualBytes <= 0L) {
      fail("Backup file is missing or its size changed before upload.")
      stopSelf(startId)
      return START_NOT_STICKY
    }
    if (total <= 0L || total != actualBytes) {
      android.util.Log.w("OrthoDriveUpload", "Upload total adjusted from " + total + " to on-disk size " + actualBytes)
      total = actualBytes
      prefs.edit().putLong("$taskId.totalBytes", total).apply()
    }
    prefs.edit().putString("$taskId.status", "running").putInt("$taskId.progress", 0)
      .putLong("$taskId.uploadedBytes", 0L).apply()
    Thread {
      try {
        val result = uploadResumable()
        prefs.edit().putString("$taskId.status", "completed")
          .putString("$taskId.result", result.toString())
          .putInt("$taskId.progress", 100).apply()
        updateNotification(100, "Google Drive backup complete")
      } catch (error: Exception) {
        fail(error.message ?: "Google Drive background upload failed.")
        updateNotification(prefs.getInt("$taskId.progress", 0), "Backup failed — open Ortho Logbook to retry")
      } finally {
        clearSession(taskId, "activeUploadTaskId")
        stopForeground(STOP_FOREGROUND_DETACH)
        stopSelf()
      }
    }.start()
    return START_STICKY
  }

  private fun startBackgroundDownload(intent: Intent, startId: Int) {
    uploadUrl = intent.getStringExtra(EXTRA_URL)?.takeIf { it.isNotBlank() } ?: run { fail("Missing or unreadable Google Drive download URL. Reconnect Google Drive and retry."); stopSelf(startId); return }
    token = intent.getStringExtra(EXTRA_TOKEN)?.takeIf { it.isNotBlank() } ?: run { fail("Missing or unreadable Google access token. Reconnect Google Drive and retry."); stopSelf(startId); return }
    ensureChannel()
    val downloadNotification = notification(0, "Downloading Ortho Logbook backup…")
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(NOTIFICATION_ID, downloadNotification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      startForeground(NOTIFICATION_ID, downloadNotification)
    }
    val uri = Uri.parse(intent.getStringExtra(EXTRA_FILE_URI) ?: "")
    file = File(uri.path ?: "")
    file.parentFile?.mkdirs()
    try {
      saveEncryptedSession("$taskId.url", uploadUrl)
      saveEncryptedSession("$taskId.token", token)
      saveEncryptedSession("$taskId.fileUri", uri.toString())
      if (!prefs.edit().putString("activeDownloadTaskId", taskId).putString("$taskId.status", "running").commit()) {
        throw IllegalStateException("Could not save the active Drive download task.")
      }
    } catch (error: Exception) {
      fail("Could not securely save the Drive download session: " + (error.message ?: "unknown error"))
      stopSelf(startId)
      return
    }
    Thread {
      try {
        downloadToFile()
        prefs.edit().putString("$taskId.status", "completed").putInt("$taskId.progress", 100).apply()
        updateNotification(100, "Ortho Logbook backup downloaded")
      } catch (error: Exception) {
        fail(error.message ?: "Google Drive background download failed.")
        updateNotification(prefs.getInt("$taskId.progress", 0), "Download failed — open Ortho Logbook to retry")
      } finally {
        clearSession(taskId, "activeDownloadTaskId")
        stopForeground(STOP_FOREGROUND_DETACH)
        stopSelf()
      }
    }.start()
  }

  private fun downloadToFile() {
    var failures = 0
    var lastError: Exception? = null
    while (failures < 6) {
      prefs.edit().putString("$taskId.status", "running").putInt("$taskId.retryCount", failures).apply();
      val existingBytes = if (file.isFile) file.length().coerceAtLeast(0L) else 0L
      val connection = URL(uploadUrl).openConnection() as HttpURLConnection
      try {
        connection.requestMethod = "GET"
        connection.connectTimeout = 20000
        connection.readTimeout = 45000
        connection.setRequestProperty("Authorization", "Bearer " + token)
        if (existingBytes > 0L) connection.setRequestProperty("Range", "bytes=" + existingBytes + "-")
        val code = connection.responseCode
        if (code == 401 || code == 403) {
          val detail = try { connection.errorStream?.bufferedReader()?.use { it.readText() } ?: "" } catch (_: Exception) { "" }
          throw IllegalStateException("Google Drive authorization failed (HTTP " + code + "). Reconnect Google Drive, then retry. " + detail.take(160))
        }
        if (code == 416 && existingBytes > 0L) {
          val contentRange = connection.getHeaderField("Content-Range") ?: ""
          val unsatisfied = Regex("bytes\\s+\\*/(\\d+)", RegexOption.IGNORE_CASE).find(contentRange)
          val expected = unsatisfied?.groupValues?.get(1)?.toLongOrNull() ?: 0L
          if (expected > 0L && file.length() == expected) {
            prefs.edit().putLong("$taskId.uploadedBytes", file.length()).putLong("$taskId.totalBytes", expected).apply()
            return
          }
          file.delete()
          throw IllegalStateException("Google Drive could not resume this partial file; restarting safely from byte zero.")
        }
        if (code !in 200..299) {
          val detail = try { connection.errorStream?.bufferedReader()?.use { it.readText() } ?: "" } catch (_: Exception) { "" }
          throw IllegalStateException("Google Drive download failed (HTTP " + code + "): " + detail.take(240))
        }
        val append = code == 206 && existingBytes > 0L
        val rangeHeader = connection.getHeaderField("Content-Range") ?: ""
        val rangeMatch = Regex("bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)", RegexOption.IGNORE_CASE).find(rangeHeader)
        if (append && rangeMatch != null && rangeMatch.groupValues[1].toLong() != existingBytes) {
          file.delete()
          throw IllegalStateException("Google Drive resumed at an unexpected byte offset; restarting from byte zero.")
        }
        val writeAppend = append && (rangeMatch == null || rangeMatch.groupValues[1].toLong() == existingBytes)
        if (existingBytes > 0L && code == 206 && !writeAppend) {
          file.delete()
          throw IllegalStateException("Google Drive returned an invalid resume offset; restarting safely from byte zero.")
        }
        val rangeTotal = if (rangeMatch != null && rangeMatch.groupValues[3] != "*") rangeMatch.groupValues[3].toLongOrNull() ?: 0L else 0L
        val contentLength = connection.contentLengthLong.coerceAtLeast(0L)
        val totalBytes = if (rangeTotal > 0L) rangeTotal else if (writeAppend) existingBytes + contentLength else contentLength
        prefs.edit().putLong("$taskId.totalBytes", totalBytes).apply()
        var received = if (writeAppend) existingBytes else 0L
        connection.inputStream.buffered().use { input ->
          FileOutputStream(file, writeAppend).buffered().use { output ->
            val buffer = ByteArray(128 * 1024)
            while (true) {
              val count = input.read(buffer)
              if (count < 0) break
              output.write(buffer, 0, count)
              received += count
              val percent = if (totalBytes > 0L) ((received * 100L) / totalBytes).toInt().coerceIn(0, 99) else 0
              prefs.edit().putInt("$taskId.progress", percent).putLong("$taskId.uploadedBytes", received).apply()
              val message = if (totalBytes > 0L) "Downloading backup… " + String.format(java.util.Locale.US, "%.1f", received.toDouble() * 100.0 / totalBytes.toDouble()) + "%"
                else "Downloading backup… " + String.format(java.util.Locale.US, "%.1f", received.toDouble() / 1048576.0) + " MB"
              updateNotification(percent, message)
            }
            output.flush()
          }
        }
        if (!file.isFile || file.length() == 0L || (totalBytes > 0L && file.length() != totalBytes)) {
          throw IllegalStateException("Downloaded backup is incomplete (" + file.length() + " of " + totalBytes + " bytes); resuming automatically.")
        }
        prefs.edit().putLong("$taskId.uploadedBytes", file.length()).putLong("$taskId.totalBytes", totalBytes).apply()
        return
      } catch (error: Exception) {
        lastError = error
        val message = error.message ?: ""
        if (message.contains("authorization failed") || message.contains("HTTP 401") || message.contains("HTTP 403")) throw error
        failures += 1
        prefs.edit().putString("$taskId.status", "retrying")
          .putInt("$taskId.retryCount", failures)
          .putString("$taskId.lastError", message.take(240)).apply()
        if (failures >= 6) break
        val delay = minOf(2000L * (1L shl (failures - 1).coerceIn(0, 4)), 30000L)
        updateNotification(prefs.getInt("$taskId.progress", 0), "Connection interrupted; retrying backup download (" + failures + "/6)…")
        try { Thread.sleep(delay) } catch (_: InterruptedException) { Thread.currentThread().interrupt(); throw IllegalStateException("Background backup download was interrupted.") }
      } finally {
        connection.disconnect()
      }
    }
    throw IllegalStateException("Google Drive download stopped after 6 connection attempts: " + (lastError?.message ?: "network unavailable") + ". Your partial file is kept; retry when the connection is stable.")
  }

  private fun uploadResumable(): JSONObject {
    var offset = 0L
    var failures = 0
    var stalls = 0
    var finalResult = JSONObject()
    val initialStatus = queryOffset()
    if (initialStatus.first) {
      finalResult = initialStatus.second
      offset = total
    } else {
      offset = initialStatus.third.coerceIn(0L, total)
    }
    if (offset > 0L) {
      prefs.edit().putLong("$taskId.uploadedBytes", offset)
        .putInt("$taskId.progress", ((offset * 100L) / total.coerceAtLeast(1L)).toInt().coerceIn(0, 99)).apply()
      updateNotification(prefs.getInt("$taskId.progress", 0), "Resuming Google Drive backup…")
    }
    RandomAccessFile(file, "r").use { raf ->
      val buffer = ByteArray(CHUNK_SIZE)
      while (offset < total) {
        val remaining = (total - offset).toInt().coerceAtMost(CHUNK_SIZE)
        raf.seek(offset)
        val read = raf.read(buffer, 0, remaining)
        if (read <= 0) break
        val connection = URL(uploadUrl).openConnection() as HttpURLConnection
        try {
          connection.doOutput = true
          connection.requestMethod = "PUT"
          connection.connectTimeout = 20000
          connection.readTimeout = 60000
          connection.setRequestProperty("Authorization", "Bearer " + token)
          connection.setRequestProperty("Content-Length", read.toString())
          connection.setRequestProperty("Content-Range", "bytes " + offset + "-" + (offset + read - 1) + "/" + total)
          connection.outputStream.use { it.write(buffer, 0, read) }
          val code = connection.responseCode
          if (code == 401 || code == 403) throw IllegalStateException("Google Drive authorization failed (HTTP " + code + "). Reconnect Google Drive, then retry.")
          if (code == 308) {
            val range = connection.getHeaderField("Range") ?: ""
            val match = Regex("bytes=0-(\\d+)").find(range)
            offset = if (match != null) match.groupValues[1].toLong() + 1 else offset + read
            failures = 0
            stalls = 0
          } else if (code in 200..299) {
            val body = connection.inputStream.bufferedReader().use { it.readText() }
            finalResult = try { JSONObject(body) } catch (_: Exception) { JSONObject().put("id", "") }
            offset = total
            failures = 0
            stalls = 0
          } else {
            val detail = try { connection.errorStream?.bufferedReader()?.use { it.readText() } ?: "" } catch (_: Exception) { "" }
            throw IllegalStateException("Google Drive upload chunk failed (HTTP " + code + "): " + detail.take(240))
          }
          val percent = ((offset * 100L) / total.coerceAtLeast(1L)).toInt().coerceIn(0, 99)
          prefs.edit().putLong("$taskId.uploadedBytes", offset).putInt("$taskId.progress", percent).apply()
          updateNotification(percent, "Uploading backup… " + percent + "%")
        } catch (error: Exception) {
          failures += 1
          stalls += 1
          if (failures >= 8) throw error
          val status = queryOffset()
          if (status.first) {
            finalResult = status.second
            offset = total
            break
          }
          offset = status.third.coerceIn(0L, total)
          try { Thread.sleep(minOf(2000L * failures, 20000L)) } catch (_: InterruptedException) { Thread.currentThread().interrupt(); throw error }
        } finally {
          connection.disconnect()
        }
      }
    }
    if (offset < total) throw IllegalStateException("Google Drive upload stopped early (" + offset + " of " + total + " bytes).")
    return finalResult
  }

  private fun queryOffset(): Triple<Boolean, JSONObject, Long> {
    val connection = URL(uploadUrl).openConnection() as HttpURLConnection
    try {
      connection.requestMethod = "PUT"
      connection.doOutput = true
      connection.connectTimeout = 15000
      connection.readTimeout = 15000
      connection.setRequestProperty("Authorization", "Bearer " + token)
      connection.setRequestProperty("Content-Length", "0")
      connection.setRequestProperty("Content-Range", "bytes */" + total)
      connection.outputStream.use { }
      val code = connection.responseCode
      if (code in 200..299) {
        val body = connection.inputStream.bufferedReader().use { it.readText() }
        val json = try { JSONObject(body) } catch (_: Exception) { JSONObject() }
        return Triple(true, json, total)
      }
      if (code == 308) {
        val range = connection.getHeaderField("Range") ?: ""
        val match = Regex("bytes=0-(\\d+)").find(range)
        val next = if (match != null) match.groupValues[1].toLong() + 1 else 0L
        return Triple(false, JSONObject(), next.coerceIn(0L, total))
      }
      return Triple(false, JSONObject(), 0L)
    } catch (_: Exception) {
      return Triple(false, JSONObject(), 0L)
    } finally {
      connection.disconnect()
    }
  }

  private fun fail(message: String) {
    prefs.edit().putString("$taskId.status", "failed").putString("$taskId.lastError", message.take(400)).apply()
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    val channel = NotificationChannel(CHANNEL, "Ortho Logbook Drive backup", NotificationManager.IMPORTANCE_LOW)
    channel.description = "Shows Google Drive backup upload progress"
    manager.createNotificationChannel(channel)
  }

  private fun notification(progress: Int, text: String): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setContentTitle("Ortho Logbook")
      .setContentText(text)
      .setSmallIcon(android.R.drawable.stat_sys_upload)
      .setOnlyAlertOnce(true)
      .setOngoing(progress < 100)
      .setProgress(100, progress.coerceIn(0, 100), progress <= 0)
      .build()
  }

  private fun updateNotification(progress: Int, text: String) {
    val manager = getSystemService(NotificationManager::class.java) ?: return
    manager.notify(NOTIFICATION_ID, notification(progress, text))
  }
}
