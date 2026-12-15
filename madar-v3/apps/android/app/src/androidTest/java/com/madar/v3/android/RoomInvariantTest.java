package com.madar.v3.android;

import android.content.Context;

import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import com.madar.v3.android.data.MachineEntity;
import com.madar.v3.android.data.PhotoEntity;
import com.madar.v3.android.data.QueuedOperationEntity;
import com.madar.v3.android.data.V3Database;
import com.madar.v3.android.data.VisitEntity;
import com.madar.v3.android.security.DatabasePassphraseProvider;
import com.madar.v3.android.security.LocalCipher;

import org.junit.Assert;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.UUID;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

@RunWith(AndroidJUnit4.class)
public final class RoomInvariantTest {
    private static final String TEST_DATABASE_NAME = "madar-v3-instrumentation.db";
    private V3Database database;

    @Before
    public void setUp() {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        database = V3Database.encryptedBuilder(context, TEST_DATABASE_NAME)
                .allowMainThreadQueries()
                .build();
    }

    @After
    public void tearDown() {
        if (database != null) database.close();
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        context.deleteDatabase(TEST_DATABASE_NAME);
    }

    @Test
    public void roomDatabaseIsEncryptedAndReopensWithTheWrappedKey() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String machineId = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();
        database.dao().upsertMachine(new MachineEntity(machineId, "ENC-001", "قاعدة مشفرة", null, null, 0, now));

        File databaseFile = context.getDatabasePath(TEST_DATABASE_NAME);
        byte[] header = new byte[16];
        try (FileInputStream input = new FileInputStream(databaseFile)) {
            assertEquals(header.length, input.read(header));
        }
        Assert.assertFalse("SQLCipher database must not expose the SQLite file header",
                Arrays.equals("SQLite format 3\u0000".getBytes(StandardCharsets.US_ASCII),
                        Arrays.copyOf(header, 16)));

        byte[] firstPassphrase = DatabasePassphraseProvider.getOrCreate(context, TEST_DATABASE_NAME);
        database.close();
        database = V3Database.encryptedBuilder(context, TEST_DATABASE_NAME)
                .allowMainThreadQueries()
                .build();
        assertEquals("ENC-001", database.dao().findMachine(machineId).code);
        byte[] reopenedPassphrase = DatabasePassphraseProvider.getOrCreate(context, TEST_DATABASE_NAME);
        Assert.assertArrayEquals(firstPassphrase, reopenedPassphrase);
        Arrays.fill(firstPassphrase, (byte) 0);
        Arrays.fill(reopenedPassphrase, (byte) 0);
        Arrays.fill(header, (byte) 0);
    }

    @Test
    public void corruptedWrappedKeyFailsClosedWithoutGeneratingAReplacement() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String entry = toHex(MessageDigest.getInstance("SHA-256")
                .digest(TEST_DATABASE_NAME.getBytes(StandardCharsets.UTF_8)));
        android.content.SharedPreferences preferences = context.getSharedPreferences(
                "madar_v3_database_keys", Context.MODE_PRIVATE);
        String original = preferences.getString(entry, null);
        assertNotNull(original);
        try {
            Assert.assertTrue(preferences.edit().putString(entry, "AQE=" ).commit());
            Assert.assertThrows(IllegalStateException.class,
                    () -> DatabasePassphraseProvider.getOrCreate(context, TEST_DATABASE_NAME));
        } finally {
            Assert.assertTrue(preferences.edit().putString(entry, original).commit());
        }
    }

    @Test
    public void upsertingVisitPreservesPhotoChildAndFailedQueueInsertRollsBackStatus() {
        String machineId = UUID.randomUUID().toString();
        String visitId = UUID.randomUUID().toString();
        String photoId = UUID.randomUUID().toString();
        long now = System.currentTimeMillis();
        database.dao().upsertMachine(new MachineEntity(machineId, "TEST-001", "ماكينة صناعية", null, null, 0, now));
        VisitEntity invalidInitial = new VisitEntity(visitId, machineId, "completed", "service_completed",
                null, now, now, 0);
        Assert.assertThrows(IllegalStateException.class, () -> database.dao().createPlannedVisit(invalidInitial));
        Assert.assertNull(database.dao().findVisit(visitId));
        VisitEntity planned = new VisitEntity(visitId, machineId, "planned", "not_started", null, now, null, 0);
        database.dao().createPlannedVisit(planned);
        database.dao().upsertPhoto(new PhotoEntity(photoId, visitId, "capture-staging/test.jpg", "capturing", null, "before", now));

        VisitEntity started = new VisitEntity(visitId, machineId, "in_progress", "not_started", null, now, null, 0);
        QueuedOperationEntity original = new QueuedOperationEntity(UUID.randomUUID().toString(), "visit.started",
                visitId, "encrypted-test-payload", "pending", now, 0);
        database.dao().transitionVisitAndOperation("planned", started, original);
        assertNotNull(database.dao().findPhoto(photoId));
        assertEquals("in_progress", database.dao().findVisit(visitId).status);

        VisitEntity completed = new VisitEntity(visitId, machineId, "completed", "service_completed", null, now, now, 0);
        QueuedOperationEntity duplicateId = new QueuedOperationEntity(original.id, "visit.completed", visitId,
                "different-encrypted-payload", "pending", now + 1, 0);
        Assert.assertThrows(RuntimeException.class,
                () -> database.dao().transitionVisitAndOperation("in_progress", completed, duplicateId));
        assertEquals("in_progress", database.dao().findVisit(visitId).status);
        assertNotNull(database.dao().findPhoto(photoId));
        assertEquals(1, database.dao().countPendingOperations());

        QueuedOperationEntity staleOperation = new QueuedOperationEntity(UUID.randomUUID().toString(),
                "visit.started", visitId, "encrypted-stale-payload", "pending", now + 2, 0);
        Assert.assertThrows(IllegalStateException.class,
                () -> database.dao().transitionVisitAndOperation("planned", started, staleOperation));
        assertEquals("in_progress", database.dao().findVisit(visitId).status);
        assertEquals(1, database.dao().countPendingOperations());
    }

    @Test
    public void encryptedPhotoRoundTripsAndRejectsTampering() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File source = File.createTempFile("madar-v3-photo-", ".jpg", context.getCacheDir());
        File encrypted = new File(context.getFilesDir(), "test-photo-" + UUID.randomUUID() + ".enc");
        File tampered = new File(context.getFilesDir(), "test-photo-" + UUID.randomUUID() + ".enc");
        byte[] sourceBytes = "synthetic-pixel-data-for-encryption-check".getBytes(StandardCharsets.UTF_8);
        try {
            try (FileOutputStream output = new FileOutputStream(source)) { output.write(sourceBytes); }
            String sourceDigest = toHex(MessageDigest.getInstance("SHA-256").digest(sourceBytes));
            String encryptionDigest = LocalCipher.encryptFile(context, source, encrypted);
            assertEquals(sourceDigest, encryptionDigest);
            assertEquals(sourceDigest, LocalCipher.decryptFileSha256(context, encrypted));
            byte[] uploadBytes = LocalCipher.decryptPhotoBytes(context, encrypted);
            Assert.assertArrayEquals(sourceBytes, uploadBytes);
            java.util.Arrays.fill(uploadBytes, (byte) 0);

            try (FileInputStream input = new FileInputStream(encrypted);
                 FileOutputStream output = new FileOutputStream(tampered)) {
                byte[] copyBuffer = new byte[1024];
                int count;
                while ((count = input.read(copyBuffer)) != -1) output.write(copyBuffer, 0, count);
                java.util.Arrays.fill(copyBuffer, (byte) 0);
            }
            try (RandomAccessFile file = new RandomAccessFile(tampered, "rw")) {
                long offset = file.length() - 1;
                file.seek(offset);
                int lastByte = file.read();
                file.seek(offset);
                file.write(lastByte ^ 0x01);
            }
            Assert.assertThrows(Exception.class, () -> LocalCipher.decryptFileSha256(context, tampered));
        } finally {
            source.delete();
            encrypted.delete();
            tampered.delete();
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder result = new StringBuilder();
        for (byte value : bytes) result.append(String.format(Locale.ROOT, "%02x", value));
        return result.toString();
    }
}
