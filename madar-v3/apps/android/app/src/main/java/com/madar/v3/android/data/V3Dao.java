package com.madar.v3.android.data;

import androidx.room.Dao;
import androidx.room.Insert;
import androidx.room.OnConflictStrategy;
import androidx.room.Query;
import androidx.room.Transaction;
import androidx.room.Update;
import androidx.room.Upsert;

import java.util.List;

@Dao
public abstract class V3Dao {
    @Upsert public abstract void upsertMachine(MachineEntity value);
    @Insert(onConflict = OnConflictStrategy.ABORT)
    abstract void insertVisit(VisitEntity value);
    @Update
    abstract void updateVisit(VisitEntity value);
    @Upsert public abstract void upsertDutySession(DutySessionEntity value);
    @Upsert public abstract void upsertGpsPoint(GpsPointEntity value);
    @Upsert public abstract void upsertPhoto(PhotoEntity value);

    @Insert(onConflict = OnConflictStrategy.ABORT)
    public abstract void insertOperation(QueuedOperationEntity value);

    @Query("SELECT * FROM visits ORDER BY openedAt DESC")
    public abstract List<VisitEntity> listVisits();

    @Query("SELECT * FROM machine_cache WHERE id = :id LIMIT 1")
    public abstract MachineEntity findMachine(String id);
    @Query("SELECT * FROM visits WHERE id = :id LIMIT 1")
    public abstract VisitEntity findVisit(String id);

    @Query("SELECT * FROM duty_sessions WHERE status = 'active' ORDER BY startedAt DESC LIMIT 1")
    public abstract DutySessionEntity activeDutySession();

    @Query("SELECT * FROM visit_photos WHERE id = :id LIMIT 1")
    public abstract PhotoEntity findPhoto(String id);

    @Query("SELECT COUNT(*) FROM operation_queue WHERE state IN ('pending', 'retry')")
    public abstract int countPendingOperations();

    @Query("SELECT * FROM operation_queue WHERE state IN ('pending', 'retry') ORDER BY createdAt ASC LIMIT :limit")
    public abstract List<QueuedOperationEntity> listPendingOperations(int limit);

    @Query("SELECT * FROM operation_queue WHERE id = :id LIMIT 1")
    public abstract QueuedOperationEntity findOperation(String id);

    @Query("SELECT * FROM visit_photos WHERE uploadState IN ('pending', 'retry') ORDER BY capturedAt ASC LIMIT :limit")
    public abstract List<PhotoEntity> listPendingPhotos(int limit);

    @Query("SELECT COUNT(*) FROM visit_photos WHERE uploadState IN ('pending', 'retry')")
    public abstract int countPendingPhotos();

    @Query("SELECT * FROM operation_queue WHERE operationType = 'visit.photo.captured' AND entityId = :photoId ORDER BY createdAt DESC LIMIT 1")
    public abstract QueuedOperationEntity findPhotoCaptureOperation(String photoId);

    @Query("UPDATE visit_photos SET storedPath = :path, contentSha256 = :sha256, uploadState = 'pending' WHERE id = :id")
    public abstract void markPhotoEncrypted(String id, String path, String sha256);

    @Query("UPDATE visit_photos SET uploadState = :uploadState WHERE id = :id")
    public abstract void updatePhotoUploadState(String id, String uploadState);

    @Query("UPDATE operation_queue SET state = :state, attemptCount = attemptCount + 1 WHERE id = :id")
    public abstract void updateOperationState(String id, String state);

    @Query("SELECT * FROM visit_photos WHERE uploadState = 'capturing' ORDER BY capturedAt")
    public abstract List<PhotoEntity> listCapturingPhotos();

    @Query("DELETE FROM visit_photos WHERE id = :id AND uploadState = 'capturing'")
    public abstract void deleteUnfinishedCapture(String id);

    @Transaction
    public void saveGpsPointAndOperation(GpsPointEntity point, QueuedOperationEntity operation) {
        upsertGpsPoint(point);
        insertOperation(operation);
    }

    @Transaction
    public void createPlannedVisit(VisitEntity visit) {
        if (visit == null || !"planned".equals(visit.status)
                || !"not_started".equals(visit.reasonCode) || visit.closedAt != null
                || visit.openedAt <= 0) {
            throw new IllegalStateException("A new local visit must start in planned state");
        }
        insertVisit(visit);
    }

    @Transaction
    public void upsertAssignedMachineAndVisit(MachineEntity machine, VisitEntity visit) {
        if (machine == null || visit == null) return;
        upsertMachine(machine);
        VisitEntity existing = findVisit(visit.id);
        if (existing == null) {
            if ("planned".equals(visit.status) && "not_started".equals(visit.reasonCode)
                    && visit.closedAt == null && visit.openedAt > 0) {
                insertVisit(visit);
            }
        }
    }

    @Transaction
    public void transitionVisitAndOperation(String expectedStatus, VisitEntity visit,
                                            QueuedOperationEntity operation) {
        VisitEntity current = findVisit(visit.id);
        if (current == null || !current.status.equals(expectedStatus)) {
            throw new IllegalStateException("Visit changed since it was displayed");
        }
        VisitTransitionPolicy.validate(current, visit, operation);
        updateVisit(visit);
        insertOperation(operation);
    }

    @Transaction
    public void saveDutyAndOperation(DutySessionEntity session, QueuedOperationEntity operation) {
        upsertDutySession(session);
        insertOperation(operation);
    }

    @Transaction
    public void savePhotoAndOperation(PhotoEntity photo, QueuedOperationEntity operation) {
        upsertPhoto(photo);
        insertOperation(operation);
    }
}
