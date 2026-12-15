package com.madar.v3.android.data;

import androidx.annotation.NonNull;
import androidx.room.Entity;
import androidx.room.Index;
import androidx.room.PrimaryKey;

@Entity(tableName = "duty_sessions", indices = {@Index("status"), @Index("startedAt")})
public class DutySessionEntity {
    @PrimaryKey @NonNull public String id;
    @NonNull public String status;
    public long startedAt;
    public Long endedAt;
    public String startEventId;
    public String endEventId;

    public DutySessionEntity(@NonNull String id, @NonNull String status, long startedAt,
                             Long endedAt, String startEventId, String endEventId) {
        this.id = id;
        this.status = status;
        this.startedAt = startedAt;
        this.endedAt = endedAt;
        this.startEventId = startEventId;
        this.endEventId = endEventId;
    }
}
