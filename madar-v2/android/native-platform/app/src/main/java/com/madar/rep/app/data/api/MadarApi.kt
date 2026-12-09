package com.madar.rep.app.data.api

import com.madar.rep.app.core.MadarError
import com.madar.rep.app.core.MadarTime
import java.text.SimpleDateFormat
import java.util.Locale
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Interceptor
import com.madar.rep.app.BuildConfig

data class HttpResult(val status: Int, val body: String)

data class VisitSyncOutcome(
    val httpStatus: Int,
    val success: Boolean?,
    val status: String?,
    val message: String?,
    val retryAfterMs: Long?,
    val reasonCodes: List<String> = emptyList(),
    val visitUuid: String? = null,
)

@kotlinx.serialization.Serializable
data class VisitReviewStatusResponse(
    val success: Boolean = false,
    val visitUuid: String = "",
    val status: String = "",
    val reviewSource: String? = null,
    val reviewNote: String? = null,
    val reviewedAt: String? = null,
)

data class VisitPhotoFile(
    val phase: String,
    val file: File,
    val mimeType: String = "image/jpeg",
)

class MadarApi(
    serverUrl: String,
    private val client: OkHttpClient = defaultClient(),
) {
    private val baseUrl = normalizeServerUrl(serverUrl)
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

    fun login(
        username: String,
        password: String,
        deviceId: String? = null,
        deviceName: String? = null,
        appVersion: String? = null,
    ): HttpResult {
        val payload = json.encodeToString(
            LoginRequest.serializer(),
            LoginRequest(
                username = username.trim(),
                password = password,
                deviceId = deviceId,
                deviceName = deviceName,
                appVersion = appVersion,
            )
        )
        return execute(
            Request.Builder()
                .url("$baseUrl/api/rep/login")
                .header("x-madar-native-client", "android")
                .post(payload.toRequestBody(JSON_MEDIA))
                .build()
        )
    }

    fun refresh(deviceId: String, refreshToken: String): HttpResult {
        val payload = json.encodeToString(
            RefreshRequest.serializer(),
            RefreshRequest(deviceId = deviceId, refreshToken = refreshToken)
        )
        return execute(
            Request.Builder()
                .url("$baseUrl/api/rep/refresh")
                .header("x-madar-native-client", "android")
                .post(payload.toRequestBody(JSON_MEDIA))
                .build()
        )
    }

    fun getRoute(token: String, username: String): RouteResponse {
        val encoded = URLEncoder.encode(username, Charsets.UTF_8.name())
        val result = authorizedGet("/api/rep/today-route?username=$encoded", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, RouteResponse.serializer())
    }

    fun getVisitReviewStatus(token: String, visitUuid: String): VisitReviewStatusResponse {
        val encoded = URLEncoder.encode(visitUuid, Charsets.UTF_8.name())
        val result = authorizedGet("/api/rep/visits/$encoded/review-status", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, VisitReviewStatusResponse.serializer())
    }

    fun getApkStatus(token: String): ApkStatusResponse {
        val result = authorizedGet("/download/apk/status", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, ApkStatusResponse.serializer())
    }

    fun getAppVersion(): AppVersionResponse {
        val result = execute(Request.Builder().url("$baseUrl/api/app-version").get().build())
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, AppVersionResponse.serializer())
    }

    /** Streams the APK response into a sibling temporary file and atomically renames it. */
    fun downloadApk(token: String?, destination: File, onProgress: ((bytesRead: Long, totalBytes: Long) -> Unit)? = null): Long {
        val temporary = File(destination.parentFile, destination.name + ".part")
        val requestBuilder = Request.Builder()
            .url("$baseUrl/download/apk")
            .get()
        if (!token.isNullOrBlank()) {
            requestBuilder.header("Authorization", "Bearer $token")
        }
        val request = requestBuilder.build()
        try {
            destination.parentFile?.let { if (!it.exists() && !it.mkdirs()) throw IOException("Cannot create update directory") }
            temporary.delete()
            client.newCall(request).execute().use { response ->
                if (response.code !in 200..299) {
                    throw mapReadError(HttpResult(response.code, response.body?.string().orEmpty()))
                }
                val body = response.body ?: throw MadarError.Protocol("Empty APK response")
                val totalBytes = body.contentLength()
                val output = FileOutputStream(temporary)
                val buffer = ByteArray(131072) // 128KB buffer for high-throughput cellular/LAN streaming
                var bytesReadTotal = 0L
                var lastEmittedBytes = 0L
                var lastEmittedTime = 0L
                val minStepBytes = if (totalBytes > 0) (totalBytes * 0.05).toLong().coerceAtLeast(65536L) else 65536L

                body.byteStream().use { input ->
                    output.use { out ->
                        var read: Int
                        while (input.read(buffer).also { read = it } != -1) {
                            out.write(buffer, 0, read)
                            bytesReadTotal += read
                            val now = System.currentTimeMillis()
                            if (bytesReadTotal == totalBytes || (bytesReadTotal - lastEmittedBytes >= minStepBytes && now - lastEmittedTime >= 200L)) {
                                lastEmittedBytes = bytesReadTotal
                                lastEmittedTime = now
                                onProgress?.invoke(bytesReadTotal, totalBytes)
                            }
                        }
                        out.flush()
                    }
                }
                FileOutputStream(temporary, true).use { it.fd.sync() }
                if (temporary.length() <= 0L) throw MadarError.Protocol("Empty APK response")
                destination.delete()
                if (!temporary.renameTo(destination)) throw IOException("Could not finalize APK download")
                return destination.length()
            }
        } catch (error: MadarError) {
            temporary.delete()
            destination.delete()
            throw error
        } catch (error: IOException) {
            temporary.delete()
            destination.delete()
            throw MadarError.Network("APK download failed", error)
        } catch (error: Exception) {
            temporary.delete()
            destination.delete()
            throw error
        }
    }

    fun startWork(token: String, cardId: Long, visitUuid: String, location: ApiLocation): StartWorkResponse {
        val body = json.encodeToString(StartWorkRequest.serializer(), StartWorkRequest(visitUuid, location))
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/machines/$cardId/start-work")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status == 403) throw MadarError.AccountDisabled(errorText(result))
        if (result.status == 409) throw MadarError.Conflict(errorText(result))
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, StartWorkResponse.serializer())
    }

    fun stopWork(token: String, cardId: Long, visitUuid: String) {
        val body = json.encodeToString(StopWorkRequest.serializer(), StopWorkRequest(visitUuid))
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/machines/$cardId/stop-work")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status !in 200..299) throw mapReadError(result)
    }

    fun getFaultCatalog(token: String): FaultReasonsResponse {
        val result = authorizedGet("/api/rep/fault-reasons", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, FaultReasonsResponse.serializer())
    }

    fun getFaultReasons(token: String): List<FaultReason> = getFaultCatalog(token).reasons

    fun submitSupportReport(token: String, payloadJson: String, attachment: File? = null): RepSupportReport {
        val builder = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("report", payloadJson)
        if (attachment != null) {
            builder.addFormDataPart("attachment", attachment.name, attachment.asRequestBody("image/jpeg".toMediaType()))
        }
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/support/reports")
                .header("Authorization", "Bearer $token")
                .post(builder.build())
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status == 403) throw MadarError.AccountDisabled(errorText(result))
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, RepSupportReportEnvelope.serializer()).report
            ?: throw MadarError.Network("لم يُرجع الخادم البلاغ المحفوظ.")
    }

    fun submitAutomaticDiagnostic(token: String, diagnostic: AutomaticDiagnostic): String {
        val body = json.encodeToString(AutomaticDiagnostic.serializer(), diagnostic)
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/support/diagnostics")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA))
                .build()
        )
        when (result.status) {
            401 -> throw MadarError.SessionExpired()
            429 -> throw MadarError.Server("بلغ إرسال البلاغات التلقائية الحد المؤقت.")
            in 500..599 -> throw MadarError.Server("خدمة البلاغات التلقائية غير متاحة مؤقتًا.")
            in 200..299 -> {
                val response = runCatching { parse(result.body, AutomaticDiagnosticResponse.serializer()) }.getOrNull()
                val report = response?.report
                if (response?.success == true && report?.status == "received" &&
                    report.reportUuid.equals(diagnostic.reportUuid, ignoreCase = true)) return report.reportUuid
                throw MadarError.Network("لم يصل إقرار مطابق للبلاغ التلقائي.")
            }
            else -> throw MadarError.Validation("لم يقبل الخادم البلاغ التلقائي.")
        }
    }

    fun getLocationChangeRequests(token: String): List<LocationChangeRequestView> {
        val result = authorizedGet("/api/rep/location-change-requests", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, LocationChangeRequestsResponse.serializer()).requests
    }

    fun submitLocationChangeRequest(
        token: String,
        machineId: Long,
        payloadJson: String,
        evidence: File?,
    ): LocationChangeSubmitResponse {
        val builder = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("request", payloadJson)
        if (evidence != null) {
            builder.addFormDataPart("evidence", evidence.name, evidence.asRequestBody("image/jpeg".toMediaType()))
        }
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/machines/$machineId/location-change-requests")
                .header("Authorization", "Bearer $token")
                .post(builder.build())
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status == 403) throw MadarError.AccountDisabled(errorText(result))
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, LocationChangeSubmitResponse.serializer())
    }

    fun syncVisit(token: String, visit: VisitUpload, photos: List<VisitPhotoFile>): VisitSyncOutcome {
        val visitJson = json.encodeToString(VisitUpload.serializer(), visit)
        val builder = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("visit", visitJson)
        photos.forEach { photo ->
            val field = if (photo.phase == "before") "beforePhoto" else "afterPhoto"
            builder.addFormDataPart(
                field,
                photo.file.name,
                photo.file.asRequestBody(photo.mimeType.toMediaType())
            )
        }
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/sync-visit")
                .header("Authorization", "Bearer $token")
                .post(builder.build())
                .build()
        )
        val parsed = runCatching {
            json.decodeFromString(VisitSyncEnvelope.serializer(), result.body)
        }.getOrDefault(VisitSyncEnvelope())
        return VisitSyncOutcome(
            httpStatus = result.status,
            success = parsed.success,
            status = parsed.status,
            message = parsed.error ?: parsed.message,
            retryAfterMs = parsed.retryAfterMs,
            reasonCodes = parsed.reasonCodes,
            visitUuid = parsed.visitUuid,
        )
    }

    fun getTodayAttendance(token: String): AttendanceEnvelope {
        val result = authorizedGet("/api/rep/attendance/today", token)
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, AttendanceEnvelope.serializer())
    }

    fun clockIn(token: String, location: ApiLocation): AttendanceClockEnvelope {
        val body = json.encodeToString(
            AttendanceClockRequest.serializer(),
            AttendanceClockRequest(location = location, biometricVerified = true)
        )
        return clockRequest("/api/rep/attendance/clock-in", token, body)
    }

    fun clockOut(token: String, location: ApiLocation?): AttendanceClockEnvelope {
        val body = json.encodeToString(
            AttendanceClockRequest.serializer(),
            AttendanceClockRequest(location = location, biometricVerified = true)
        )
        return clockRequest("/api/rep/attendance/clock-out", token, body)
    }

    fun syncAttendance(token: String, action: AttendanceActionRequest): AttendanceEnvelope {
        val body = json.encodeToString(AttendanceActionRequest.serializer(), action)
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/attendance/sync")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status == 403) throw MadarError.AccountDisabled(errorText(result))
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, AttendanceEnvelope.serializer())
    }

    fun confirmMachineLocation(token: String, machineId: Long, payloadJson: String): MachineActionResponse {
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/machines/$machineId/confirm-location")
                .header("Authorization", "Bearer $token")
                .post(payloadJson.toRequestBody(JSON_MEDIA))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status in 200..299) return parse(result.body, MachineActionResponse.serializer())
        if (result.status == 403 || result.status == 409) {
            val parsed = runCatching { parse(result.body, MachineActionResponse.serializer()) }.getOrNull()
            throw MadarError.Conflict(parsed?.message ?: parsed?.error ?: errorText(result))
        }
        throw mapReadError(result)
    }

    fun submitMachineCorrection(
        token: String,
        machineId: Long,
        payloadJson: String,
        evidence: File?,
        evidenceMime: String?,
    ): MachineActionResponse {
        val builder = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("correction", null, payloadJson.toRequestBody(JSON_MEDIA))
        if (evidence != null) {
            builder.addFormDataPart(
                "evidence",
                evidence.name,
                evidence.asRequestBody((evidenceMime ?: "image/jpeg").toMediaType())
            )
        }
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/machines/$machineId/corrections")
                .header("Authorization", "Bearer $token")
                .post(builder.build())
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status in 200..299) return parse(result.body, MachineActionResponse.serializer())
        throw mapReadError(result)
    }

    fun getMapPacks(token: String): List<MapPack> {
        val result = authorizedGet("/api/rep/map/packs", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, MapPacksResponse.serializer()).packs
    }

    fun getMapPoints(token: String): List<ServerMapPoint> {
        val result = authorizedGet("/api/rep/map/points", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, ServerMapPointsResponse.serializer()).points
    }

    fun getMapManifest(token: String, packId: String): MapManifest? {
        val result = authorizedGet("/api/rep/map/packs/$packId/manifest", token)
        if (result.status == 404) return null
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, MapManifestResponse.serializer()).pack
    }

    /** Returns false for a legitimate out-of-coverage 204 response. */
    fun downloadTile(token: String, packId: String, z: Int, x: Int, y: Int, destination: File): Boolean {
        val request = Request.Builder()
            .url("$baseUrl/api/rep/map/tiles/$packId/$z/$x/$y")
            .header("Authorization", "Bearer $token")
            .get()
            .build()
        try {
            client.newCall(request).execute().use { response ->
                if (response.code == 204) return false
                if (response.code == 401) throw MadarError.SessionExpired()
                if (response.code !in 200..299) throw mapReadError(HttpResult(response.code, ""))
                val body = response.body ?: throw MadarError.Protocol("Empty tile response")
                if (body.contentLength() == 0L) throw MadarError.Protocol("Empty tile")
                destination.parentFile?.mkdirs()
                val temporary = File(destination.parentFile, destination.name + ".part")
                body.byteStream().use { input ->
                    temporary.outputStream().use { output -> input.copyTo(output) }
                }
                if (temporary.length() == 0L) {
                    temporary.delete()
                    throw MadarError.Protocol("Empty tile file")
                }
                if (!temporary.renameTo(destination)) {
                    temporary.copyTo(destination, overwrite = true)
                    temporary.delete()
                }
                return true
            }
        } catch (error: MadarError) {
            throw error
        } catch (error: IOException) {
            throw MadarError.Network("Tile download failed", error)
        }
    }

    /** Downloads one raster tile into memory; null means the server has no tile there. */
    fun downloadTileBytes(token: String, packId: String, z: Int, x: Int, y: Int): ByteArray? {
        val request = Request.Builder()
            .url("$baseUrl/api/rep/map/tiles/$packId/$z/$x/$y")
            .header("Authorization", "Bearer $token")
            .get()
            .build()
        try {
            client.newCall(request).execute().use { response ->
                if (response.code == 204) return null
                if (response.code == 401) throw MadarError.SessionExpired()
                if (response.code !in 200..299) throw mapReadError(HttpResult(response.code, ""))
                val body = response.body ?: throw MadarError.Protocol("Empty tile response")
                val bytes = body.bytes()
                if (bytes.isEmpty()) throw MadarError.Protocol("Empty tile")
                return bytes
            }
        } catch (error: MadarError) {
            throw error
        } catch (error: IOException) {
            throw MadarError.Network("Tile download failed", error)
        }
    }

    fun getNotifications(token: String): NotificationsResponse {
        val result = authorizedGet("/api/notifications", token)
        if (result.status !in 200..299) throw mapReadError(result)
        return parse(result.body, NotificationsResponse.serializer())
    }

    fun markNotificationRead(token: String, id: Long) {
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/notifications/$id/read")
                .header("Authorization", "Bearer $token")
                .post(ByteArray(0).toRequestBody(null))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status !in 200..299) throw mapReadError(result)
    }

    fun markAllNotificationsRead(token: String) {
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/notifications/read-all")
                .header("Authorization", "Bearer $token")
                .post(ByteArray(0).toRequestBody(null))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status !in 200..299) throw mapReadError(result)
    }

    fun dismissNotification(token: String, id: Long) {
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/notifications/$id")
                .header("Authorization", "Bearer $token")
                .delete()
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status !in 200..299) throw mapReadError(result)
    }

    fun sendLocationPing(token: String, point: TrackingPoint): LocationPingEnvelope {
        val payload = json.encodeToString(
            LocationPingRequest.serializer(),
            LocationPingRequest(onDuty = true, trail = listOf(point)),
        )
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/location-ping")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody(JSON_MEDIA))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status == 403) throw MadarError.AccountDisabled(errorText(result))
        if (result.status in 200..299) return parse(result.body, LocationPingEnvelope.serializer())
        if (result.status == 400 || result.status == 409 || result.status == 422) {
            throw MadarError.Validation(errorText(result))
        }
        throw mapReadError(result)
    }

    fun sendDeviceHeartbeat(token: String, request: DeviceHeartbeatRequest): DeviceHeartbeatResponse {
        val payload = json.encodeToString(DeviceHeartbeatRequest.serializer(), request)
        val result = execute(
            Request.Builder()
                .url("$baseUrl/api/rep/device-heartbeat")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody(JSON_MEDIA))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status == 403) throw MadarError.AccountDisabled(errorText(result))
        if (result.status in 200..299) return parse(result.body, DeviceHeartbeatResponse.serializer())
        throw mapReadError(result)
    }

    private fun authorizedGet(path: String, token: String): HttpResult = execute(
        Request.Builder()
            .url("$baseUrl$path")
            .header("Authorization", "Bearer $token")
            .get()
            .build()
    )

    private fun clockRequest(path: String, token: String, body: String): AttendanceClockEnvelope {
        val result = execute(
            Request.Builder()
                .url("$baseUrl$path")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA))
                .build()
        )
        if (result.status == 401) throw MadarError.SessionExpired()
        if (result.status == 403) throw MadarError.AccountDisabled(errorText(result))
        if (result.status in 200..299) return parse(result.body, AttendanceClockEnvelope.serializer())
        if (result.status == 409) throw MadarError.Conflict(errorText(result))
        throw mapReadError(result)
    }

    private fun execute(request: Request): HttpResult {
        try {
            val startTime = System.currentTimeMillis()
            client.newCall(request).execute().use { response ->
                val duration = System.currentTimeMillis() - startTime
                val dateHeader = response.header("Date")
                if (!dateHeader.isNullOrBlank()) {
                    val serverTime = com.madar.rep.app.core.ServerClockTracker.parseHttpDate(dateHeader)
                    if (serverTime != null) {
                        com.madar.rep.app.core.ServerClockTracker.update(serverTime, duration)
                    }
                }
                val body = response.body?.string().orEmpty()
                return HttpResult(response.code, body)
            }
        } catch (error: IOException) {
            throw MadarError.Network("Network request failed", error)
        }
    }

    private fun mapReadError(result: HttpResult): MadarError = when (result.status) {
        401 -> MadarError.SessionExpired()
        403 -> {
            val text = errorText(result)
            if (text.contains("معطل") || text.contains("disabled", true)) MadarError.AccountDisabled(text)
            else MadarError.Validation(text)
        }
        400, 409, 410, 422 -> MadarError.Validation(errorText(result))
        in 500..599 -> MadarError.Server(errorText(result))
        else -> MadarError.Protocol(errorText(result))
    }

    private fun errorText(result: HttpResult): String {
        val parsed = runCatching { json.decodeFromString(ApiErrorBody.serializer(), result.body) }.getOrNull()
        return parsed?.error ?: parsed?.message ?: "HTTP ${result.status}"
    }

    private fun <T> parse(body: String, serializer: kotlinx.serialization.KSerializer<T>): T =
        runCatching { json.decodeFromString(serializer, body) }
            .getOrElse { throw MadarError.Protocol("Unable to parse server response") }

    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .addInterceptor(Interceptor { chain ->
                val request = chain.request().newBuilder()
                    .header("X-App-Version-Code", BuildConfig.VERSION_CODE.toString())
                    .build()
                chain.proceed(request).also { response ->
                    if (response.code == 426) VersionGate.requireUpdate()
                    response.header("Date")?.let { dateStr ->
                        runCatching {
                            val serverTime = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss z", Locale.US).parse(dateStr)?.time
                            if (serverTime != null) {
                                val offset = serverTime - System.currentTimeMillis()
                                if (kotlin.math.abs(offset) > 2000L) {
                                    MadarTime.serverClockOffsetMs = offset
                                }
                            }
                        }
                    }
                }
            })
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(120, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()

        fun normalizeServerUrl(
            value: String,
            allowLocalCleartext: Boolean = com.madar.rep.app.BuildConfig.DEBUG,
        ): String {
            val trimmed = value.trim().trimEnd('/')
            val parsed = trimmed.toHttpUrlOrNull() ?: throw MadarError.Validation("Invalid server URL")
            if (!parsed.isHttps) {
                val local = parsed.host in setOf("10.0.2.2", "127.0.0.1", "localhost")
                if (!allowLocalCleartext || !local) {
                    throw MadarError.Validation("Server URL must use HTTPS")
                }
            }
            return parsed.toString().trimEnd('/')
        }
    }
}

@kotlinx.serialization.Serializable
private data class VisitSyncEnvelope(
    val success: Boolean? = null,
    val status: String? = null,
    val error: String? = null,
    val message: String? = null,
    val retryAfterMs: Long? = null,
    val reasonCodes: List<String> = emptyList(),
    val visitUuid: String? = null,
)
