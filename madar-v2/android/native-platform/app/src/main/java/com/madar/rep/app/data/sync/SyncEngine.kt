package com.madar.rep.app.data.sync

import androidx.room.withTransaction
import com.madar.rep.app.core.Hashing
import com.madar.rep.app.core.MadarError
import com.madar.rep.app.core.MadarTime
import com.madar.rep.app.core.SyncPolicy
import com.madar.rep.app.core.SyncSignal
import com.madar.rep.app.core.SupportDiagnostics
import com.madar.rep.app.data.api.ApiLocation
import com.madar.rep.app.data.api.AttendanceActionRequest
import com.madar.rep.app.data.api.DiagnosticFailure
import com.madar.rep.app.data.api.DiagnosticOperation
import com.madar.rep.app.data.api.MachineActionResponse
import com.madar.rep.app.data.api.MadarApi
import com.madar.rep.app.data.api.MaintenanceLine
import com.madar.rep.app.data.api.RouteResponse
import com.madar.rep.app.data.api.VisitPhotoFile
import com.madar.rep.app.data.api.VisitUpload
import com.madar.rep.app.data.db.AttendanceActionEntity
import com.madar.rep.app.data.db.AttendanceActionState
import com.madar.rep.app.data.db.GpsPointState
import com.madar.rep.app.location.isClockInAwaitingSync
import com.madar.rep.app.data.db.MachineActionEntity
import com.madar.rep.app.data.db.MachineActionState
import com.madar.rep.app.data.db.MadarDatabase
import com.madar.rep.app.data.db.MigrationEntity
import com.madar.rep.app.data.db.PhotoEntity
import com.madar.rep.app.data.db.SupportReportState
import com.madar.rep.app.data.db.VisitEntity
import com.madar.rep.app.data.db.VisitState
import com.madar.rep.app.data.session.Session
import com.madar.rep.app.data.session.SessionGateway
import com.madar.rep.app.media.PhotoProcessingPipeline
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import org.json.JSONObject

data class SyncRunResult(
    val attempted: Int,
    val acknowledged: Int,
    val processing: Int,
    val needsReview: Int,
    val transientFailures: Int,
    val needsLogin: Boolean,
    val remaining: Int,
) {
    val shouldRetry: Boolean get() = transientFailures > 0 || processing > 0 || remaining > 0
}

class SyncEngine(
    private val context: android.content.Context,
    private val database: MadarDatabase,
    private val sessionGateway: SessionGateway,
    private val apiFactory: (String) -> MadarApi = { MadarApi(it) },
    private val onSessionExpired: () -> Unit = {},
    private val photoStore: com.madar.rep.app.media.PhotoStore? = null,
    private val diagnostics: AutomaticDiagnostics,
) {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

    /**
     * The WorkManager worker and an explicit "sync now" tap can overlap. One
     * mutex keeps a single drain at a time, so the same UUID is never uploaded
     * twice concurrently.
     */
    private val runMutex = Mutex()

    suspend fun run(forceRetryWait: Boolean = false): SyncRunResult = runMutex.withLock {
        withContext(Dispatchers.IO) { runOnce(forceRetryWait) }
    }

    private suspend fun runOnce(forceRetryWait: Boolean = false): SyncRunResult {
        var session = sessionGateway.current() ?: return SyncRunResult(
            attempted = 0, acknowledged = 0, processing = 0, needsReview = 0,
            transientFailures = 0, needsLogin = true, remaining = 0
        )
        if (session.isExpired() || session.isOfflineOnly) {
            val refreshed = sessionGateway.refreshCredentials(session)
            if (refreshed != null) {
                session = refreshed
                requeueAllNeedsLogin(refreshed.ownerScopeId, refreshed.repId)
            } else if (session.isOfflineOnly || session.isExpired()) {
                val remaining = database.visits().countPending(session.ownerScopeId) +
                    database.machineActions().countPending(session.ownerScopeId) +
                    database.attendanceActions().dueForSync(session.ownerScopeId, Long.MAX_VALUE).size +
                    database.gpsPoints().countPending(session.ownerScopeId, session.repId) +
                    database.supportReports().countPending(session.ownerScopeId)
                return SyncRunResult(
                    attempted = 0, acknowledged = 0, processing = 0, needsReview = 0,
                    transientFailures = 1, needsLogin = false, remaining = remaining
                )
            }
        }
        val api = apiFactory(session.serverUrl)
        recoverStuckLocationSync(session.ownerScopeId)
        if (forceRetryWait) {
            val wakeNow = System.currentTimeMillis()
            database.machineActions().wakeAllRetryWait(session.ownerScopeId, wakeNow)
            database.visits().wakeAllRetryWait(session.ownerScopeId, wakeNow)
        }
        var attempted = 0
        var acknowledged = 0
        var processing = 0
        var needsReview = 0
        var transient = 0
        var needsLogin = false

        needsLogin = syncOperation(session, DiagnosticOperation.ATTENDANCE_SYNC) { syncAttendance(session, api) }
        if (!needsLogin) {
            needsLogin = syncOperation(session, DiagnosticOperation.MACHINE_SYNC) { syncMachineActions(session, api) }
        }
        if (!needsLogin) {
            needsLogin = syncOperation(session, DiagnosticOperation.TRACKING_SYNC) { syncGpsPoints(session, api) }
        }

        if (!needsLogin) {
            val now = System.currentTimeMillis()
            val pendingReports = database.supportReports().dueForSync(session.ownerScopeId, now)
            pendingReports.forEach { report ->
                database.supportReports().updateState(
                    report.reportUuid, SupportReportState.SYNCING, null, report.attempts,
                    report.nextAttemptAt, now,
                )
            }
            val summary = flushSupportReportOutbox(
                pendingReports.map { SupportReportQueueItem(it.reportUuid, it.payloadJson, it.attachmentPath, it.attempts) },
                send = { item ->
                    if (item.payloadJson.startsWith(AutomaticDiagnosticPayload.PREFIX)) {
                        val diagnostic = AutomaticDiagnosticPayload.decode(item.payloadJson)
                            ?.takeIf { it.reportUuid == item.reportUuid && item.attachmentPath == null }
                            ?: throw MadarError.Validation("صيغة البلاغ التلقائي المحلي غير صالحة.")
                        api.submitAutomaticDiagnostic(session.token, diagnostic)
                    } else {
                        if (AutomaticDiagnosticPayload.isLegacyCameraReport(item.payloadJson)) {
                            throw MadarError.Validation("بلاغ كاميرا قديم محفوظ محليًا للمراجعة.")
                        }
                        val attachment = item.attachmentPath?.let { path ->
                            File(path).takeIf(File::isFile)
                                ?: throw MadarError.Validation("صورة البلاغ المحلية مفقودة؛ احتُفظ بالبلاغ للمراجعة.")
                        }
                        api.submitSupportReport(session.token, item.payloadJson, attachment).reportUuid
                    }
                },
                markSent = { item ->
                    val attempts = item.attempts + 1
                    database.supportReports().updateState(
                        item.reportUuid, SupportReportState.SENT, null, attempts, 0, System.currentTimeMillis(),
                    )
                    item.attachmentPath?.let { File(it).delete() }
                    SupportDiagnostics.record("support", "sent")
                },
                markRetry = { item, message ->
                    val attempts = item.attempts + 1
                    val retryAt = System.currentTimeMillis() + SyncPolicy.retryDelayMillis(attempts)
                    database.supportReports().updateState(
                        item.reportUuid, SupportReportState.RETRY_WAIT, message.take(500), attempts, retryAt, System.currentTimeMillis(),
                    )
                    SupportDiagnostics.record("support", "retry_wait")
                },
                markNeedsReview = { item, message ->
                    val attempts = item.attempts + 1
                    database.supportReports().updateState(
                        item.reportUuid, SupportReportState.NEEDS_REVIEW, message.take(500), attempts, 0, System.currentTimeMillis(),
                    )
                    SupportDiagnostics.record("support", "needs_review")
                },
                markNeedsLogin = { item ->
                    val attempts = item.attempts + 1
                    database.supportReports().updateState(
                        item.reportUuid, SupportReportState.NEEDS_LOGIN,
                        "انتهت الجلسة؛ سجّل الدخول لاستكمال إرسال البلاغ.", attempts, 0, System.currentTimeMillis(),
                    )
                    onSessionExpired()
                },
            )
            attempted += pendingReports.size
            acknowledged += summary.sent
            transient += summary.retried
            needsReview += summary.needsReview
            if (summary.needsLogin) needsLogin = true
        }

        if (!needsLogin) {
            database.actionQueue().appendLegacyVisits(session.ownerScopeId)
            val visits = database.visits().dueForSync(session.ownerScopeId, System.currentTimeMillis())
            for (visit in visits) {
                attempted += 1
                when (val outcome = syncVisit(session, api, visit)) {
                    SyncSignal.ACK -> acknowledged += 1
                    SyncSignal.PROCESSING -> processing += 1
                    SyncSignal.NEEDS_REVIEW -> needsReview += 1
                    SyncSignal.NEEDS_LOGIN -> {
                        needsLogin = true
                        break
                    }
                    SyncSignal.RETRY -> transient += 1
                }
            }
        }

        if (!needsLogin) {
            var afterVisitUuid = ""
            while (!needsLogin) {
                val pendingReviews = database.visits().pendingReviewForOwner(session.ownerScopeId, afterVisitUuid)
                if (pendingReviews.isEmpty()) break
                var stopReviewReconciliation = false
                for (visit in pendingReviews) {
                    afterVisitUuid = visit.visitUuid
                    val response = try {
                        api.getVisitReviewStatus(session.token, visit.visitUuid)
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: MadarError.SessionExpired) {
                        onSessionExpired()
                        needsLogin = true
                        break
                    } catch (error: MadarError.Network) {
                        stopReviewReconciliation = true
                        break
                    } catch (error: MadarError.Server) {
                        stopReviewReconciliation = true
                        break
                    } catch (error: MadarError) {
                        if (error !is MadarError.Protocol && error !is MadarError.Validation) throw error
                        null
                    } catch (_: Exception) {
                        stopReviewReconciliation = true
                        break
                    }
                    if (response == null) continue
                    if (!response.success || response.visitUuid != visit.visitUuid) continue
                    val state = when (response.status) {
                        "approved" -> VisitState.APPROVED
                        "reshoot_requested" -> VisitState.RESHOOT
                        else -> continue
                    }
                    database.visits().applyReviewStatus(
                        ownerScopeId = session.ownerScopeId,
                        visitUuid = visit.visitUuid,
                        newState = state,
                        serverStatus = response.status,
                        reviewNote = response.reviewNote,
                        now = System.currentTimeMillis(),
                    )
                }
                if (needsLogin || stopReviewReconciliation || pendingReviews.size < 20) break
            }
        }

        val remaining = database.visits().countPending(session.ownerScopeId) +
            database.machineActions().countPending(session.ownerScopeId) +
            database.attendanceActions().dueForSync(session.ownerScopeId, Long.MAX_VALUE).size +
            database.gpsPoints().countPending(session.ownerScopeId, session.repId) +
            database.supportReports().countPending(session.ownerScopeId)
        return SyncRunResult(
            attempted = attempted,
            acknowledged = acknowledged,
            processing = processing,
            needsReview = needsReview,
            transientFailures = transient,
            needsLogin = needsLogin,
            remaining = remaining,
        )
    }

    private suspend fun syncOperation(session: Session, operation: DiagnosticOperation, perform: suspend () -> Unit): Boolean {
        try {
            perform()
        } catch (error: CancellationException) {
            throw error
        } catch (_: MadarError.SessionExpired) {
            return true
        } catch (error: Exception) {
            recordFailure(session, operation, error)
        }
        return false
    }

    private suspend fun recordFailure(session: Session, operation: DiagnosticOperation, error: Exception) {
        val failure = when (error) {
            is MadarError.Validation, is MadarError.Conflict -> DiagnosticFailure.REJECTED
            else -> diagnosticFailureFor(error, includeNetwork = true) ?: return
        }
        diagnostics.record(session.ownerScopeId, operation, failure)
    }

    private suspend fun syncVisit(session: Session, api: MadarApi, visit: VisitEntity): SyncSignal {
        val now = System.currentTimeMillis()
        database.visits().updateSyncState(
            visit.visitUuid,
            VisitState.SYNCING,
            null,
            visit.attempts,
            0,
            visit.serverStatus,
            now,
        )
        val photos = database.photos().forVisit(visit.visitUuid)
        val before = photos.filter { it.phase == "before" }.sortedBy { it.position }
        val after = photos.filter { it.phase == "after" }.sortedBy { it.position }
        if (before.isEmpty() || after.isEmpty() || before.size > 20 || after.size > 20) {
            diagnostics.record(session.ownerScopeId, DiagnosticOperation.VISIT_SYNC, DiagnosticFailure.INTEGRITY_FAILED)
            val message = "عدد الصور لا يطابق سياسة الزيارة؛ لم تُحذف البيانات المحلية."
            database.visits().updateSyncState(
                visit.visitUuid, VisitState.NEEDS_REVIEW, message, visit.attempts + 1,
                0, visit.serverStatus, now
            )
            return SyncSignal.NEEDS_REVIEW
        }
        val files = ArrayList<VisitPhotoFile>(photos.size)
        for (photo in before + after) {
            if (photo.sha256.isBlank() && PhotoProcessingPipeline.isProcessing(photo.id)) {
                database.visits().updateSyncState(
                    visit.visitUuid, VisitState.PROCESSING, "جارٍ تجهيز الصور للإرسال.",
                    visit.attempts, now + 3_000L, visit.serverStatus, now,
                )
                return SyncSignal.PROCESSING
            }
            val finalized = if (photo.sha256.isBlank()) recoverPhoto(photo) else photo
            val file = finalized?.let { File(it.processedPath) }
            val checksum = file?.takeIf { it.isFile && it.length() > 0 }?.let {
                runCatching { Hashing.sha256File(it) }.getOrNull()
            }
            if (finalized == null || file == null || file.length() != finalized.sizeBytes ||
                checksum == null || !checksum.equals(finalized.sha256, ignoreCase = true)) {
                diagnostics.record(session.ownerScopeId, DiagnosticOperation.VISIT_SYNC, DiagnosticFailure.INTEGRITY_FAILED)
                val message = "ملف إحدى الصور مفقود أو لم يجتز التحقق. الزيارة محفوظة للمراجعة."
                database.visits().updateSyncState(
                    visit.visitUuid, VisitState.NEEDS_REVIEW, message, visit.attempts + 1,
                    0, visit.serverStatus, now
                )
                return SyncSignal.NEEDS_REVIEW
            }
            files.add(VisitPhotoFile(photo.phase, file))
        }
        val payload = visit.toUpload(before, after)
        val result = try {
            api.syncVisit(session.token, payload, files)
        } catch (error: MadarError.SessionExpired) {
            database.visits().updateSyncState(
                visit.visitUuid, VisitState.NEEDS_LOGIN, "انتهت الجلسة؛ سجّل الدخول لاستكمال المزامنة.",
                visit.attempts + 1, 0, visit.serverStatus, now
            )
            onSessionExpired()
            return SyncSignal.NEEDS_LOGIN
        } catch (error: MadarError.Network) {
            recordFailure(session, DiagnosticOperation.VISIT_SYNC, error)
            scheduleRetry(visit, error.message ?: "تعذر الاتصال", visit.attempts + 1, now)
            return SyncSignal.RETRY
        } catch (error: MadarError.Server) {
            recordFailure(session, DiagnosticOperation.VISIT_SYNC, error)
            scheduleRetry(visit, error.message ?: "السيرفر غير متاح", visit.attempts + 1, now)
            return SyncSignal.RETRY
        } catch (error: MadarError) {
            recordFailure(session, DiagnosticOperation.VISIT_SYNC, error)
            database.visits().updateSyncState(
                visit.visitUuid, VisitState.NEEDS_REVIEW, error.message, visit.attempts + 1,
                0, visit.serverStatus, now
            )
            return SyncSignal.NEEDS_REVIEW
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            recordFailure(session, DiagnosticOperation.VISIT_SYNC, error)
            scheduleRetry(visit, "تعذرت مزامنة الزيارة مؤقتًا.", visit.attempts + 1, now)
            return SyncSignal.RETRY
        }
        if (result.httpStatus >= 500) {
            diagnostics.record(session.ownerScopeId, DiagnosticOperation.VISIT_SYNC, DiagnosticFailure.SERVER, result.httpStatus)
        } else if (result.httpStatus in 200..299 &&
            result.status.equals("processing", ignoreCase = true)) {
            // Processing is a valid interim acknowledgement and remains retryable.
        } else if (result.httpStatus in 200..299 &&
            (result.success != true || result.status !in setOf("approved", "pending_review", "reshoot_requested") ||
                result.visitUuid != visit.visitUuid)) {
            diagnostics.record(session.ownerScopeId, DiagnosticOperation.VISIT_SYNC, DiagnosticFailure.PROTOCOL)
            scheduleRetry(visit, "لم يصل إقرار صالح للزيارة.", visit.attempts + 1, now)
            return SyncSignal.RETRY
        }
        return when (SyncPolicy.classify(result.httpStatus, result.success, result.status, result.message)) {
            SyncSignal.ACK -> {
                val serverStatus = result.status ?: "pending_review"
                val state = when (serverStatus) {
                    "approved" -> VisitState.APPROVED
                    "reshoot_requested" -> VisitState.RESHOOT
                    else -> VisitState.PENDING_REVIEW
                }
                val reviewMessage = if (state == VisitState.PENDING_REVIEW) {
                    result.reasonCodes.mapNotNull(::reviewReasonLabel).distinct().joinToString(" ")
                        .ifBlank { null }
                } else null
                database.withTransaction {
                    database.visits().updateSyncState(
                        visit.visitUuid, state, reviewMessage, visit.attempts + 1, 0, serverStatus, now
                    )
                    database.photos().markUploaded(visit.visitUuid)
                }
                SyncSignal.ACK
            }
            SyncSignal.PROCESSING -> {
                val delay = (result.retryAfterMs ?: 1_500L).coerceIn(1_000L, 60_000L)
                database.visits().updateSyncState(
                    visit.visitUuid, VisitState.PROCESSING,
                    "السيرفر ما زال يعالج الزيارة؛ ستُعاد بنفس المعرّف.",
                    visit.attempts + 1, now + delay, "processing", now
                )
                SyncSignal.PROCESSING
            }
            SyncSignal.NEEDS_LOGIN -> {
                database.visits().updateSyncState(
                    visit.visitUuid, VisitState.NEEDS_LOGIN,
                    result.message ?: "الجلسة غير صالحة؛ سجّل الدخول من جديد.",
                    visit.attempts + 1, 0, result.status, now
                )
                onSessionExpired()
                SyncSignal.NEEDS_LOGIN
            }
            SyncSignal.NEEDS_REVIEW -> {
                val message = result.message ?: "الخادم رفض الزيارة؛ بياناتها وصورها محفوظة."
                val waitingOnMachineLocation = message.contains("تثبيت موقع الماكينة") &&
                    database.machineActions().listForOwner(session.ownerScopeId).any {
                        it.cardId == visit.cardId &&
                            it.type == "confirm_location" &&
                            it.state in setOf(
                                MachineActionState.QUEUED,
                                MachineActionState.SYNCING,
                                MachineActionState.RETRY_WAIT,
                                MachineActionState.PENDING_APPROVAL,
                            )
                    }
                if (waitingOnMachineLocation) {
                    scheduleRetry(visit, "بانتظار اعتماد موقع الماكينة على الخادم قبل رفع الزيارة.", visit.attempts + 1, now)
                    SyncSignal.RETRY
                } else {
                    diagnostics.record(session.ownerScopeId, DiagnosticOperation.VISIT_SYNC, DiagnosticFailure.REJECTED, result.httpStatus)
                    database.visits().updateSyncState(
                        visit.visitUuid, VisitState.NEEDS_REVIEW,
                        message,
                        visit.attempts + 1, 0, result.status, now
                    )
                    SyncSignal.NEEDS_REVIEW
                }
            }
            SyncSignal.RETRY -> {
                scheduleRetry(visit, result.message ?: "لم يؤكد الخادم الزيارة", visit.attempts + 1, now)
                SyncSignal.RETRY
            }
        }
    }

    private suspend fun recoverPhoto(photo: PhotoEntity): PhotoEntity? {
        val store = photoStore ?: (context.applicationContext as? com.madar.rep.app.MadarApplication)?.container?.photoStore
        val directory = File(photo.originalPath).parentFile
        if (store == null || directory == null || !File(directory, "capture.json").isFile) return null
        val finalized = runCatching { store.renderWatermark(photo) }.getOrNull() ?: return null
        val saved = database.photos().updateProcessed(
            finalized.id, finalized.processedPath, finalized.watermarkText, finalized.sha256, finalized.sizeBytes,
        )
        return finalized.takeIf { saved == 1 }
    }

    private suspend fun scheduleRetry(visit: VisitEntity, message: String, attempts: Int, now: Long) {
        database.visits().updateSyncState(
            visit.visitUuid,
            VisitState.RETRY_WAIT,
            message,
            attempts,
            now + SyncPolicy.retryDelayMillis(attempts),
            visit.serverStatus,
            now,
        )
    }

    private suspend fun syncAttendance(session: Session, api: MadarApi) {
        val actions = database.attendanceActions().dueForSync(session.ownerScopeId, System.currentTimeMillis())
        for (action in actions) {
            val now = System.currentTimeMillis()
            database.attendanceActions().updateState(
                action.actionUuid, AttendanceActionState.SYNCING, null, action.attempts, 0, now
            )
            val request = AttendanceActionRequest(
                actionUuid = action.actionUuid,
                action = action.action,
                occurredAt = action.occurredAtIso,
                location = action.locationJson?.let { runCatching { json.decodeFromString(ApiLocation.serializer(), it) }.getOrNull() },
                biometricVerified = action.biometricVerified,
            )
            try {
                val response = api.syncAttendance(session.token, request)
                if (response.success && response.actionUuid.equals(action.actionUuid, ignoreCase = true)) {
                    database.attendanceActions().updateState(
                        action.actionUuid, "synced", null, action.attempts + 1, 0, now
                    )
                } else {
                    val failure = if (response.success) DiagnosticFailure.PROTOCOL else DiagnosticFailure.REJECTED
                    diagnostics.record(session.ownerScopeId, DiagnosticOperation.ATTENDANCE_SYNC, failure)
                    database.attendanceActions().updateState(
                        action.actionUuid, AttendanceActionState.RETRY_WAIT,
                        response.message ?: response.error ?: "لم يؤكد الخادم تسجيل الحضور",
                        action.attempts + 1,
                        now + SyncPolicy.retryDelayMillis(action.attempts + 1),
                        now,
                    )
                }
            } catch (error: MadarError.SessionExpired) {
                database.attendanceActions().updateState(
                    action.actionUuid, AttendanceActionState.NEEDS_LOGIN,
                    "انتهت الجلسة؛ سجّل الدخول من جديد", action.attempts + 1, 0, now
                )
                throw error
            } catch (error: MadarError.Network) {
                recordFailure(session, DiagnosticOperation.ATTENDANCE_SYNC, error)
                database.attendanceActions().updateState(
                    action.actionUuid, AttendanceActionState.RETRY_WAIT,
                    error.message, action.attempts + 1,
                    now + SyncPolicy.retryDelayMillis(action.attempts + 1), now
                )
            } catch (error: MadarError) {
                recordFailure(session, DiagnosticOperation.ATTENDANCE_SYNC, error)
                database.attendanceActions().updateState(
                    action.actionUuid, AttendanceActionState.NEEDS_REVIEW,
                    error.message, action.attempts + 1, 0, now
                )
            }
        }
    }

    private suspend fun syncMachineActions(session: Session, api: MadarApi) {
        val processed = mutableSetOf<String>()
        while (processed.size < 200) {
            val batch = database.machineActions()
                .dueForSync(session.ownerScopeId, System.currentTimeMillis(), limit = 25)
                .filterNot { processed.contains(it.actionUuid) }
            if (batch.isEmpty()) break
            for (action in batch) {
                processed.add(action.actionUuid)
                executeSingleMachineAction(action, session, api)
            }
        }
    }

    suspend fun executeSingleMachineAction(action: MachineActionEntity, session: Session, api: MadarApi): MachineActionEntity {
        val now = System.currentTimeMillis()
        database.machineActions().updateState(
            action.actionUuid, MachineActionState.SYNCING, null, action.attempts, 0,
            action.correctionId, action.serverStatus, now
        )
        try {
            val response = when (action.type) {
                "confirm_location" -> {
                    val preparedPayload = withPendingReviewIfDelayed(action.payloadJson)
                    try {
                        api.confirmMachineLocation(session.token, action.machineId, preparedPayload.json)
                    } catch (error: MadarError.Validation) {
                        if (!preparedPayload.usedPendingReviewFlag &&
                            error.message?.contains("current GPS reading", ignoreCase = true) == true
                        ) {
                            api.confirmMachineLocation(
                                session.token,
                                action.machineId,
                                withPendingReviewFlag(action.payloadJson),
                            )
                        } else {
                            throw error
                        }
                    }
                }
                "location_change" -> {
                    val evidence = action.evidencePath?.let { File(it) }?.takeIf { it.isFile }
                    val preparedPayload = withPendingReviewIfDelayed(action.payloadJson)
                    val submitResp = try {
                        api.submitLocationChangeRequest(session.token, action.machineId, preparedPayload.json, evidence)
                    } catch (error: MadarError.Validation) {
                        if (!preparedPayload.usedPendingReviewFlag &&
                            error.message?.contains("current GPS reading", ignoreCase = true) == true
                        ) {
                            api.submitLocationChangeRequest(
                                session.token,
                                action.machineId,
                                withPendingReviewFlag(action.payloadJson),
                                evidence,
                            )
                        } else {
                            throw error
                        }
                    }
                    MachineActionResponse(
                        success = submitResp.success,
                        status = submitResp.status,
                        correctionId = submitResp.requestId?.toLong(),
                        id = submitResp.requestId?.toLong(),
                    )
                }
                else -> {
                    val evidence = action.evidencePath?.let { File(it) }?.takeIf { it.isFile }
                    api.submitMachineCorrection(
                        session.token, action.machineId, action.payloadJson,
                        evidence, action.evidenceContentType
                    )
                }
            }
            if (response.success) {
                val state = when {
                    action.type == "confirm_location" && response.status == "approved" -> MachineActionState.APPROVED
                    action.type == "confirm_location" && response.status == "rejected" -> MachineActionState.REJECTED
                    action.type == "confirm_location" -> MachineActionState.PENDING_APPROVAL
                    action.type == "location_change" && response.status == "approved" -> MachineActionState.APPROVED
                    action.type == "location_change" && response.status == "exception_only" -> "exception_only"
                    action.type == "location_change" && response.status == "rejected" -> MachineActionState.REJECTED
                    action.type == "location_change" -> MachineActionState.PENDING_APPROVAL
                    else -> "synced"
                }
                database.machineActions().updateState(
                    action.actionUuid, state, null, action.attempts + 1, 0,
                    response.correctionId ?: response.id ?: action.correctionId,
                    response.status ?: action.serverStatus, now
                )
                if (action.type == "confirm_location" &&
                    state in setOf(MachineActionState.APPROVED, MachineActionState.PENDING_APPROVAL)
                ) {
                    database.visits().wakeRetryWaitForCard(session.ownerScopeId, action.cardId, now)
                }
            } else {
                diagnostics.record(session.ownerScopeId, DiagnosticOperation.MACHINE_SYNC, DiagnosticFailure.REJECTED)
                database.machineActions().updateState(
                    action.actionUuid, MachineActionState.RETRY_WAIT,
                    response.message ?: response.error ?: "لم يؤكد الخادم العملية",
                    action.attempts + 1,
                    now + SyncPolicy.retryDelayMillis(action.attempts + 1),
                    action.correctionId, action.serverStatus, now,
                )
            }
        } catch (error: MadarError.SessionExpired) {
            database.machineActions().updateState(
                action.actionUuid, MachineActionState.NEEDS_LOGIN,
                "انتهت الجلسة؛ سجّل الدخول من جديد", action.attempts + 1, 0,
                action.correctionId, action.serverStatus, now
            )
            throw error
        } catch (error: MadarError.Network) {
            recordFailure(session, DiagnosticOperation.MACHINE_SYNC, error)
            database.machineActions().updateState(
                action.actionUuid, MachineActionState.RETRY_WAIT, error.message,
                action.attempts + 1, now + SyncPolicy.retryDelayMillis(action.attempts + 1),
                action.correctionId, action.serverStatus, now
            )
        } catch (error: MadarError) {
            recordFailure(session, DiagnosticOperation.MACHINE_SYNC, error)
            database.machineActions().updateState(
                action.actionUuid, MachineActionState.NEEDS_REVIEW, error.message,
                action.attempts + 1, 0, action.correctionId, action.serverStatus, now
            )
        }
        return database.machineActions().find(action.actionUuid) ?: action
    }

    /**
     * Dedicated, targeted dispatch path for an individual machine action (such as location confirmation).
     * Bypasses the queue-draining runMutex so pending photo uploads, attendance punches, and GPS batches
     * cannot block this high-priority user operation.
     */
    suspend fun dispatchMachineActionImmediate(actionUuid: String): MachineActionEntity? = withContext(Dispatchers.IO) {
        var session = sessionGateway.current() ?: return@withContext null
        if (session.isExpired() || session.isOfflineOnly) {
            val refreshed = sessionGateway.refreshCredentials(session)
            if (refreshed != null) {
                session = refreshed
            } else if (session.isOfflineOnly || session.isExpired()) {
                // Return action in its durable queued/retry state
                return@withContext database.machineActions().find(actionUuid)
            }
        }
        val action = database.machineActions().find(actionUuid) ?: return@withContext null
        val api = apiFactory(session.serverUrl)
        executeSingleMachineAction(action, session, api)
    }

    private fun reviewReasonLabel(code: String): String? = when (code) {
        "PERMISSION_DISABLED" -> "بانتظار المشرف: الاعتماد الذاتي غير مفعّل لهذا الحساب."
        "STALE_FIX" -> "بانتظار المشرف: إشارة GPS أقدم من خمس دقائق."
        "GPS_INACCURATE" -> "بانتظار المشرف: دقة GPS تتجاوز 100 متر."
        "MOCK_LOCATION" -> "بانتظار المشرف: الجهاز أبلغ عن موقع محاكى."
        "OUTSIDE_GEOFENCE" -> "بانتظار المشرف: الموقع خارج نطاق الماكينة."
        "MACHINE_LOCATION_NOT_CONFIRMED" -> "بانتظار المشرف: موقع الماكينة غير مثبت على الخادم."
        "GPS_UNAVAILABLE" -> "بانتظار المشرف: لا توجد قراءة GPS للزيارة."
        "REQUIRED_PHOTOS_MISSING" -> "بانتظار المشرف: صور الزيارة المطلوبة غير مكتملة."
        else -> null
    }

    private suspend fun syncGpsPoints(session: Session, api: MadarApi) {
        val now = System.currentTimeMillis()
        val points = database.gpsPoints().pending(session.ownerScopeId, session.repId, now)
        val attendanceActions = database.attendanceActions().listForOwner(session.ownerScopeId)
        for (point in points) {
            if (sessionGateway.current()?.ownerScopeId != session.ownerScopeId) return
            val capturedAt = MadarTime.parseIso(point.updatedAt)
            if (capturedAt == null || now - capturedAt > GPS_RETENTION_MS) {
                database.gpsPoints().update(point.copy(
                    state = GpsPointState.NEEDS_REVIEW,
                    attempts = point.attempts + 1,
                    lastError = "نقطة الموقع قديمة أو وقتها غير صالح؛ احتُفظ بها للمراجعة.",
                    nextAttemptAt = 0,
                ))
                continue
            }
            // Do not let a temporary clock-in sync failure cause its GPS points
            // to be uploaded before the server can associate them with duty.
            val precedingAction = attendanceActions.firstOrNull { it.occurredAtMillis <= capturedAt }
            if (precedingAction?.isClockInAwaitingSync() == true) continue
            val sending = point.copy(
                state = GpsPointState.SYNCING,
                attempts = point.attempts + 1,
                lastError = null,
            )
            database.gpsPoints().update(sending)
            val result = try {
                val ack = api.sendLocationPing(
                    session.token,
                    com.madar.rep.app.data.api.TrackingPoint(
                        clientPointId = point.clientPointId,
                        latitude = point.latitude,
                        longitude = point.longitude,
                        accuracy = point.accuracy,
                        speed = point.speed,
                        updatedAt = point.updatedAt,
                    ),
                )
                val receipt = ack.points.firstOrNull { it.clientPointId == point.clientPointId }
                when (receipt?.status) {
                    "accepted", "duplicate" -> GpsPointState.ACKNOWLEDGED to null
                    "rejected" -> {
                        diagnostics.record(session.ownerScopeId, DiagnosticOperation.TRACKING_SYNC, DiagnosticFailure.REJECTED)
                        GpsPointState.NEEDS_REVIEW to (receipt.reason ?: "رفض الخادم نقطة الموقع.")
                    }
                    else -> {
                        diagnostics.record(session.ownerScopeId, DiagnosticOperation.TRACKING_SYNC, DiagnosticFailure.PROTOCOL)
                        GpsPointState.NEEDS_REVIEW to "لم يصل إقرار مطابق من الخادم؛ احتُفظ بالنقطة للمراجعة."
                    }
                }
            } catch (error: MadarError.SessionExpired) {
                database.gpsPoints().update(sending.copy(
                    state = GpsPointState.NEEDS_LOGIN,
                    lastError = "انتهت الجلسة؛ سجّل الدخول لاستكمال مزامنة الموقع.",
                    nextAttemptAt = 0,
                ))
                onSessionExpired()
                throw error
            } catch (error: MadarError) {
                recordFailure(session, DiagnosticOperation.TRACKING_SYNC, error)
                when (error) {
                    is MadarError.Network, is MadarError.Server -> {
                        val attempt = sending.attempts
                        val terminal = attempt >= SyncPolicy.MAX_ATTEMPTS
                        if (terminal) {
                            diagnostics.record(session.ownerScopeId, DiagnosticOperation.TRACKING_SYNC, DiagnosticFailure.RETRY_EXHAUSTED)
                        }
                        (if (terminal) GpsPointState.NEEDS_REVIEW else GpsPointState.RETRY_WAIT) to
                            (error.message ?: "تعذرت مزامنة نقطة الموقع.")
                    }
                    else -> GpsPointState.NEEDS_REVIEW to (error.message ?: "تعذر قبول نقطة الموقع.")
                }
            }
            val state = result.first
            val attempt = sending.attempts
            database.gpsPoints().update(sending.copy(
                state = state,
                lastError = result.second,
                nextAttemptAt = if (state == GpsPointState.RETRY_WAIT) {
                    System.currentTimeMillis() + SyncPolicy.retryDelayMillis(attempt)
                } else 0,
            ))
        }
    }

    private fun VisitEntity.toUpload(
        before: List<com.madar.rep.app.data.db.PhotoEntity>,
        after: List<com.madar.rep.app.data.db.PhotoEntity>,
    ): VisitUpload {
        val lines = runCatching {
            json.decodeFromString(
                kotlinx.serialization.builtins.ListSerializer(MaintenanceLine.serializer()),
                maintenanceLinesJson
            )
        }.getOrDefault(emptyList())
        val inspectionItems = runCatching {
            json.decodeFromString(
                kotlinx.serialization.builtins.ListSerializer(com.madar.rep.app.data.api.InspectionItemPayload.serializer()),
                inspectionItemsJson
            )
        }.getOrDefault(emptyList())
        return VisitUpload(
            visitUuid = visitUuid,
            cardId = cardId,
            machineCode = machineCode,
            regionName = regionName.ifBlank { areaName.ifBlank { clientName.ifBlank { "غير محددة" } } }.take(160),
            machineCondition = machineCondition,
            reasonIds = reasonIdsCsv.split(',').mapNotNull { it.trim().toLongOrNull() }.distinct(),
            maintenanceLines = lines,
            inspectionItems = inspectionItems.takeIf { it.isNotEmpty() },
            notes = notes,
            capturedAt = MadarTime.isoUtc(capturedAt),
            beforeCapturedAt = before.map { MadarTime.isoUtc(it.capturedAt) },
            afterCapturedAt = after.map { MadarTime.isoUtc(it.capturedAt) },
            location = locationCapturedAt?.let { captured ->
                ApiLocation(
                    latitude = latitude ?: 0.0,
                    longitude = longitude ?: 0.0,
                    accuracy = locationAccuracy ?: 0f,
                    updatedAt = MadarTime.isoUtc(captured),
                    isMock = (locationProvider == "mock").takeIf { it },
                )
            },
            photoPolicyVersion = photoPolicyVersion,
        )
    }

    suspend fun requeueAllNeedsLogin(ownerScopeId: Long, repId: Long) {
        val now = System.currentTimeMillis()
        database.visits().requeueNeedsLogin(repId, ownerScopeId, now)
        database.machineActions().requeueNeedsLogin(repId, ownerScopeId, now)
        database.attendanceActions().requeueNeedsLogin(repId, ownerScopeId, now)
        database.supportReports().requeueNeedsLogin(repId, ownerScopeId, now)
        database.gpsPoints().requeueNeedsLogin(ownerScopeId, repId)
    }

    internal suspend fun recoverStuckLocationSync(
        ownerScopeId: Long,
        now: Long = System.currentTimeMillis(),
    ) {
        val markerKey = "recover-stuck-location-sync-v46:$ownerScopeId"
        if (database.migration().get(markerKey) != null) return
        database.withTransaction {
            if (database.migration().get(markerKey) != null) return@withTransaction
            database.machineActions().wakeAllRetryWait(ownerScopeId, now)
            database.visits().wakeAllRetryWait(ownerScopeId, now)
            val actions = database.machineActions().listForOwner(ownerScopeId)
            val activeConfirmCards = mutableSetOf<Long>()
            val latestConfirmByCard = mutableMapOf<Long, MachineActionEntity>()
            for (action in actions) {
                when (action.type) {
                    "confirm_location" -> {
                        if (!latestConfirmByCard.containsKey(action.cardId)) {
                            latestConfirmByCard[action.cardId] = action
                        }
                        if (action.state in DelayedLocationSyncPolicy.ACTIVE_CONFIRM_STATES) {
                            activeConfirmCards.add(action.cardId)
                        }
                        if (action.state in setOf(MachineActionState.NEEDS_REVIEW, MachineActionState.FAILED) &&
                            DelayedLocationSyncPolicy.isRecoverableMachineActionError(action.type, action.lastError)
                        ) {
                            database.machineActions().retryNow(action.actionUuid, now)
                            activeConfirmCards.add(action.cardId)
                        }
                    }

                    "location_change" -> {
                        if (action.state in setOf(MachineActionState.NEEDS_REVIEW, MachineActionState.FAILED) &&
                            DelayedLocationSyncPolicy.isRecoverableMachineActionError(action.type, action.lastError)
                        ) {
                            database.machineActions().retryNow(action.actionUuid, now)
                        }
                    }
                }
            }

            var cachedRouteMachinesByCard: Map<Long, Long>? = null
            suspend fun routeMachinesByCard(): Map<Long, Long> {
                cachedRouteMachinesByCard?.let { return it }
                val snapshot = database.routes().get(ownerScopeId)?.routeJson
                val parsed = if (snapshot != null) {
                    runCatching { json.decodeFromString(RouteResponse.serializer(), snapshot) }
                        .getOrNull()
                        ?.regions
                        ?.flatMap { it.machines }
                        ?.associate { it.cardId to it.machineId }
                        .orEmpty()
                } else {
                    emptyMap()
                }
                cachedRouteMachinesByCard = parsed
                return parsed
            }

            val visits = database.visits().listForOwner(ownerScopeId)
            for (visit in visits) {
                if (visit.state in setOf(VisitState.NEEDS_REVIEW, VisitState.FAILED) &&
                    visit.lastError?.contains("تثبيت موقع الماكينة") == true
                ) {
                    if (!activeConfirmCards.contains(visit.cardId)) {
                        val priorConfirm = latestConfirmByCard[visit.cardId]
                        if (priorConfirm != null) {
                            database.machineActions().retryNow(priorConfirm.actionUuid, now)
                            activeConfirmCards.add(visit.cardId)
                        } else {
                            val machineId = routeMachinesByCard()[visit.cardId]
                            val lat = visit.latitude
                            val lon = visit.longitude
                            if (machineId != null && lat != null && lon != null) {
                                val capturedAt = visit.locationCapturedAt ?: visit.capturedAt
                                val actionUuid = UUID.randomUUID().toString()
                                val payload = JSONObject()
                                    .put("actionUuid", actionUuid)
                                    .put("cardId", visit.cardId)
                                    .put("allowPendingReview", true)
                                    .put(
                                        "location",
                                        JSONObject()
                                            .put("latitude", lat)
                                            .put("longitude", lon)
                                            .put("accuracy", visit.locationAccuracy ?: 25f)
                                            .put("updatedAt", MadarTime.isoUtc(capturedAt)),
                                    )
                                    .toString()
                                database.machineActions().upsert(
                                    MachineActionEntity(
                                        actionUuid = actionUuid,
                                        ownerRepId = ownerScopeId,
                                        type = "confirm_location",
                                        machineId = machineId,
                                        cardId = visit.cardId,
                                        payloadJson = payload,
                                        state = MachineActionState.QUEUED,
                                        nextAttemptAt = now,
                                        createdAt = now,
                                        updatedAt = now,
                                    ),
                                )
                                activeConfirmCards.add(visit.cardId)
                            }
                        }
                    }
                    database.visits().retryNow(visit.visitUuid, now)
                }
            }
            database.actionQueue().appendLegacyVisits(ownerScopeId)
            database.migration().put(MigrationEntity(key = markerKey, value = now.toString(), updatedAt = now))
        }
    }

    internal fun withPendingReviewIfDelayed(
        payloadJson: String,
        nowMillis: Long = System.currentTimeMillis(),
    ): PreparedLocationPayload = DelayedLocationSyncPolicy.preparePayloadIfDelayed(payloadJson, nowMillis)

    internal fun withPendingReviewFlag(payloadJson: String): String =
        DelayedLocationSyncPolicy.withPendingReviewFlag(payloadJson)

    internal data class PreparedLocationPayload(
        val json: String,
        val usedPendingReviewFlag: Boolean,
    )

    companion object {
        private const val GPS_RETENTION_MS = 90L * 24 * 60 * 60 * 1000
    }
}

internal object DelayedLocationSyncPolicy {
    const val DELAYED_LOCATION_REVIEW_THRESHOLD_MS = 240_000L

    val ACTIVE_CONFIRM_STATES = setOf(
        MachineActionState.QUEUED,
        MachineActionState.SYNCING,
        MachineActionState.RETRY_WAIT,
        MachineActionState.PENDING_APPROVAL,
        MachineActionState.APPROVED,
    )

    fun preparePayloadIfDelayed(
        payloadJson: String,
        nowMillis: Long = System.currentTimeMillis(),
    ): SyncEngine.PreparedLocationPayload {
        val parsed = runCatching { JSONObject(payloadJson) }.getOrNull()
            ?: return SyncEngine.PreparedLocationPayload(payloadJson, usedPendingReviewFlag = false)
        if (parsed.optBoolean("allowPendingReview", false)) {
            return SyncEngine.PreparedLocationPayload(payloadJson, usedPendingReviewFlag = true)
        }
        val updatedAt = parsed.optJSONObject("location")?.optString("updatedAt")?.takeIf { it.isNotBlank() }
        val capturedMillis = updatedAt?.let { MadarTime.parseIso(it) }
        val delayed = capturedMillis != null && (nowMillis - capturedMillis) > DELAYED_LOCATION_REVIEW_THRESHOLD_MS
        return if (delayed) {
            SyncEngine.PreparedLocationPayload(
                json = parsed.put("allowPendingReview", true).toString(),
                usedPendingReviewFlag = true,
            )
        } else {
            SyncEngine.PreparedLocationPayload(payloadJson, usedPendingReviewFlag = false)
        }
    }

    fun withPendingReviewFlag(payloadJson: String): String =
        JSONObject(payloadJson).put("allowPendingReview", true).toString()

    fun isRecoverableMachineActionError(type: String, lastError: String?): Boolean {
        if (lastError.isNullOrBlank()) return false
        return when (type) {
            "confirm_location" ->
                lastError.contains("current GPS reading", ignoreCase = true) ||
                    lastError.contains("انتهت صلاحيتها")
            "location_change" ->
                lastError.contains("visitUuid", ignoreCase = true) ||
                    lastError.contains("current GPS reading", ignoreCase = true)
            else -> false
        }
    }

    fun shouldRetryVisitWaitingOnLocation(
        visitError: String?,
        actionsForOwner: List<MachineActionEntity>,
        cardId: Long,
    ): Boolean {
        if (visitError?.contains("تثبيت موقع الماكينة") != true) return false
        return actionsForOwner.any {
            it.cardId == cardId &&
                it.type == "confirm_location" &&
                it.state in ACTIVE_CONFIRM_STATES
        }
    }
}
