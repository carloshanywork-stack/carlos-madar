package com.madar.v3.android.data;

import androidx.annotation.NonNull;
import androidx.room.Entity;
import androidx.room.Index;
import androidx.room.PrimaryKey;

@Entity(tableName = "operation_queue", indices = {@Index("state"), @Index("createdAt")})
public class QueuedOperationEntity {
    @PrimaryKey @NonNull public String id;
    @NonNull public String operationType;
    @NonNull public String entityId;
    @NonNull public String encryptedPayload;
    @NonNull public String state;
    public long createdAt;
    public int attemptCount;

    public QueuedOperationEntity(@NonNull String id, @NonNull String operationType,
                                 @NonNull String entityId, @NonNull String encryptedPayload,
                                 @NonNull String state, long createdAt, int attemptCount) {
        this.id = id;
        this.operationType = operationType;
        this.entityId = entityId;
        this.encryptedPayload = encryptedPayload;
        this.state = state;
        this.createdAt = createdAt;
        this.attemptCount = attemptCount;
    }
}
