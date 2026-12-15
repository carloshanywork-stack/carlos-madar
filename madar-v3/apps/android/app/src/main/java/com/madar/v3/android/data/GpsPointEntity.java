package com.madar.v3.android.data;

import androidx.annotation.NonNull;
import androidx.room.Entity;
import androidx.room.ForeignKey;
import androidx.room.Index;
import androidx.room.PrimaryKey;

@Entity(tableName = "gps_points",
        foreignKeys = @ForeignKey(entity = DutySessionEntity.class, parentColumns = "id", childColumns = "sessionId", onDelete = ForeignKey.CASCADE),
        indices = {@Index("sessionId"), @Index("recordedAt")})
public class GpsPointEntity {
    @PrimaryKey @NonNull public String id;
    @NonNull public String sessionId;
    public double latitude;
    public double longitude;
    public float accuracyMeters;
    public long recordedAt;
    public boolean uploaded;

    public GpsPointEntity(@NonNull String id, @NonNull String sessionId, double latitude,
                          double longitude, float accuracyMeters, long recordedAt, boolean uploaded) {
        this.id = id;
        this.sessionId = sessionId;
        this.latitude = latitude;
        this.longitude = longitude;
        this.accuracyMeters = accuracyMeters;
        this.recordedAt = recordedAt;
        this.uploaded = uploaded;
    }
}
