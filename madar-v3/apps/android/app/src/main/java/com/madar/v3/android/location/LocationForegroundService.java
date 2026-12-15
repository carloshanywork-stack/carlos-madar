package com.madar.v3.android.location;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.madar.v3.android.BuildConfig;
import com.madar.v3.android.R;
import com.madar.v3.android.data.DutySessionEntity;
import com.madar.v3.android.data.GpsPointEntity;
import com.madar.v3.android.data.QueuedOperationEntity;
import com.madar.v3.android.data.V3Database;
import com.madar.v3.android.security.LocalCipher;

import org.json.JSONObject;

import java.util.List;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class LocationForegroundService extends Service {
    public static final String ACTION_START = "com.madar.v3.action.START_DUTY_LOCATION";
    public static final String ACTION_STOP = "com.madar.v3.action.STOP_DUTY_LOCATION";
    public static final String EXTRA_SESSION_ID = "session_id";
    private static final String CHANNEL_ID = "madar-v3-duty-location";
    private static final String TRACKING_PREFS = "madar_v3_location";
    private static final int NOTIFICATION_ID = 417;
    private static final long PRECISE_GPS_WAIT_WINDOW_MS = 60_000L;

    private final ExecutorService databaseExecutor = Executors.newSingleThreadExecutor();
    private final LocationFixQualityGate fixQualityGate = new LocationFixQualityGate(PRECISE_GPS_WAIT_WINDOW_MS);
    private LocationManager locationManager;
    private HandlerThread locationThread;
    private Handler locationHandler;
    private LocationListener locationListener;
    private final Set<String> registeredProviders = new HashSet<>();
    private volatile boolean locationProviderAvailable;
    private volatile String sessionId;
    private final Runnable fallbackTimeout = this::handleFallbackTimeout;

    @Override
    public void onCreate() {
        super.onCreate();
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        locationThread = new HandlerThread("madar-v3-location");
        locationThread.start();
        locationHandler = new Handler(locationThread.getLooper());
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!"rep".equals(BuildConfig.APP_ROLE)) {
            recordTrackingStatus("role_not_supported");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopLocationUpdates();
            if (locationHandler != null) locationHandler.removeCallbacks(fallbackTimeout);
            fixQualityGate.reset();
            sessionId = null;
            stopForeground(STOP_FOREGROUND_REMOVE);
            recordTrackingStatus("stopped");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (intent != null && ACTION_START.equals(intent.getAction())) {
            sessionId = intent.getStringExtra(EXTRA_SESSION_ID);
        }
        if (!hasLocationPermission()) {
            recordTrackingStatus("permission_required");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        try {
            startLocationNotification();
            recordTrackingStatus("starting");
        } catch (SecurityException | IllegalStateException failure) {
            recordTrackingStatus("start_failed");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        databaseExecutor.execute(() -> {
            try {
                DutySessionEntity active = V3Database.get(getApplicationContext()).dao().activeDutySession();
                if (active == null || (sessionId != null && !sessionId.equals(active.id))) {
                    recordTrackingStatus("no_active_duty");
                    stopSelf(startId);
                    return;
                }
                sessionId = active.id;
                fixQualityGate.begin(SystemClock.elapsedRealtime());
                boolean hasProvider = requestAvailableProviders();
                scheduleFallbackTimeout();
                if (hasProvider) recordTrackingStatus("waiting_for_precise_location");
            } catch (RuntimeException failure) {
                recordTrackingStatus("storage_error");
                stopSelf(startId);
            }
        });
        return START_STICKY;
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private synchronized boolean requestAvailableProviders() {
        if (!hasLocationPermission()) {
            recordTrackingStatus("permission_required");
            return false;
        }
        if (locationManager == null) {
            locationProviderAvailable = false;
            recordTrackingStatus("no_location_provider");
            return false;
        }
        if (locationListener == null) locationListener = new LocationListener() {
            @Override public void onLocationChanged(@NonNull Location location) {
                considerLocationFix(location);
            }
            @Override public void onProviderEnabled(@NonNull String provider) {
                if (LocationManager.GPS_PROVIDER.equals(provider)
                        && ContextCompat.checkSelfPermission(LocationForegroundService.this,
                        Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return;
                if (registerProvider(provider)) {
                    recordTrackingStatus("waiting_for_precise_location");
                    scheduleFallbackTimeout();
                }
            }
            @Override public void onProviderDisabled(@NonNull String provider) {
                boolean available;
                synchronized (LocationForegroundService.this) {
                    registeredProviders.remove(provider);
                    locationProviderAvailable = !registeredProviders.isEmpty();
                    available = locationProviderAvailable;
                }
                if (!available) recordTrackingStatus("no_location_provider");
            }
        };
        try {
            List<String> providers = locationManager.getProviders(true);
            boolean requested = false;
            boolean fineLocation = ContextCompat.checkSelfPermission(this,
                    Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
            for (String provider : providers) {
                if (!LocationManager.GPS_PROVIDER.equals(provider) && !LocationManager.NETWORK_PROVIDER.equals(provider)) continue;
                if (LocationManager.GPS_PROVIDER.equals(provider) && !fineLocation) continue;
                requested = registerProvider(provider) || requested;
            }
            locationProviderAvailable = !registeredProviders.isEmpty();
            requested = locationProviderAvailable || requested;
            recordTrackingStatus(requested ? "waiting_for_precise_location" : "no_location_provider");
            return requested;
        } catch (SecurityException ignored) {
            locationListener = null;
            registeredProviders.clear();
            locationProviderAvailable = false;
            recordTrackingStatus("permission_required");
            return false;
        }
    }

    private synchronized boolean registerProvider(String provider) {
        if (registeredProviders.contains(provider)) return true;
        if (LocationManager.GPS_PROVIDER.equals(provider)
                && ContextCompat.checkSelfPermission(this,
                Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return false;
        try {
            locationManager.requestLocationUpdates(provider, 5_000L, 0f, locationListener, locationThread.getLooper());
            registeredProviders.add(provider);
            locationProviderAvailable = true;
            return true;
        } catch (SecurityException ignored) {
            recordTrackingStatus("permission_required");
            return false;
        }
    }

    private void considerLocationFix(Location location) {
        String provider = location.getProvider();
        String source = LocationManager.GPS_PROVIDER.equals(provider) ? "gps"
                : LocationManager.NETWORK_PROVIDER.equals(provider) ? "network" : null;
        if (source == null) return;
        float accuracy = location.hasAccuracy() ? location.getAccuracy() : Float.MAX_VALUE;
        long recordedAt = location.getTime() > 0 ? location.getTime() : System.currentTimeMillis();
        long elapsedRealtimeMillis = location.getElapsedRealtimeNanos() > 0
                ? location.getElapsedRealtimeNanos() / 1_000_000L : -1;
        boolean mock = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                ? location.isMock() : location.isFromMockProvider();
        LocationFixQualityGate.Fix fix = new LocationFixQualityGate.Fix(location.getLatitude(),
                location.getLongitude(), accuracy, recordedAt, elapsedRealtimeMillis, source, mock);
        LocationFixQualityGate.Result result = fixQualityGate.onFix(fix, SystemClock.elapsedRealtime());
        if (result.acceptedFix != null) {
            if (locationHandler != null) locationHandler.removeCallbacks(fallbackTimeout);
            persistPoint(result.acceptedFix, result.decision);
            scheduleFallbackTimeout();
        } else if (result.decision == LocationFixQualityGate.Decision.REJECT_MOCK) {
            recordTrackingStatus("mock_location_rejected");
        } else if (result.decision == LocationFixQualityGate.Decision.WAIT_FOR_PRECISE_GPS) {
            recordTrackingStatus("waiting_for_precise_location");
        }
    }

    private void scheduleFallbackTimeout() {
        if (locationHandler == null || sessionId == null) return;
        locationHandler.removeCallbacks(fallbackTimeout);
        long delay = fixQualityGate.millisUntilFallback(SystemClock.elapsedRealtime());
        locationHandler.postDelayed(fallbackTimeout, Math.max(1L, delay));
    }

    private void handleFallbackTimeout() {
        if (sessionId == null) return;
        LocationFixQualityGate.Result result = fixQualityGate.onFallbackTimeout(SystemClock.elapsedRealtime());
        if (result.acceptedFix != null) {
            persistPoint(result.acceptedFix, result.decision);
        } else if (!locationProviderAvailable) {
            recordTrackingStatus("no_location_provider");
            requestAvailableProviders();
            if (!locationProviderAvailable) {
                scheduleFallbackTimeout();
                return;
            }
            recordTrackingStatus("waiting_for_precise_location");
        } else {
            recordTrackingStatus("waiting_for_precise_location");
        }
        scheduleFallbackTimeout();
    }

    private void persistPoint(LocationFixQualityGate.Fix fix, LocationFixQualityGate.Decision decision) {
        String activeSession = sessionId;
        if (activeSession == null) return;
        databaseExecutor.execute(() -> {
            try {
                V3Database db = V3Database.get(getApplicationContext());
                DutySessionEntity duty = db.dao().activeDutySession();
                if (duty == null || !activeSession.equals(duty.id)) return;
                String pointId = UUID.randomUUID().toString();
                GpsPointEntity point = new GpsPointEntity(pointId, activeSession, fix.latitude,
                        fix.longitude, fix.accuracyMeters, fix.recordedAtMillis, false);
                JSONObject payload = new JSONObject();
                payload.put("pointId", pointId);
                payload.put("sessionId", activeSession);
                payload.put("latitude", fix.latitude);
                payload.put("longitude", fix.longitude);
                payload.put("accuracyMeters", fix.accuracyMeters);
                payload.put("recordedAt", fix.recordedAtMillis);
                payload.put("source", fix.source);
                String operationId = UUID.randomUUID().toString();
                QueuedOperationEntity operation = new QueuedOperationEntity(operationId, "gps.point.record",
                        pointId, LocalCipher.encryptText(getApplicationContext(), payload.toString()),
                        "pending", fix.recordedAtMillis, 0);
                db.dao().saveGpsPointAndOperation(point, operation);
                recordTrackingStatus(decision == LocationFixQualityGate.Decision.PRECISE_GPS
                        ? "recording_precise" : "recording_approximate");
            } catch (Exception ignored) {
                recordTrackingStatus("storage_error");
                // Keep the service alive. The encrypted operation and point are committed together or not at all.
            }
        });
    }

    private void recordTrackingStatus(String status) {
        getSharedPreferences(TRACKING_PREFS, MODE_PRIVATE).edit()
                .putString("status", status)
                .putLong("updatedAt", System.currentTimeMillis())
                .apply();
    }

    private void startLocationNotification() {
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle(getString(R.string.app_name))
                .setContentText("تسجيل مسار الدوام مفعل")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .build();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "تتبع دوام MADAR V3", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("تنبيه دائم أثناء جلسة الدوام التي بدأها المندوب");
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private void stopLocationUpdates() {
        if (locationListener != null && locationManager != null) {
            try { locationManager.removeUpdates(locationListener); } catch (SecurityException ignored) { }
        }
        locationListener = null;
        synchronized (this) {
            registeredProviders.clear();
            locationProviderAvailable = false;
        }
    }

    @Override
    public void onDestroy() {
        stopLocationUpdates();
        if (locationHandler != null) locationHandler.removeCallbacks(fallbackTimeout);
        fixQualityGate.reset();
        sessionId = null;
        if (locationThread != null) locationThread.quitSafely();
        databaseExecutor.shutdown();
        super.onDestroy();
    }

    @Nullable @Override public IBinder onBind(Intent intent) { return null; }
}
