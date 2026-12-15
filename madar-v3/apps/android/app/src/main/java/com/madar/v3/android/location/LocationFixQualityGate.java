package com.madar.v3.android.location;

/**
 * Keeps low-quality fixes pending while the device has time to obtain a precise
 * satellite fix, then permits the best measured fallback after the configured
 * acquisition window.
 */
public final class LocationFixQualityGate {
    public static final float PRECISE_GPS_MAX_ACCURACY_METERS = 15f;
    public static final long MAX_FIX_AGE_MILLIS = 120_000L;

    public enum Decision {
        REJECT_INVALID,
        REJECT_MOCK,
        WAIT_FOR_PRECISE_GPS,
        PRECISE_GPS,
        COARSE_FALLBACK
    }

    public static final class Fix {
        public final double latitude;
        public final double longitude;
        public final float accuracyMeters;
        public final long recordedAtMillis;
        public final long elapsedRealtimeMillis;
        public final String source;
        public final boolean mock;

        public Fix(double latitude, double longitude, float accuracyMeters,
                   long recordedAtMillis, long elapsedRealtimeMillis, String source, boolean mock) {
            this.latitude = latitude;
            this.longitude = longitude;
            this.accuracyMeters = accuracyMeters;
            this.recordedAtMillis = recordedAtMillis;
            this.elapsedRealtimeMillis = elapsedRealtimeMillis;
            this.source = source;
            this.mock = mock;
        }

        private boolean isValid(long nowElapsedRealtimeMillis) {
            return Double.isFinite(latitude) && latitude >= -90 && latitude <= 90
                    && Double.isFinite(longitude) && longitude >= -180 && longitude <= 180
                    && Float.isFinite(accuracyMeters) && accuracyMeters >= 0 && accuracyMeters <= 100_000
                    && recordedAtMillis > 0 && elapsedRealtimeMillis >= 0
                    && elapsedRealtimeMillis <= nowElapsedRealtimeMillis
                    && nowElapsedRealtimeMillis - elapsedRealtimeMillis <= MAX_FIX_AGE_MILLIS
                    && ("gps".equals(source) || "network".equals(source));
        }
    }

    public static final class Result {
        public final Decision decision;
        public final Fix acceptedFix;

        private Result(Decision decision, Fix acceptedFix) {
            this.decision = decision;
            this.acceptedFix = acceptedFix;
        }
    }

    private final long fallbackWindowMillis;
    private long fallbackDeadlineElapsedMillis = -1;
    private Fix bestFallback;

    public LocationFixQualityGate(long fallbackWindowMillis) {
        if (fallbackWindowMillis <= 0) throw new IllegalArgumentException("fallbackWindowMillis must be positive");
        this.fallbackWindowMillis = fallbackWindowMillis;
    }

    public synchronized void begin(long elapsedRealtimeMillis) {
        requireElapsedTime(elapsedRealtimeMillis);
        fallbackDeadlineElapsedMillis = safeDeadline(elapsedRealtimeMillis);
        bestFallback = null;
    }

    public synchronized Result onFix(Fix fix, long elapsedRealtimeMillis) {
        requireElapsedTime(elapsedRealtimeMillis);
        if (fix == null || !fix.isValid(elapsedRealtimeMillis)) return new Result(Decision.REJECT_INVALID, null);
        if (fix.mock) return new Result(Decision.REJECT_MOCK, null);
        ensureStarted(elapsedRealtimeMillis);

        if ("gps".equals(fix.source) && fix.accuracyMeters <= PRECISE_GPS_MAX_ACCURACY_METERS) {
            bestFallback = null;
            fallbackDeadlineElapsedMillis = safeDeadline(elapsedRealtimeMillis);
            return new Result(Decision.PRECISE_GPS, fix);
        }

        if (isBetterFallback(fix, bestFallback)) bestFallback = fix;
        if (elapsedRealtimeMillis >= fallbackDeadlineElapsedMillis) return takeFallback(elapsedRealtimeMillis);
        return new Result(Decision.WAIT_FOR_PRECISE_GPS, null);
    }

    public synchronized Result onFallbackTimeout(long elapsedRealtimeMillis) {
        requireElapsedTime(elapsedRealtimeMillis);
        ensureStarted(elapsedRealtimeMillis);
        if (elapsedRealtimeMillis < fallbackDeadlineElapsedMillis) {
            return new Result(Decision.WAIT_FOR_PRECISE_GPS, null);
        }
        return takeFallback(elapsedRealtimeMillis);
    }

    public synchronized long millisUntilFallback(long elapsedRealtimeMillis) {
        requireElapsedTime(elapsedRealtimeMillis);
        ensureStarted(elapsedRealtimeMillis);
        return Math.max(0, fallbackDeadlineElapsedMillis - elapsedRealtimeMillis);
    }

    public synchronized void reset() {
        fallbackDeadlineElapsedMillis = -1;
        bestFallback = null;
    }

    private Result takeFallback(long elapsedRealtimeMillis) {
        Fix accepted = bestFallback;
        bestFallback = null;
        fallbackDeadlineElapsedMillis = safeDeadline(elapsedRealtimeMillis);
        if (accepted == null) return new Result(Decision.WAIT_FOR_PRECISE_GPS, null);
        return new Result(Decision.COARSE_FALLBACK, accepted);
    }

    private void ensureStarted(long elapsedRealtimeMillis) {
        if (fallbackDeadlineElapsedMillis < 0) begin(elapsedRealtimeMillis);
    }

    private long safeDeadline(long elapsedRealtimeMillis) {
        if (Long.MAX_VALUE - elapsedRealtimeMillis < fallbackWindowMillis) return Long.MAX_VALUE;
        return elapsedRealtimeMillis + fallbackWindowMillis;
    }

    private static boolean isBetterFallback(Fix candidate, Fix current) {
        return current == null || candidate.accuracyMeters < current.accuracyMeters
                || (candidate.accuracyMeters == current.accuracyMeters
                && candidate.recordedAtMillis > current.recordedAtMillis);
    }

    private static void requireElapsedTime(long value) {
        if (value < 0) throw new IllegalArgumentException("elapsedRealtimeMillis must not be negative");
    }
}
