package com.madar.v3.android.sync;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.annotation.NonNull;
import androidx.work.Data;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import com.madar.v3.android.BuildConfig;
import com.madar.v3.android.data.MachineEntity;
import com.madar.v3.android.data.PhotoEntity;
import com.madar.v3.android.data.QueuedOperationEntity;
import com.madar.v3.android.data.V3Database;
import com.madar.v3.android.data.VisitEntity;
import com.madar.v3.android.security.LocalCipher;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;

public final class SyncQueueWorker extends Worker {
    private static final int BATCH_LIMIT = 25;

    public SyncQueueWorker(@NonNull Context context, @NonNull WorkerParameters parameters) {
        super(context, parameters);
    }

    @NonNull
    @Override
    public Result doWork() {
        if (!"rep".equals(BuildConfig.APP_ROLE)) {
            return Result.failure(new Data.Builder().putString("sync_status", "ADMIN_APP_IS_ONLINE_ONLY").build());
        }
        Context ctx = getApplicationContext();
        SharedPreferences config = ctx.getSharedPreferences(SyncScheduler.PREFS_NAME, Context.MODE_PRIVATE);
        String endpoint = config.getString(SyncScheduler.KEY_ENDPOINT, null);
        if (endpoint == null || endpoint.trim().isEmpty()) {
            persistSummary(config, "DEFERRED_NO_V3_ENDPOINT", 0, 0);
            return Result.failure(new Data.Builder()
                    .putString("sync_status", "DEFERRED_NO_V3_ENDPOINT")
                    .putString("reason", "Approved V3 endpoint is not configured")
                    .build());
        }
        if (!V3SyncTransport.isAllowedEndpoint(endpoint, BuildConfig.DEBUG)) {
            persistSummary(config, "ENDPOINT_REJECTED", 0, 0);
            return Result.failure(new Data.Builder()
                    .putString("sync_status", "ENDPOINT_REJECTED")
                    .build());
        }
        String token = SyncScheduler.readDecryptedToken(ctx);
        if (token == null || token.trim().isEmpty()) {
            persistSummary(config, "DEFERRED_NO_SESSION", 0, 0);
            return Result.failure(new Data.Builder()
                    .putString("sync_status", "DEFERRED_NO_SESSION")
                    .putString("reason", "Encrypted representative session token is missing")
                    .build());
        }
        String deviceId = config.getString(SyncScheduler.KEY_DEVICE_ID, "");

        V3Database db = V3Database.get(ctx);
        List<QueuedOperationEntity> pending = db.dao().listPendingOperations(BATCH_LIMIT);
        int appliedCount = 0;
        int conflictCount = 0;
        int rejectedCount = 0;
        int uploadedPhotos = 0;
        boolean shouldRetry = false;
        boolean authExpired = false;

        for (QueuedOperationEntity op : pending) {
            if ("visit.photo.captured".equals(op.operationType)) {
                // The committed encrypted photo record is processed by the dedicated upload pass below.
                continue;
            }
            String command = V3SyncTransport.mapLocalCommand(op.operationType);
            if (command == null) {
                db.dao().updateOperationState(op.id, "rejected");
                rejectedCount++;
                continue;
            }
            JSONObject payload;
            try {
                String plain = LocalCipher.decryptText(ctx, op.encryptedPayload);
                payload = new JSONObject(plain);
            } catch (Exception decryptError) {
                db.dao().updateOperationState(op.id, "rejected");
                rejectedCount++;
                continue;
            }
            long baseVersion = payload.optLong("serverVersion", 0L);
            String occurredAtIso = toIsoUtc(op.createdAt);
            String batchBody;
            try {
                String entityType = V3SyncTransport.mapEntityType(command);
                String targetEntityId = op.entityId;
                if ("gps.duty.start".equals(command)) {
                    JSONObject normalized = new JSONObject();
                    long startedMs = payload.optLong("startedAt", op.createdAt);
                    normalized.put("startedAt", payload.opt("startedAt") instanceof String ? payload.getString("startedAt") : toIsoUtc(startedMs));
                    normalized.put("startedOffline", payload.optBoolean("startedOffline", true));
                    payload = normalized;
                } else if ("gps.duty.stop".equals(command)) {
                    JSONObject normalized = new JSONObject();
                    targetEntityId = payload.optString("dutySessionId", payload.optString("sessionId", op.entityId));
                    long endedMs = payload.optLong("endedAt", op.createdAt);
                    normalized.put("dutySessionId", targetEntityId);
                    normalized.put("endedAt", payload.opt("endedAt") instanceof String ? payload.getString("endedAt") : toIsoUtc(endedMs));
                    normalized.put("closedOffline", payload.optBoolean("closedOffline", true));
                    payload = normalized;
                } else if ("gps.points.append".equals(command) && !payload.has("points")) {
                    targetEntityId = payload.optString("dutySessionId", payload.optString("sessionId", op.entityId));
                    JSONObject pt = new JSONObject();
                    pt.put("eventId", payload.optString("eventId", payload.optString("pointId", op.id)));
                    long obsMs = payload.optLong("recordedAt", op.createdAt);
                    pt.put("observedAt", payload.opt("observedAt") instanceof String ? payload.getString("observedAt") : toIsoUtc(obsMs));
                    pt.put("latitude", payload.getDouble("latitude"));
                    pt.put("longitude", payload.getDouble("longitude"));
                    if (payload.has("accuracyMeters") && !payload.isNull("accuracyMeters")) {
                        pt.put("accuracyMeters", payload.getDouble("accuracyMeters"));
                    }
                    pt.put("source", payload.optString("source", "gps"));
                    JSONArray pts = new JSONArray();
                    pts.put(pt);
                    JSONObject wrapped = new JSONObject();
                    wrapped.put("dutySessionId", targetEntityId);
                    wrapped.put("points", pts);
                    payload = wrapped;
                }
                batchBody = V3SyncTransport.buildPushBatchBody(op.id, command, entityType, targetEntityId, baseVersion, payload.toString(), occurredAtIso);
            } catch (Exception buildError) {
                db.dao().updateOperationState(op.id, "rejected");
                rejectedCount++;
                continue;
            }

            V3SyncTransport.PushResult result = V3SyncTransport.pushOperation(
                    endpoint, token, batchBody, op.id, BuildConfig.DEBUG
            );
            if (result.statusCode == 401) {
                db.dao().updateOperationState(op.id, "retry");
                SyncScheduler.clearSession(ctx);
                authExpired = true;
                break;
            }
            if (result.retryable) {
                db.dao().updateOperationState(op.id, "retry");
                shouldRetry = true;
                continue;
            }
            if ("conflict".equals(result.state)) {
                db.dao().updateOperationState(op.id, "conflict");
                conflictCount++;
            } else if ("pending_admin".equals(result.state)) {
                db.dao().updateOperationState(op.id, "pending_admin");
                appliedCount++;
            } else if ("rejected".equals(result.state) || result.statusCode >= 400) {
                db.dao().updateOperationState(op.id, "rejected");
                rejectedCount++;
            } else {
                db.dao().updateOperationState(op.id, "applied");
                appliedCount++;
            }
        }

        if (authExpired) {
            persistSummary(config, "SESSION_EXPIRED", appliedCount, conflictCount);
            return Result.failure(new Data.Builder()
                    .putString("sync_status", "SESSION_EXPIRED")
                    .putInt("applied", appliedCount)
                    .putInt("conflicts", conflictCount)
                    .build());
        }

        // Upload camera captures only after the encrypted blob and its Room reference were committed.
        List<PhotoEntity> pendingPhotos = db.dao().listPendingPhotos(10);
        for (PhotoEntity photo : pendingPhotos) {
            byte[] plainBytes = null;
            try {
                File encryptedPhoto = encryptedPhotoFile(ctx, photo);
                if (!encryptedPhoto.isFile()) throw new IllegalStateException("Encrypted photo is missing");
                String verifiedDigest = LocalCipher.decryptFileSha256(ctx, encryptedPhoto);
                if (photo.contentSha256 == null || !photo.contentSha256.equalsIgnoreCase(verifiedDigest)) {
                    throw new IllegalStateException("Encrypted photo digest does not match its Room record");
                }
                QueuedOperationEntity capture = db.dao().findPhotoCaptureOperation(photo.id);
                if (capture == null) throw new IllegalStateException("Photo capture operation is missing");
                JSONObject capturePayload = new JSONObject(LocalCipher.decryptText(ctx, capture.encryptedPayload));
                String photoRole = capturePayload.optString("role", "");
                if (!"before".equals(photoRole) && !"after".equals(photoRole)) {
                    throw new IllegalStateException("Photo role was not explicitly selected");
                }
                plainBytes = LocalCipher.decryptPhotoBytes(ctx, encryptedPhoto);
                String uploadDigest = toHex(MessageDigest.getInstance("SHA-256").digest(plainBytes));
                if (!verifiedDigest.equalsIgnoreCase(uploadDigest)) {
                    throw new IllegalStateException("Decrypted photo bytes changed after verification");
                }
                String uploadOperationId = UUID.nameUUIDFromBytes(
                        ("madar-v3-photo-upload:" + photo.id).getBytes(StandardCharsets.UTF_8)).toString();
                V3SyncTransport.FileUploadResult upload = V3SyncTransport.uploadPhotoChunked(
                        endpoint, token, plainBytes, "image/jpeg", verifiedDigest, photo.visitId,
                        photo.id, photoRole, uploadOperationId, BuildConfig.DEBUG);
                if (upload.statusCode == 401) {
                    db.dao().updatePhotoUploadState(photo.id, "retry");
                    SyncScheduler.clearSession(ctx);
                    authExpired = true;
                    break;
                }
                if (upload.retryable) {
                    db.dao().updatePhotoUploadState(photo.id, "retry");
                    shouldRetry = true;
                    continue;
                }
                if (!upload.ok) {
                    db.dao().updatePhotoUploadState(photo.id, "rejected");
                    rejectedCount++;
                    continue;
                }
                db.dao().updatePhotoUploadState(photo.id, "uploaded_pending_scan");
                db.dao().updateOperationState(capture.id, "applied");
                uploadedPhotos++;
            } catch (Exception photoFailure) {
                db.dao().updatePhotoUploadState(photo.id, "retry");
                shouldRetry = true;
            } finally {
                if (plainBytes != null) Arrays.fill(plainBytes, (byte) 0);
            }
        }
        if (authExpired) {
            persistSummary(config, "SESSION_EXPIRED", appliedCount, conflictCount);
            return Result.failure(new Data.Builder().putString("sync_status", "SESSION_EXPIRED")
                    .putInt("applied", appliedCount).putInt("conflicts", conflictCount).build());
        }

        // Pull operation outcomes back from V3 server
        String cursor = config.getString(SyncScheduler.KEY_PULL_CURSOR, null);
        V3SyncTransport.PullResult pullResult = V3SyncTransport.pullOutcomes(endpoint, token, cursor, 50, BuildConfig.DEBUG);
        if (pullResult.ok) {
            if (pullResult.nextCursor != null && !pullResult.nextCursor.isEmpty()) {
                config.edit().putString(SyncScheduler.KEY_PULL_CURSOR, pullResult.nextCursor).apply();
            }
            applyPulledOutcomes(db, pullResult.events);
        } else if (pullResult.retryable) {
            shouldRetry = true;
        }

        // Pull assigned maintenance work back into Room cache
        V3SyncTransport.WorkListResult workResult = V3SyncTransport.fetchAssignedWork(endpoint, token, null, 50, BuildConfig.DEBUG);
        if (workResult.ok) {
            applyAssignedWork(db, workResult.items);
        } else if (workResult.retryable) {
            shouldRetry = true;
        }

        // Check pending photos count for honest status reporting
        int pendingPhotosCount = db.dao().countPendingPhotos();

        String status;
        if (pending.isEmpty() && pendingPhotosCount == 0 && !shouldRetry) {
            status = "IDLE_NO_PENDING";
        } else if (shouldRetry) {
            status = "PARTIAL_RETRY";
        } else if (conflictCount > 0 || rejectedCount > 0) {
            status = "SYNCED_WITH_CONFLICTS";
        } else {
            status = "SYNCED";
        }

        persistSummary(config, status, appliedCount, conflictCount);
        Data output = new Data.Builder()
                .putString("sync_status", status)
                .putInt("applied", appliedCount)
                .putInt("conflicts", conflictCount)
                .putInt("rejected", rejectedCount)
                .putInt("uploaded_photos", uploadedPhotos)
                .putInt("pending_photos", pendingPhotosCount)
                .build();

        if (shouldRetry) {
            return Result.retry();
        }
        return Result.success(output);
    }

    private File encryptedPhotoFile(Context context, PhotoEntity photo) throws Exception {
        if (photo == null || photo.id == null || photo.visitId == null
                || !("visit-photos/" + photo.id + ".enc").equals(photo.storedPath)) {
            throw new IllegalArgumentException("Photo storage reference is invalid");
        }
        File root = new File(context.getFilesDir(), "visit-photos").getCanonicalFile();
        File target = new File(context.getFilesDir(), photo.storedPath).getCanonicalFile();
        if (!target.getParentFile().equals(root)) throw new SecurityException("Photo path escaped private storage");
        return target;
    }

    private static String toHex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) result.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        Arrays.fill(bytes, (byte) 0);
        return result.toString();
    }

    private void applyPulledOutcomes(V3Database db, JSONArray events) {
        if (events == null) return;
        for (int i = 0; i < events.length(); i++) {
            JSONObject ev = events.optJSONObject(i);
            if (ev == null) continue;
            String opId = ev.optString("operationId", "");
            String outcome = ev.optString("outcome", "");
            if (opId.isEmpty() || outcome.isEmpty()) continue;
            QueuedOperationEntity existing = db.dao().findOperation(opId);
            if (existing != null && !outcome.equals(existing.state)) {
                db.dao().updateOperationState(opId, outcome);
            }
        }
    }

    private void applyAssignedWork(V3Database db, JSONArray items) {
        if (items == null) return;
        long now = System.currentTimeMillis();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            String machineId = item.optString("machineId", "");
            String cardId = item.optString("id", item.optString("cardId", ""));
            if (machineId.isEmpty() || cardId.isEmpty()) continue;
            String code = item.optString("machineCode", machineId);
            String name = item.optString("siteName", code);
            Double lat = item.isNull("latitude") ? null : item.optDouble("latitude");
            Double lng = item.isNull("longitude") ? null : item.optDouble("longitude");
            long version = item.optLong("version", 0L);

            MachineEntity machine = new MachineEntity(machineId, code, name, lat, lng, version, now);
            VisitEntity visit = new VisitEntity(cardId, machineId, "planned", "not_started", null, now, null, version);
            db.dao().upsertAssignedMachineAndVisit(machine, visit);
        }
    }

    private void persistSummary(SharedPreferences config, String status, int applied, int conflicts) {
        config.edit()
                .putString(SyncScheduler.KEY_LAST_SYNC_STATUS, status)
                .putLong(SyncScheduler.KEY_LAST_SYNC_AT, System.currentTimeMillis())
                .putInt(SyncScheduler.KEY_LAST_SYNC_APPLIED, applied)
                .putInt(SyncScheduler.KEY_LAST_SYNC_CONFLICTS, conflicts)
                .apply();
    }

    private static String toIsoUtc(long epochMs) {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date(epochMs));
    }
}
