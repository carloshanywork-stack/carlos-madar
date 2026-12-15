package com.madar.v3.android.data;

import androidx.annotation.NonNull;
import androidx.room.Entity;
import androidx.room.PrimaryKey;

@Entity(tableName = "machine_cache")
public class MachineEntity {
    @PrimaryKey @NonNull public String id;
    @NonNull public String code;
    @NonNull public String nameAr;
    public Double latitude;
    public Double longitude;
    public long serverVersion;
    public long syncedAt;

    public MachineEntity(@NonNull String id, @NonNull String code, @NonNull String nameAr,
                         Double latitude, Double longitude, long serverVersion, long syncedAt) {
        this.id = id;
        this.code = code;
        this.nameAr = nameAr;
        this.latitude = latitude;
        this.longitude = longitude;
        this.serverVersion = serverVersion;
        this.syncedAt = syncedAt;
    }
}
