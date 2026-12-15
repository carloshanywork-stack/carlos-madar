package com.madar.v3.android.diagnostics;

import org.junit.Test;

import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public final class DiagnosticReportTest {
    @Test
    public void diagnosticReportIsAllowlistedAndNeverIncludesAttachmentsOrPersonalDeviceIds() throws Exception {
        Map<String, Object> report = DiagnosticReport.create("rep", "3.0.0-rc.0-test", "arm64-v8a", 36,
                "16", "LOCAL_API_UNAVAILABLE", null, false, 4, 58, true, "2026-12-15T12:00:00Z");
        assertEquals("madar-v3-diagnostic-v1", report.get("schema"));
        assertEquals("rep_home", object(report.get("incident")).get("screen"));
        assertEquals(4, object(report.get("sync")).get("pendingOperations"));
        assertEquals(58, object(report.get("resources")).get("diskFreePercent"));
        assertEquals(false, report.get("attachmentsIncluded"));
        assertEquals(true, report.get("manuallyExported"));
        assertFalse(report.containsKey("serialNumber"));
        assertFalse(report.containsKey("coordinates"));
        assertFalse(report.containsKey("attachments"));
    }

    @Test
    public void freeTextRequiresReviewAndScrubsSecretsContactsCoordinatesAmountsPhonesAndPaths() throws Exception {
        String text = "token=syntheticsecret; https://private.example; user@example.test; "
                + "30.0444,31.2357; 01012345678; 2400 EGP; C:\\Users\\Test User\\local.db; "
                + "/data/user/0/com.madar.v3/cache/private.db";
        assertThrows(IllegalArgumentException.class, () -> DiagnosticReport.create("rep", "3.0.0-test", "arm64", 36,
                "16", "UNKNOWN", text, false, 0, 80, true, "2026-12-15T12:00:00Z"));
        Map<String, Object> report = DiagnosticReport.create("rep", "3.0.0-test", "arm64", 36,
                "16", "UNKNOWN", text, true, 0, 80, true, "2026-12-15T12:00:00Z");
        String output = report.toString();
        for (String sentinel : new String[]{"syntheticsecret", "private.example", "user@example.test", "30.0444", "31.2357", "01012345678", "2400 EGP", "C:\\Users\\Test User", "/data/user/0/com.madar.v3"}) {
            assertFalse("private value remained: " + sentinel, output.contains(sentinel));
        }
        assertTrue((Boolean) object(report.get("incident")).get("descriptionReviewed"));
        assertNotNull(object(report.get("incident")).get("description"));
    }

    @Test
    public void freeTextRedactsUnlabeledNumbersAndDoesNotPretendUnknownCountersAreZero() throws Exception {
        assertNull(DiagnosticReport.sanitizeDescription("  "));
        Map<String, Object> report = DiagnosticReport.create("admin", "3.0.0-test", "x86_64", 36,
                "16", "UNKNOWN", "failed with 4321 items", true, null, null, false, "2026-12-15T12:00:00Z");
        assertTrue(((String) object(report.get("incident")).get("description")).contains("رقم محذوف"));
        assertNull(object(report.get("sync")).get("pendingOperations"));
        assertNull(object(report.get("resources")).get("diskFreePercent"));
    }

    @Test
    public void invalidCodesCountsAndOversizedDescriptionsFailClosed() throws Exception {
        assertThrows(IllegalArgumentException.class, () -> DiagnosticReport.create("rep", "3", "arm64", 36,
                "16", "FREE_FORM", null, false, 0, 50, true, "2026-12-15T12:00:00Z"));
        assertThrows(IllegalArgumentException.class, () -> DiagnosticReport.create("rep", "3", "arm64", 36,
                "16", "UNKNOWN", null, false, -1, 50, true, "2026-12-15T12:00:00Z"));
        assertThrows(IllegalArgumentException.class, () -> DiagnosticReport.create("rep", "3", "arm64", 36,
                "16", "UNKNOWN", "x".repeat(1001), true, 0, 101, true, "2026-12-15T12:00:00Z"));
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> object(Object value) {
        return (Map<String, Object>) value;
    }
}
