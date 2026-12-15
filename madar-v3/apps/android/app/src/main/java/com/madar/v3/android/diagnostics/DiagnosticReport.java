package com.madar.v3.android.diagnostics;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

/** Builds a privacy-limited report; user text is reviewed and sanitized before serialization. */
public final class DiagnosticReport {
    private static final Set<String> ROLES = new HashSet<>(Arrays.asList("rep", "admin"));
    private static final Set<String> ERRORS = new HashSet<>(Arrays.asList(
            "APP_INIT_FAILED", "API_UNAVAILABLE", "AUTH_NOT_CONFIGURED", "LOCAL_API_UNAVAILABLE",
            "LOGIN_REJECTED", "QUEUE_SAVE_FAILED", "STORAGE_UNAVAILABLE", "SYNC_FAILED", "UNKNOWN"));
    private static final Pattern[] REDACTIONS = new Pattern[] {
            Pattern.compile("\\bBearer\\b[^\\r\\n,;]*", Pattern.CASE_INSENSITIVE),
            Pattern.compile("\\b(?:password|passwd|token|secret|authorization|api[_ -]?key)\\b[^\\r\\n,;]*", Pattern.CASE_INSENSITIVE),
            Pattern.compile("\\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9_-]{8,}\\b|\\b(?:gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})\\b"),
            Pattern.compile("https?://[^\\s]+", Pattern.CASE_INSENSITIVE),
            Pattern.compile("\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b", Pattern.CASE_INSENSITIVE),
            Pattern.compile("\\b[A-Za-z]:\\\\[^\\r\\n,;]+"),
            Pattern.compile("(?:/Users/|/home/|\\\\\\\\[^\\\\\\s]+\\\\[^\\\\\\s]+\\\\)[^\\r\\n,;]+"),
            Pattern.compile("/(?:data|storage|sdcard|mnt|home|Users|private|var|tmp)/[^\\s,;]+"),
            Pattern.compile("[+-]?\\p{N}{1,2}\\.\\p{N}{4,}\\s*[,;]\\s*[+-]?\\p{N}{1,3}\\.\\p{N}{4,}"),
            Pattern.compile("(?:\\b(?:EGP|USD|EUR|GBP)\\s*[\\p{N},]+(?:[.,]\\p{N}{1,2})?|[\\p{N},]+(?:[.,]\\p{N}{1,2})?\\s*(?:جنيه|جنيهات|EGP|USD|EUR|GBP|\\$|€|£))", Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE),
            Pattern.compile("\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b"),
            Pattern.compile("[\\p{N}]+(?:[.,][\\p{N}]+)?")
    };
    private static final String[] REDACTION_MARKERS = new String[] {
            "[بيانات دخول محذوفة]", "[بيانات دخول محذوفة]", "[رمز محذوف]", "[رابط محذوف]",
            "[بريد محذوف]", "[مسار محذوف]", "[مسار محذوف]", "[مسار محذوف]",
            "[إحداثيات محذوفة]", "[مبلغ محذوف]", "[عنوان محذوف]", "[رقم محذوف]"
    };

    private DiagnosticReport() { }

    public static String sanitizeDescription(String value) {
        if (value == null || value.trim().isEmpty()) return null;
        if (value.length() > 1000) throw new IllegalArgumentException("description is too long");
        String sanitized = value.replaceAll("[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]", " ").trim();
        for (int index = 0; index < REDACTIONS.length; index++) {
            sanitized = REDACTIONS[index].matcher(sanitized)
                    .replaceAll(REDACTION_MARKERS[index]);
        }
        sanitized = sanitized.replaceAll("\\s+", " ").trim();
        if (sanitized.length() > 600) sanitized = sanitized.substring(0, 600);
        return sanitized.isEmpty() ? null : sanitized;
    }

    public static Map<String, Object> create(String role, String appVersion, String architecture, int sdkVersion,
                                             String osVersion, String errorCode, String description,
                                             boolean descriptionReviewed, Integer pendingOperations,
                                             Integer diskFreePercent, boolean localDatabaseAvailable,
                                             String generatedAt) {
        if (!ROLES.contains(role) || appVersion == null || appVersion.length() > 40
                || architecture == null || architecture.length() > 40 || sdkVersion < 1
                || errorCode == null || !ERRORS.contains(errorCode)
                || generatedAt == null || generatedAt.length() > 40
                || (pendingOperations != null && pendingOperations < 0)
                || (diskFreePercent != null && (diskFreePercent < 0 || diskFreePercent > 100))) {
            throw new IllegalArgumentException("diagnostic context is invalid");
        }
        String safeDescription = sanitizeDescription(description);
        if (safeDescription != null && !descriptionReviewed) {
            throw new IllegalArgumentException("description must be reviewed before export");
        }
        String screen = "rep".equals(role) ? "rep_home" : "admin_home";
        String category = categoryFor(errorCode);
        Map<String, Object> report = object(
                "schema", "madar-v3-diagnostic-v1",
                "reportId", UUID.randomUUID().toString(),
                "generatedAt", generatedAt,
                "application", object("code", role, "version", appVersion),
                "device", object("platform", "android", "architecture", architecture,
                        "osVersion", osVersion, "sdkVersion", sdkVersion),
                "services", Arrays.asList(
                        object("name", "v3_api", "state", "disabled"),
                        object("name", "local_room", "state", localDatabaseAvailable ? "available" : "not_initialized")),
                "resources", object("diskFreePercent", diskFreePercent),
                "sync", object("connection", "offline", "pendingOperations", pendingOperations,
                        "appliedOperations", null, "localDrafts", null),
                "checks", Arrays.asList(
                        object("code", "external_connections", "state", "disabled"),
                        object("code", "local_database", "state", localDatabaseAvailable ? "available" : "not_initialized")),
                "recentSteps", Collections.emptyList(),
                "incident", object("screen", screen, "errorCode", errorCode,
                        "descriptionCategory", category, "description", safeDescription,
                        "descriptionReviewed", safeDescription != null && descriptionReviewed),
                "attachmentsIncluded", false,
                "manuallyExported", true);
        return report;
    }

    private static Map<String, Object> object(Object... pairs) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (int index = 0; index < pairs.length; index += 2) {
            result.put((String) pairs[index], pairs[index + 1]);
        }
        return result;
    }

    private static String categoryFor(String errorCode) {
        if ("API_UNAVAILABLE".equals(errorCode) || "AUTH_NOT_CONFIGURED".equals(errorCode)
                || "LOCAL_API_UNAVAILABLE".equals(errorCode)) return "connection";
        if ("LOGIN_REJECTED".equals(errorCode)) return "login";
        if ("SYNC_FAILED".equals(errorCode)) return "sync";
        if ("QUEUE_SAVE_FAILED".equals(errorCode)) return "queue";
        if ("STORAGE_UNAVAILABLE".equals(errorCode)) return "storage";
        return "other";
    }
}
