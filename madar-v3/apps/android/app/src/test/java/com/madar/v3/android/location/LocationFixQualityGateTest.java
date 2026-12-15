package com.madar.v3.android.location;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

public final class LocationFixQualityGateTest {
    private static final long WINDOW_MS = 60_000L;

    @Test
    public void preciseSatelliteFixIsAcceptedImmediatelyAtTheFifteenMeterLimit() {
        LocationFixQualityGate gate = new LocationFixQualityGate(WINDOW_MS);
        gate.begin(0);

        LocationFixQualityGate.Result result = gate.onFix(fix("gps", 15f, 1_000), 2_000);

        assertEquals(LocationFixQualityGate.Decision.PRECISE_GPS, result.decision);
        assertEquals(15f, result.acceptedFix.accuracyMeters, 0f);
    }

    @Test
    public void networkOrLessPreciseSatelliteFixWaitsForTheWholeFallbackWindow() {
        LocationFixQualityGate gate = new LocationFixQualityGate(WINDOW_MS);
        gate.begin(0);

        LocationFixQualityGate.Result network = gate.onFix(fix("network", 4f, 1_000), 1_000);
        LocationFixQualityGate.Result coarseGps = gate.onFix(fix("gps", 15.1f, 2_000), 2_000);
        LocationFixQualityGate.Result beforeDeadline = gate.onFallbackTimeout(WINDOW_MS - 1);

        assertEquals(LocationFixQualityGate.Decision.WAIT_FOR_PRECISE_GPS, network.decision);
        assertEquals(LocationFixQualityGate.Decision.WAIT_FOR_PRECISE_GPS, coarseGps.decision);
        assertEquals(LocationFixQualityGate.Decision.WAIT_FOR_PRECISE_GPS, beforeDeadline.decision);
        assertNull(beforeDeadline.acceptedFix);
    }

    @Test
    public void bestMeasuredFallbackIsAcceptedOnlyAfterTimeoutAndWindowRestarts() {
        LocationFixQualityGate gate = new LocationFixQualityGate(WINDOW_MS);
        gate.begin(100);
        gate.onFix(fix("network", 25f, 1_000), 1_000);
        gate.onFix(fix("gps", 80f, 2_000), 2_000);
        gate.onFix(fix("network", 12f, 3_000), 3_000);

        LocationFixQualityGate.Result result = gate.onFallbackTimeout(100 + WINDOW_MS);

        assertEquals(LocationFixQualityGate.Decision.COARSE_FALLBACK, result.decision);
        assertNotNull(result.acceptedFix);
        assertEquals(12f, result.acceptedFix.accuracyMeters, 0f);
        assertEquals("network", result.acceptedFix.source);
        assertEquals(WINDOW_MS, gate.millisUntilFallback(100 + WINDOW_MS));
    }

    @Test
    public void aPreciseFixClearsPendingCoarseCandidatesAndRestartsTheWindow() {
        LocationFixQualityGate gate = new LocationFixQualityGate(WINDOW_MS);
        gate.begin(0);
        gate.onFix(fix("network", 6f, 1_000), 1_000);

        LocationFixQualityGate.Result precise = gate.onFix(fix("gps", 10f, 2_000), 2_000);
        LocationFixQualityGate.Result timeout = gate.onFallbackTimeout(2_000 + WINDOW_MS);

        assertEquals(LocationFixQualityGate.Decision.PRECISE_GPS, precise.decision);
        assertEquals(LocationFixQualityGate.Decision.WAIT_FOR_PRECISE_GPS, timeout.decision);
        assertNull(timeout.acceptedFix);
    }

    @Test
    public void mockAndInvalidFixesAreNeverRetainedAsFallbacks() {
        LocationFixQualityGate gate = new LocationFixQualityGate(WINDOW_MS);
        gate.begin(0);

        assertEquals(LocationFixQualityGate.Decision.REJECT_MOCK,
                gate.onFix(new LocationFixQualityGate.Fix(30, 31, 1, 1_000, 1_000, "gps", true), 1_000).decision);
        assertEquals(LocationFixQualityGate.Decision.REJECT_INVALID,
                gate.onFix(new LocationFixQualityGate.Fix(95, 31, 1, 1_500, 1_500, "network", false), 1_500).decision);
        assertEquals(LocationFixQualityGate.Decision.WAIT_FOR_PRECISE_GPS,
                gate.onFallbackTimeout(WINDOW_MS).decision);
    }

    @Test
    public void staleFixIsRejectedEvenWhenItsCoordinatesAndAccuracyLookValid() {
        LocationFixQualityGate gate = new LocationFixQualityGate(WINDOW_MS);
        gate.begin(0);
        LocationFixQualityGate.Fix stale = new LocationFixQualityGate.Fix(
                30.0444, 31.2357, 5f, 1_000, 1_000, "gps", false);

        LocationFixQualityGate.Result result = gate.onFix(stale,
                LocationFixQualityGate.MAX_FIX_AGE_MILLIS + 1_001);

        assertEquals(LocationFixQualityGate.Decision.REJECT_INVALID, result.decision);
        assertNull(result.acceptedFix);
    }

    @Test
    public void aCoarseFixArrivingAfterTheDeadlineCanBeAcceptedWithoutAnExtraWait() {
        LocationFixQualityGate gate = new LocationFixQualityGate(WINDOW_MS);
        gate.begin(0);

        LocationFixQualityGate.Result result = gate.onFix(fix("network", 40f, 70_000), 70_000);

        assertEquals(LocationFixQualityGate.Decision.COARSE_FALLBACK, result.decision);
        assertEquals(40f, result.acceptedFix.accuracyMeters, 0f);
    }

    private static LocationFixQualityGate.Fix fix(String source, float accuracy, long recordedAt) {
        return new LocationFixQualityGate.Fix(30.0444, 31.2357, accuracy, recordedAt, recordedAt, source, false);
    }
}
