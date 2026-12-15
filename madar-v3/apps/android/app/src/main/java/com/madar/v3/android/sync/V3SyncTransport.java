package com.madar.v3.android.sync;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

public final class V3SyncTransport {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 15_000;
    private static final int MAX_RESPONSE_BYTES = 512 * 1024;
    private static final int UPLOAD_CHUNK_BYTES = 256 * 1024;

    public static final class PushResult {
        public final int statusCode;
        public final String state;
        public final boolean retryable;
        public final String errorCode;
        public final String operationId;

        public PushResult(int statusCode, String state, boolean retryable, String errorCode) {
            this(statusCode, state, retryable, errorCode, null);
        }

        public PushResult(int statusCode, String state, boolean retryable, String errorCode, String operationId) {
            this.statusCode = statusCode;
            this.state = state;
            this.retryable = retryable;
            this.errorCode = errorCode;
            this.operationId = operationId;
        }
    }

    public static final class PullResult {
        public final int statusCode;
        public final boolean ok;
        public final boolean retryable;
        public final String nextCursor;
        public final JSONArray events;
        public final String errorCode;

        public PullResult(int statusCode, boolean ok, boolean retryable, String nextCursor, JSONArray events, String errorCode) {
            this.statusCode = statusCode;
            this.ok = ok;
            this.retryable = retryable;
            this.nextCursor = nextCursor;
            this.events = events;
            this.errorCode = errorCode;
        }
    }

    public static final class WorkListResult {
        public final int statusCode;
        public final boolean ok;
        public final boolean retryable;
        public final JSONArray items;
        public final String nextCursor;
        public final String errorCode;

        public WorkListResult(int statusCode, boolean ok, boolean retryable, JSONArray items, String nextCursor, String errorCode) {
            this.statusCode = statusCode;
            this.ok = ok;
            this.retryable = retryable;
            this.items = items;
            this.nextCursor = nextCursor;
            this.errorCode = errorCode;
        }
    }

    public static final class FileUploadResult {
        public final int statusCode;
        public final boolean ok;
        public final boolean retryable;
        public final String fileId;
        public final String errorCode;

        public FileUploadResult(int statusCode, boolean ok, boolean retryable, String fileId, String errorCode) {
            this.statusCode = statusCode;
            this.ok = ok;
            this.retryable = retryable;
            this.fileId = fileId;
            this.errorCode = errorCode;
        }
    }

    public static boolean isAllowedEndpoint(String rawEndpoint, boolean allowDebugLoopback) {
        if (rawEndpoint == null) return false;
        String trimmed = rawEndpoint.trim();
        if (trimmed.isEmpty()) return false;
        try {
            URI uri = URI.create(trimmed);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null) return false;
            if ("https".equalsIgnoreCase(scheme)) {
                return true;
            }
            if (allowDebugLoopback && "http".equalsIgnoreCase(scheme)) {
                return "127.0.0.1".equals(host) || "10.0.2.2".equals(host);
            }
            return false;
        } catch (IllegalArgumentException ignored) {
            return false;
        }
    }

    public static String mapLocalCommand(String localOperationType) {
        if (localOperationType == null) return null;
        switch (localOperationType) {
            case "duty.started":
            case "gps.duty.start":
                return "gps.duty.start";
            case "duty.ended":
            case "gps.duty.stop":
                return "gps.duty.stop";
            case "gps.point":
            case "gps.point.record":
            case "gps.points.append":
                return "gps.points.append";
            case "visit.started":
            case "maintenance.visit.start":
                return "maintenance.visit.start";
            case "visit.completed":
            case "maintenance.visit.finish":
                return "maintenance.visit.finish";
            case "visit.photo.captured":
                return "file.upload.required";
            default:
                return null;
        }
    }

    public static String mapEntityType(String command) {
        if (command == null) return "operation";
        switch (command) {
            case "gps.duty.start":
            case "gps.duty.stop":
            case "gps.points.append":
                return "duty_session";
            case "maintenance.visit.start":
            case "maintenance.visit.finish":
                return "visit";
            default:
                return "operation";
        }
    }

    public static String buildPushBatchBody(String operationId, String command, String entityType,
                                            String entityId, long baseVersion, String payloadJson, String occurredAtIso) {
        String safeEntityType = (entityType == null || entityType.trim().isEmpty()) ? mapEntityType(command) : entityType.trim();
        String safeEntityId = (entityId == null || entityId.trim().isEmpty()) ? operationId : entityId.trim();
        StringBuilder sb = new StringBuilder();
        sb.append("{\"operations\":[{\"command\":\"").append(escapeJson(command)).append("\",");
        sb.append("\"envelope\":{\"operationId\":\"").append(escapeJson(operationId)).append("\"");
        sb.append(",\"entityType\":\"").append(escapeJson(safeEntityType)).append("\"");
        sb.append(",\"entityId\":\"").append(escapeJson(safeEntityId)).append("\"");
        sb.append(",\"schemaVersion\":1");
        if (baseVersion >= 1L) {
            sb.append(",\"baseVersion\":").append(baseVersion);
        } else {
            sb.append(",\"baseVersion\":null");
        }
        sb.append(",\"occurredAt\":\"").append(escapeJson(occurredAtIso)).append("\"},");
        String safePayload = (payloadJson == null || payloadJson.trim().isEmpty()) ? "{}" : payloadJson.trim();
        sb.append("\"payload\":").append(safePayload).append("}]}");
        return sb.toString();
    }

    public static String buildPushBatchBody(String operationId, String command, String deviceId,
                                            long baseVersion, String payloadJson, String occurredAtIso) {
        return buildPushBatchBody(operationId, command, mapEntityType(command), operationId, baseVersion, payloadJson, occurredAtIso);
    }

    public static String buildPushBatchBody(String operationId, String command, String deviceId,
                                            long baseVersion, JSONObject payload, String occurredAtIso) {
        return buildPushBatchBody(operationId, command, deviceId, baseVersion,
                payload == null ? "{}" : payload.toString(), occurredAtIso);
    }

    public static PushResult parsePushBatchResponse(int httpCode, String responseBody, String expectedOperationId) {
        if (httpCode >= 300 && httpCode < 400) {
            return new PushResult(httpCode, "rejected", false, "REDIRECT_REJECTED", expectedOperationId);
        }
        if (httpCode < 200 || httpCode >= 300) {
            boolean retryable = httpCode == 429 || httpCode >= 500;
            return new PushResult(httpCode, retryable ? "retry" : "rejected", retryable, "HTTP_" + httpCode, expectedOperationId);
        }
        String body = responseBody == null ? "" : responseBody;
        if (body.isEmpty()) {
            return new PushResult(httpCode, "retry", true, "INVALID_RESPONSE", expectedOperationId);
        }
        // Check for item-level error inside results array
        if (body.contains("\"error\"")) {
            String code = extractJsonString(body, "code");
            if (code == null || code.isEmpty()) code = "OPERATION_ERROR";
            String statusStr = extractJsonNumber(body, "status");
            int itemStatus = 422;
            if (statusStr != null) {
                try { itemStatus = Integer.parseInt(statusStr); } catch (NumberFormatException ignored) {}
            }
            boolean retryable = itemStatus == 429 || itemStatus >= 500;
            return new PushResult(itemStatus, retryable ? "retry" : "rejected", retryable, code, expectedOperationId);
        }
        String opId = extractJsonString(body, "operationId");
        if (opId == null || !expectedOperationId.equals(opId)) {
            return new PushResult(httpCode, "retry", true, "RECEIPT_MISMATCH", expectedOperationId);
        }
        String outcome = extractJsonString(body, "outcome");
        if (outcome == null || outcome.isEmpty()) {
            outcome = extractJsonString(body, "status");
        }
        if (outcome == null || outcome.isEmpty()) outcome = "applied";
        return new PushResult(httpCode, outcome, false, null, opId);
    }

    private static String escapeJson(String value) {
        if (value == null) return "";
        StringBuilder out = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '\\': out.append("\\\\"); break;
                case '"': out.append("\\\""); break;
                case '\n': out.append("\\n"); break;
                case '\r': out.append("\\r"); break;
                case '\t': out.append("\\t"); break;
                default: out.append(c);
            }
        }
        return out.toString();
    }

    private static String extractJsonString(String json, String key) {
        String needle = "\"" + key + "\"";
        int idx = json.indexOf(needle);
        if (idx < 0) return null;
        int colon = json.indexOf(':', idx + needle.length());
        if (colon < 0) return null;
        int i = colon + 1;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        if (i >= json.length() || json.charAt(i) != '"') return null;
        i++;
        StringBuilder sb = new StringBuilder();
        while (i < json.length()) {
            char c = json.charAt(i);
            if (c == '\\' && i + 1 < json.length()) {
                sb.append(json.charAt(i + 1));
                i += 2;
                continue;
            }
            if (c == '"') return sb.toString();
            sb.append(c);
            i++;
        }
        return null;
    }

    private static String extractJsonNumber(String json, String key) {
        String needle = "\"" + key + "\"";
        int idx = json.indexOf(needle);
        if (idx < 0) return null;
        int colon = json.indexOf(':', idx + needle.length());
        if (colon < 0) return null;
        int i = colon + 1;
        while (i < json.length() && Character.isWhitespace(json.charAt(i))) i++;
        int start = i;
        while (i < json.length() && (Character.isDigit(json.charAt(i)) || json.charAt(i) == '-')) i++;
        return i > start ? json.substring(start, i) : null;
    }

    public static PushResult pushOperation(String endpointBase, String bearerToken, String batchJson,
                                           String expectedOperationId, boolean allowDebugLoopback) {
        if (!isAllowedEndpoint(endpointBase, allowDebugLoopback)) {
            return new PushResult(0, "rejected", false, "ENDPOINT_REJECTED", expectedOperationId);
        }
        if (bearerToken == null || bearerToken.trim().isEmpty()) {
            return new PushResult(401, "deferred", false, "AUTH_TOKEN_MISSING", expectedOperationId);
        }
        HttpURLConnection connection = null;
        try {
            String base = normalizeBase(endpointBase);
            connection = openJsonConnection(base + "/api/v3/sync/push", "POST", bearerToken);
            byte[] payload = batchJson.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(payload);
            }
            int code = connection.getResponseCode();
            if (code >= 300 && code < 400) {
                return new PushResult(code, "rejected", false, "REDIRECT_REJECTED", expectedOperationId);
            }
            InputStream stream = code >= 200 && code < 300 ? connection.getInputStream() : connection.getErrorStream();
            String body = readLimited(stream);
            return parsePushBatchResponse(code, body, expectedOperationId);
        } catch (Exception e) {
            return new PushResult(0, "retry", true, "NETWORK_ERROR", expectedOperationId);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    public static PullResult pullOutcomes(String endpointBase, String bearerToken, String cursor,
                                          int limit, boolean allowDebugLoopback) {
        if (!isAllowedEndpoint(endpointBase, allowDebugLoopback)) {
            return new PullResult(0, false, false, cursor, new JSONArray(), "ENDPOINT_REJECTED");
        }
        if (bearerToken == null || bearerToken.trim().isEmpty()) {
            return new PullResult(401, false, false, cursor, new JSONArray(), "AUTH_TOKEN_MISSING");
        }
        HttpURLConnection connection = null;
        try {
            String base = normalizeBase(endpointBase);
            StringBuilder url = new StringBuilder(base).append("/api/v3/sync/pull?limit=")
                    .append(Math.max(1, Math.min(100, limit)));
            if (cursor != null && !cursor.isEmpty()) {
                url.append("&cursor=").append(URLEncoder.encode(cursor, "UTF-8"));
            }
            connection = openJsonConnection(url.toString(), "GET", bearerToken);
            int code = connection.getResponseCode();
            if (code >= 300 && code < 400) {
                return new PullResult(code, false, false, cursor, new JSONArray(), "REDIRECT_REJECTED");
            }
            InputStream stream = code >= 200 && code < 300 ? connection.getInputStream() : connection.getErrorStream();
            String body = readLimited(stream);
            if (code >= 200 && code < 300) {
                JSONObject json = new JSONObject(body);
                JSONArray events = json.optJSONArray("events");
                String next = json.isNull("nextCursor") ? cursor : json.optString("nextCursor", cursor);
                return new PullResult(code, true, false, next, events == null ? new JSONArray() : events, null);
            }
            boolean retryable = code == 429 || code >= 500;
            return new PullResult(code, false, retryable, cursor, new JSONArray(), "HTTP_" + code);
        } catch (Exception e) {
            return new PullResult(0, false, true, cursor, new JSONArray(), "NETWORK_ERROR");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    public static WorkListResult fetchAssignedWork(String endpointBase, String bearerToken, String cursor,
                                                   int limit, boolean allowDebugLoopback) {
        if (!isAllowedEndpoint(endpointBase, allowDebugLoopback)) {
            return new WorkListResult(0, false, false, new JSONArray(), cursor, "ENDPOINT_REJECTED");
        }
        if (bearerToken == null || bearerToken.trim().isEmpty()) {
            return new WorkListResult(401, false, false, new JSONArray(), cursor, "AUTH_TOKEN_MISSING");
        }
        HttpURLConnection connection = null;
        try {
            String base = normalizeBase(endpointBase);
            StringBuilder url = new StringBuilder(base).append("/api/v3/rep/maintenance-work?limit=")
                    .append(Math.max(1, Math.min(100, limit)));
            if (cursor != null && !cursor.isEmpty()) {
                url.append("&cursor=").append(URLEncoder.encode(cursor, "UTF-8"));
            }
            connection = openJsonConnection(url.toString(), "GET", bearerToken);
            int code = connection.getResponseCode();
            if (code >= 300 && code < 400) {
                return new WorkListResult(code, false, false, new JSONArray(), cursor, "REDIRECT_REJECTED");
            }
            InputStream stream = code >= 200 && code < 300 ? connection.getInputStream() : connection.getErrorStream();
            String body = readLimited(stream);
            if (code >= 200 && code < 300) {
                JSONObject json = new JSONObject(body);
                JSONArray items = json.optJSONArray("items");
                if (items == null) items = json.optJSONArray("cards");
                String next = json.isNull("nextCursor") ? null : json.optString("nextCursor", null);
                return new WorkListResult(code, true, false, items == null ? new JSONArray() : items, next, null);
            }
            boolean retryable = code == 429 || code >= 500;
            return new WorkListResult(code, false, retryable, new JSONArray(), cursor, "HTTP_" + code);
        } catch (Exception e) {
            return new WorkListResult(0, false, true, new JSONArray(), cursor, "NETWORK_ERROR");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    public static FileUploadResult uploadPhotoChunked(String endpointBase, String bearerToken, byte[] fileBytes,
                                                      String mimeType, String sha256, String visitId,
                                                      String photoId, String photoRole, String operationId,
                                                      boolean allowDebugLoopback) {
        if (!isAllowedEndpoint(endpointBase, allowDebugLoopback)) {
            return new FileUploadResult(0, false, false, null, "ENDPOINT_REJECTED");
        }
        if (bearerToken == null || bearerToken.trim().isEmpty()) {
            return new FileUploadResult(401, false, false, null, "AUTH_TOKEN_MISSING");
        }
        if (fileBytes == null || fileBytes.length == 0 || sha256 == null || sha256.length() != 64
                || photoId == null || photoId.trim().isEmpty() || operationId == null || operationId.trim().isEmpty()
                || visitId == null || visitId.trim().isEmpty()
                || (!"before".equals(photoRole) && !"after".equals(photoRole))) {
            return new FileUploadResult(400, false, false, null, "INVALID_PHOTO_INPUT");
        }
        String base = normalizeBase(endpointBase);
        try {
            // 1. Initiate transfer
            byte[] initBytes = buildFileTransferInitBody(operationId, photoId, sha256, fileBytes.length)
                    .getBytes(StandardCharsets.UTF_8);
            HttpURLConnection initConn = openJsonConnection(base + "/api/v3/files/transfers", "POST", bearerToken);
            initConn.setFixedLengthStreamingMode(initBytes.length);
            try (OutputStream out = initConn.getOutputStream()) { out.write(initBytes); }
            int initCode = initConn.getResponseCode();
            String initResp = readLimited(initCode >= 200 && initCode < 300 ? initConn.getInputStream() : initConn.getErrorStream());
            initConn.disconnect();
            if (initCode < 200 || initCode >= 300) {
                boolean retryable = initCode == 429 || initCode >= 500;
                return new FileUploadResult(initCode, false, retryable, null, "TRANSFER_INIT_HTTP_" + initCode);
            }
            String transferId = extractJsonString(initResp, "transferId");
            if (transferId == null || transferId.isEmpty()) transferId = extractJsonString(initResp, "id");
            if (transferId == null || transferId.isEmpty()) {
                return new FileUploadResult(initCode, false, false, null, "TRANSFER_ID_MISSING");
            }

            // 2. Resume from the server's acknowledged offset; each chunk is <=256 KiB.
            String completedText = extractJsonNumber(initResp, "completedBytes");
            int offset;
            try {
                offset = completedText == null ? 0 : Integer.parseInt(completedText);
            } catch (NumberFormatException invalidOffset) {
                return new FileUploadResult(initCode, false, true, null, "TRANSFER_OFFSET_INVALID");
            }
            if (offset < 0 || offset > fileBytes.length) {
                return new FileUploadResult(initCode, false, true, null, "TRANSFER_OFFSET_INVALID");
            }
            while (offset < fileBytes.length) {
                int len = Math.min(UPLOAD_CHUNK_BYTES, fileBytes.length - offset);
                URL chunkUrl = new URL(base + "/api/v3/files/transfers/" + transferId + "/chunks?offset=" + offset);
                HttpURLConnection chunkConn = (HttpURLConnection) chunkUrl.openConnection();
                chunkConn.setRequestMethod("PUT");
                chunkConn.setInstanceFollowRedirects(false);
                chunkConn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                chunkConn.setReadTimeout(READ_TIMEOUT_MS);
                chunkConn.setDoOutput(true);
                chunkConn.setRequestProperty("Content-Type", "application/octet-stream");
                chunkConn.setRequestProperty("Authorization", "Bearer " + bearerToken.trim());
                chunkConn.setFixedLengthStreamingMode(len);
                try (OutputStream out = chunkConn.getOutputStream()) {
                    out.write(fileBytes, offset, len);
                }
                int chunkCode = chunkConn.getResponseCode();
                chunkConn.disconnect();
                if (chunkCode < 200 || chunkCode >= 300) {
                    boolean retryable = chunkCode == 429 || chunkCode >= 500;
                    return new FileUploadResult(chunkCode, false, retryable, null, "TRANSFER_CHUNK_HTTP_" + chunkCode);
                }
                offset += len;
            }

            // 3. Complete transfer
            HttpURLConnection compConn = openJsonConnection(base + "/api/v3/files/transfers/" + transferId + "/complete", "POST", bearerToken);
            byte[] emptyJson = "{}".getBytes(StandardCharsets.UTF_8);
            compConn.setFixedLengthStreamingMode(emptyJson.length);
            try (OutputStream out = compConn.getOutputStream()) { out.write(emptyJson); }
            int compCode = compConn.getResponseCode();
            String compResp = readLimited(compCode >= 200 && compCode < 300 ? compConn.getInputStream() : compConn.getErrorStream());
            compConn.disconnect();
            if (compCode < 200 || compCode >= 300) {
                boolean retryable = compCode == 429 || compCode >= 500;
                return new FileUploadResult(compCode, false, retryable, null, "TRANSFER_COMPLETE_HTTP_" + compCode);
            }
            String fileId = extractJsonString(compResp, "fileId");
            if (fileId == null || fileId.isEmpty()) fileId = extractJsonString(compResp, "id");
            if (fileId == null || fileId.isEmpty()) {
                return new FileUploadResult(compCode, false, true, null, "FILE_ID_MISSING");
            }

            // 4. Attach link to visit if visitId and fileId exist
            if (!fileId.isEmpty() && visitId != null && !visitId.isEmpty()) {
                String linkBody = "{\"operationId\":\"" + escapeJson(fileLinkOperationId(photoId))
                        + "\",\"entityType\":\"visit\",\"entityId\":\"" + escapeJson(visitId)
                        + "\",\"role\":\"" + escapeJson(photoRole) + "\",\"displayPosition\":0}";
                HttpURLConnection linkConn = openJsonConnection(base + "/api/v3/files/" + fileId + "/links", "POST", bearerToken);
                byte[] linkBytes = linkBody.getBytes(StandardCharsets.UTF_8);
                linkConn.setFixedLengthStreamingMode(linkBytes.length);
                try (OutputStream out = linkConn.getOutputStream()) { out.write(linkBytes); }
                int linkCode = linkConn.getResponseCode();
                linkConn.disconnect();
                if (linkCode < 200 || linkCode >= 300) {
                    boolean retryable = linkCode == 429 || linkCode >= 500;
                    return new FileUploadResult(linkCode, false, retryable, fileId, "FILE_LINK_HTTP_" + linkCode);
                }
            }
            return new FileUploadResult(compCode, true, false, fileId, null);
        } catch (Exception e) {
            return new FileUploadResult(0, false, true, null, "NETWORK_ERROR");
        }
    }

    public static String fileLinkOperationId(String photoId) {
        return UUID.nameUUIDFromBytes(("madar-v3-file-link:" + photoId).getBytes(StandardCharsets.UTF_8)).toString();
    }

    public static String buildFileTransferInitBody(String operationId, String photoId,
                                                   String sha256, int byteSize) {
        return "{\"operationId\":\"" + escapeJson(operationId)
                + "\",\"expectedSha256\":\"" + escapeJson(sha256)
                + "\",\"expectedBytes\":" + byteSize
                + ",\"displayName\":\"MADAR_" + escapeJson(photoId) + ".jpg\"}";
    }

    private static String normalizeBase(String endpointBase) {
        String base = endpointBase.trim();
        if (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        return base;
    }

    private static HttpURLConnection openJsonConnection(String targetUrl, String method, String bearerToken) throws Exception {
        URL url = new URL(targetUrl);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setRequestMethod(method);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
        connection.setReadTimeout(READ_TIMEOUT_MS);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("Authorization", "Bearer " + bearerToken.trim());
        if ("POST".equals(method) || "PUT".equals(method)) {
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        }
        return connection;
    }

    private static String readLimited(InputStream stream) throws Exception {
        if (stream == null) return "{}";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            char[] buf = new char[4096];
            int total = 0;
            int read;
            while ((read = reader.read(buf)) != -1) {
                total += read;
                if (total > MAX_RESPONSE_BYTES) break;
                sb.append(buf, 0, read);
            }
        }
        return sb.toString();
    }

    private V3SyncTransport() {}
}
