package com.madar.v3.android.sync;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import com.madar.v3.android.BuildConfig;
import com.madar.v3.android.security.LocalCipher;

import java.util.concurrent.TimeUnit;

public final class SyncScheduler {
    public static final String PREFS_NAME = "madar_v3_transport";
    public static final String KEY_ENDPOINT = "approved_v3_endpoint";
    public static final String KEY_ENCRYPTED_TOKEN = "encrypted_session_bearer_token";
    public static final String KEY_DEVICE_ID = "device_id";
    public static final String KEY_PULL_CURSOR = "sync_pull_cursor";
    public static final String KEY_LAST_SYNC_STATUS = "last_sync_status";
    public static final String KEY_LAST_SYNC_AT = "last_sync_at";
    public static final String KEY_LAST_SYNC_APPLIED = "last_sync_applied";
    public static final String KEY_LAST_SYNC_CONFLICTS = "last_sync_conflicts";

    private static final String UNIQUE_SYNC_WORK = "madar-v3-rep-sync";
    private static final String UNIQUE_PERIODIC_WORK = "madar-v3-rep-sync-periodic";

    private SyncScheduler() {}

    public static void saveApprovedEndpointAndSession(Context context, String endpoint,
                                                      String bearerToken, String deviceId) throws Exception {
        if (!V3SyncTransport.isAllowedEndpoint(endpoint, BuildConfig.DEBUG)) {
            throw new IllegalArgumentException("ENDPOINT_REJECTED");
        }
        String encryptedToken = (bearerToken == null || bearerToken.trim().isEmpty())
                ? null
                : LocalCipher.encryptText(context.getApplicationContext(), bearerToken.trim());
        SharedPreferences.Editor editor = context.getApplicationContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_ENDPOINT, endpoint.trim());
        if (encryptedToken != null) {
            editor.putString(KEY_ENCRYPTED_TOKEN, encryptedToken);
        } else {
            editor.remove(KEY_ENCRYPTED_TOKEN);
        }
        if (deviceId != null && !deviceId.trim().isEmpty()) {
            editor.putString(KEY_DEVICE_ID, deviceId.trim());
        }
        // Remove any legacy plaintext token key if present
        editor.remove("session_bearer_token");
        editor.apply();
    }

    public static void clearSession(Context context) {
        context.getApplicationContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .remove(KEY_ENCRYPTED_TOKEN)
                .remove("session_bearer_token")
                .apply();
    }

    public static String readDecryptedToken(Context context) {
        SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String encrypted = prefs.getString(KEY_ENCRYPTED_TOKEN, null);
        if (encrypted == null || encrypted.isEmpty()) return null;
        try {
            return LocalCipher.decryptText(context.getApplicationContext(), encrypted);
        } catch (Exception ignored) {
            return null;
        }
    }

    public static void enqueue(Context context) {
        Constraints constraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();
        OneTimeWorkRequest work = new OneTimeWorkRequest.Builder(SyncQueueWorker.class)
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build();
        WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniqueWork(UNIQUE_SYNC_WORK, ExistingWorkPolicy.KEEP, work);
    }

    public static void enqueuePeriodic(Context context) {
        Constraints constraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();
        PeriodicWorkRequest work = new PeriodicWorkRequest.Builder(SyncQueueWorker.class, 15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build();
        WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniquePeriodicWork(UNIQUE_PERIODIC_WORK, ExistingPeriodicWorkPolicy.KEEP, work);
    }
}