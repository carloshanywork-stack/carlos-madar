package com.madar.v3.android.sync;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public final class V3AuthClient {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 15_000;
    private static final int MAX_RESPONSE_BYTES = 512 * 1024;

    public static final class AuthResult {
        public final int statusCode;
        public final boolean ok;
        public final String accessToken;
        public final String deviceId;
        public final String userId;
        public final String role;
        public final String displayName;
        public final String errorCode;
        public final String errorMessageAr;

        public AuthResult(int statusCode, boolean ok, String accessToken, String deviceId,
                          String userId, String role, String displayName,
                          String errorCode, String errorMessageAr) {
            this.statusCode = statusCode;
            this.ok = ok;
            this.accessToken = accessToken;
            this.deviceId = deviceId;
            this.userId = userId;
            this.role = role;
            this.displayName = displayName;
            this.errorCode = errorCode;
            this.errorMessageAr = errorMessageAr;
        }
    }

    public static final class ApiResponse {
        public final int statusCode;
        public final boolean ok;
        public final String body;
        public final String errorCode;

        public ApiResponse(int statusCode, boolean ok, String body, String errorCode) {
            this.statusCode = statusCode;
            this.ok = ok;
            this.body = body;
            this.errorCode = errorCode;
        }
    }

    public static String appCodeForRole(String appRole) {
        return "admin".equals(appRole) ? "admin-android" : "rep-android";
    }

    public static String buildLoginJson(String login, String password, String appRole, String installationId) {
        String appCode = appCodeForRole(appRole);
        return "{\"login\":\"" + escapeJson(login == null ? "" : login.trim())
                + "\",\"password\":\"" + escapeJson(password == null ? "" : password)
                + "\",\"appCode\":\"" + escapeJson(appCode)
                + "\",\"installationId\":\"" + escapeJson(installationId == null ? "" : installationId.trim())
                + "\",\"platform\":\"android\"}";
    }

    public static String mapErrorMessageAr(String code, int httpCode) {
        if ("ENDPOINT_REJECTED".equals(code)) {
            return "عنوان خادم MADAR V3 غير مسموح به. استخدم HTTPS أو عنوان loopback للاختبار المحلي فقط.";
        }
        if ("DEVICE_PENDING_APPROVAL".equals(code) || "DEVICE_NOT_APPROVED".equals(code)) {
            return "الجهاز مسجل وبانتظار موافقة الأدمن قبل الدخول.";
        }
        if ("LOGIN_REJECTED".equals(code) || httpCode == 401) {
            return "بيانات الدخول أو التطبيق أو الجهاز غير معتمد.";
        }
        if ("LOGIN_LOCKED".equals(code) || httpCode == 429) {
            return "تم إيقاف المحاولات مؤقتًا بسبب تكرار الإخفاق.";
        }
        if ("AUTH_NOT_CONFIGURED".equals(code) || httpCode == 503) {
            return "خدمة المصادقة غير مهيأة على الخادم المحلي الآن.";
        }
        if ("REDIRECT_REJECTED".equals(code)) {
            return "تم رفض إعادة توجيه غير آمنة من الخادم.";
        }
        if ("NETWORK_ERROR".equals(code)) {
            return "تعذر الاتصال بخادم V3. تأكد من تشغيل الخادم والشبكة.";
        }
        return "تعذر إتمام الطلب (" + (code == null ? ("HTTP_" + httpCode) : code) + ").";
    }

    public static AuthResult login(String endpointBase, String login, String password,
                                   String appRole, String installationId, boolean allowDebugLoopback) {
        if (!V3SyncTransport.isAllowedEndpoint(endpointBase, allowDebugLoopback)) {
            return new AuthResult(0, false, null, null, null, null, null,
                    "ENDPOINT_REJECTED", mapErrorMessageAr("ENDPOINT_REJECTED", 0));
        }
        if (login == null || login.trim().isEmpty() || password == null || password.isEmpty()) {
            return new AuthResult(400, false, null, null, null, null, null,
                    "LOGIN_REQUIRED", "أدخل اسم المستخدم وكلمة المرور.");
        }
        String body = buildLoginJson(login, password, appRole, installationId);
        ApiResponse resp = request(endpointBase, "/api/v3/auth/sessions", "POST", null, body, allowDebugLoopback);
        if (!resp.ok) {
            String errCode = extractErrorCode(resp.body, resp.errorCode);
            return new AuthResult(resp.statusCode, false, null, null, null, null, null,
                    errCode, mapErrorMessageAr(errCode, resp.statusCode));
        }
        try {
            JSONObject json = new JSONObject(resp.body);
            String token = json.optString("accessToken", "");
            if (token.isEmpty() && json.optJSONObject("session") != null) {
                token = json.optJSONObject("session").optString("accessToken", "");
            }
            JSONObject device = json.optJSONObject("device");
            String deviceId = device != null ? device.optString("id", "") : json.optString("deviceId", "");
            JSONObject user = json.optJSONObject("user");
            JSONObject profile = json.optJSONObject("profile");
            JSONObject actor = user != null ? user : profile;
            String userId = actor != null ? actor.optString("id", actor.optString("userId", "")) : "";
            String role = actor != null ? actor.optString("role", actor.optString("roleCode", "")) : "";
            String displayName = actor != null ? actor.optString("displayName", actor.optString("login", "")) : "";
            if (token.isEmpty()) {
                return new AuthResult(resp.statusCode, false, null, deviceId, userId, role, displayName,
                        "DEVICE_PENDING_APPROVAL", mapErrorMessageAr("DEVICE_PENDING_APPROVAL", resp.statusCode));
            }
            return new AuthResult(resp.statusCode, true, token, deviceId, userId, role, displayName, null, null);
        } catch (Exception e) {
            return new AuthResult(resp.statusCode, false, null, null, null, null, null,
                    "INVALID_RESPONSE", "استجابة تسجيل الدخول غير صالحة.");
        }
    }

    public static ApiResponse fetchProfile(String endpointBase, String bearerToken, boolean allowDebugLoopback) {
        return request(endpointBase, "/api/v3/auth/me", "GET", bearerToken, null, allowDebugLoopback);
    }

    public static ApiResponse logout(String endpointBase, String bearerToken, boolean allowDebugLoopback) {
        return request(endpointBase, "/api/v3/auth/logout", "POST", bearerToken, "{}", allowDebugLoopback);
    }

    public static ApiResponse getJson(String endpointBase, String path, String bearerToken, boolean allowDebugLoopback) {
        return request(endpointBase, path, "GET", bearerToken, null, allowDebugLoopback);
    }

    public static ApiResponse postJson(String endpointBase, String path, String bearerToken, String jsonBody, boolean allowDebugLoopback) {
        return request(endpointBase, path, "POST", bearerToken, jsonBody == null ? "{}" : jsonBody, allowDebugLoopback);
    }

    public static ApiResponse request(String endpointBase, String path, String method,
                                      String bearerToken, String jsonBody, boolean allowDebugLoopback) {
        if (!V3SyncTransport.isAllowedEndpoint(endpointBase, allowDebugLoopback)) {
            return new ApiResponse(0, false, "{}", "ENDPOINT_REJECTED");
        }
        HttpURLConnection conn = null;
        try {
            String base = endpointBase.trim();
            if (base.endsWith("/")) base = base.substring(0, base.length() - 1);
            String fullUrl = base + (path.startsWith("/") ? path : "/" + path);
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setRequestMethod(method);
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/json");
            if (bearerToken != null && !bearerToken.trim().isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken.trim());
            }
            if ("POST".equals(method) || "PUT".equals(method)) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                byte[] bytes = (jsonBody == null ? "{}" : jsonBody).getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400) {
                return new ApiResponse(code, false, "{}", "REDIRECT_REJECTED");
            }
            InputStream stream = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            String body = readLimited(stream);
            return new ApiResponse(code, code >= 200 && code < 300, body, code >= 200 && code < 300 ? null : "HTTP_" + code);
        } catch (Exception e) {
            return new ApiResponse(0, false, "{}", "NETWORK_ERROR");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String extractErrorCode(String body, String fallback) {
        if (body == null || body.isEmpty()) return fallback;
        int idx = body.indexOf("\"code\"");
        if (idx < 0) return fallback;
        int colon = body.indexOf(':', idx + 6);
        if (colon < 0) return fallback;
        int q1 = body.indexOf('"', colon + 1);
        if (q1 < 0) return fallback;
        int q2 = body.indexOf('"', q1 + 1);
        if (q2 < 0) return fallback;
        return body.substring(q1 + 1, q2);
    }

    private static String escapeJson(String value) {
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

    private V3AuthClient() {}
}