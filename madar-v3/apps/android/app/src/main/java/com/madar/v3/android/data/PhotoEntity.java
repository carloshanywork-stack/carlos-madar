package com.madar.v3.android.data;

import androidx.annotation.NonNull;
import androidx.room.Entity;
import androidx.room.ForeignKey;
import androidx.room.Index;
import androidx.room.PrimaryKey;

@Entity(tableName = "visit_photos",
        foreignKeys = @ForeignKey(entity = VisitEntity.class, parentColumns = "id", childColumns = "visitId", onDelete = ForeignKey.CASCADE),
        indices = {@Index("visitId"), @Index("uploadState")})
public class PhotoEntity {
    @PrimaryKey @NonNull public String id;
    @NonNull public String visitId;
    @NonNull public String storedPath;
    @NonNull public String uploadState;
    public String contentSha256;
    public String photoRole;
    public long capturedAt;

    public PhotoEntity(@NonNull String id, @NonNull String visitId, @NonNull String storedPath,
                       @NonNull String uploadState, String contentSha256, String photoRole, long capturedAt) {
        this.id = id;
        this.visitId = visitId;
        this.storedPath = storedPath;
        this.uploadState = uploadState;
        this.contentSha256 = contentSha256;
        this.photoRole = photoRole;
        this.capturedAt = capturedAt;
    }
}
