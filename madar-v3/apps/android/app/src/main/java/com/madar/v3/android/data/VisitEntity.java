package com.madar.v3.android.data;

import androidx.annotation.NonNull;
import androidx.room.Entity;
import androidx.room.ForeignKey;
import androidx.room.Index;
import androidx.room.PrimaryKey;

@Entity(tableName = "visits",
        foreignKeys = @ForeignKey(entity = MachineEntity.class, parentColumns = "id", childColumns = "machineId", onDelete = ForeignKey.RESTRICT),
        indices = {@Index("machineId"), @Index("status")})
public class VisitEntity {
    @PrimaryKey @NonNull public String id;
    @NonNull public String machineId;
    @NonNull public String status;
    @NonNull public String reasonCode;
    public String note;
    public long openedAt;
    public Long closedAt;
    public long serverVersion;

    public VisitEntity(@NonNull String id, @NonNull String machineId, @NonNull String status,
                       @NonNull String reasonCode, String note, long openedAt, Long closedAt,
                       long serverVersion) {
        this.id = id;
        this.machineId = machineId;
        this.status = status;
        this.reasonCode = reasonCode;
        this.note = note;
        this.openedAt = openedAt;
        this.closedAt = closedAt;
        this.serverVersion = serverVersion;
    }
}
