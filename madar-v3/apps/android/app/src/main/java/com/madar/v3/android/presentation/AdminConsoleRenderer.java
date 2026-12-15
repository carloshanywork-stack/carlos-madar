package com.madar.v3.android.presentation;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.madar.v3.android.BuildConfig;
import com.madar.v3.android.sync.SyncScheduler;
import com.madar.v3.android.sync.V3AuthClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.ExecutorService;

public final class AdminConsoleRenderer {
    public interface Callbacks {
        void onLogout();
        void onReload();
        void onOpenDiagnostics();
        void runOnUi(Runnable action);
    }

    private final Context context;
    private final LinearLayout container;
    private final ExecutorService io;
    private final Callbacks callbacks;
    private String activeTab = "overview";

    public AdminConsoleRenderer(Context context, LinearLayout container, ExecutorService io, Callbacks callbacks) {
        this.context = context;
        this.container = container;
        this.io = io;
        this.callbacks = callbacks;
    }

    public void render(String endpoint, String token) {
        container.removeAllViews();
        addTitle("MADAR إدارة — متصل مباشر");
        addSubtitle("Online فقط · لا تُعرض بيانات قديمة كبيانات حية.");
        addSubtitle("الخادم: " + endpoint);

        LinearLayout tabRow1 = newRow();
        addMiniButton(tabRow1, "الملخص", "overview".equals(activeTab), () -> switchTab("overview", endpoint, token));
        addMiniButton(tabRow1, "الصحة", "health".equals(activeTab), () -> switchTab("health", endpoint, token));
        addMiniButton(tabRow1, "الأجهزة", "devices".equals(activeTab), () -> switchTab("devices", endpoint, token));
        container.addView(tabRow1);

        LinearLayout tabRow2 = newRow();
        addMiniButton(tabRow2, "التعارضات", "conflicts".equals(activeTab), () -> switchTab("conflicts", endpoint, token));
        addMiniButton(tabRow2, "الاعتمادات", "approvals".equals(activeTab), () -> switchTab("approvals", endpoint, token));
        addMiniButton(tabRow2, "GPS اليوم", "gps".equals(activeTab), () -> switchTab("gps", endpoint, token));
        container.addView(tabRow2);

        addDivider();

        LinearLayout body = new LinearLayout(context);
        body.setOrientation(LinearLayout.VERTICAL);
        container.addView(body);
        addInfo(body, "جارٍ جلب البيانات الحية من خادم MADAR V3…", Color.rgb(92, 108, 120));

        addDivider();
        addFullButton("تصدير تقرير تشخيص منقح", callbacks::onOpenDiagnostics);
        addFullButton("تسجيل الخروج ومسح الجلسة", callbacks::onLogout);

        loadTabData(body, activeTab, endpoint, token);
    }

    private void switchTab(String tab, String endpoint, String token) {
        activeTab = tab;
        render(endpoint, token);
    }

    private void loadTabData(LinearLayout body, String tab, String endpoint, String token) {
        io.execute(() -> {
            if ("overview".equals(tab)) {
                V3AuthClient.ApiResponse resp = V3AuthClient.getJson(endpoint, "/api/v3/dashboard/overview", token, BuildConfig.DEBUG);
                callbacks.runOnUi(() -> renderOverview(body, resp));
            } else if ("health".equals(tab)) {
                V3AuthClient.ApiResponse health = V3AuthClient.getJson(endpoint, "/api/v3/admin/health-center", token, BuildConfig.DEBUG);
                V3AuthClient.ApiResponse em = V3AuthClient.getJson(endpoint, "/api/v3/admin/emergency/status", token, BuildConfig.DEBUG);
                callbacks.runOnUi(() -> renderHealth(body, health, em));
            } else if ("devices".equals(tab)) {
                V3AuthClient.ApiResponse resp = V3AuthClient.getJson(endpoint, "/api/v3/admin/devices?limit=30", token, BuildConfig.DEBUG);
                callbacks.runOnUi(() -> renderDevices(body, resp, endpoint, token));
            } else if ("conflicts".equals(tab)) {
                V3AuthClient.ApiResponse resp = V3AuthClient.getJson(endpoint, "/api/v3/admin/conflicts?state=pending&limit=30", token, BuildConfig.DEBUG);
                callbacks.runOnUi(() -> renderConflicts(body, resp, endpoint, token));
            } else if ("approvals".equals(tab)) {
                V3AuthClient.ApiResponse resp = V3AuthClient.getJson(endpoint, "/api/v3/admin/approvals?state=pending&limit=30", token, BuildConfig.DEBUG);
                callbacks.runOnUi(() -> renderApprovals(body, resp, endpoint, token));
            } else if ("gps".equals(tab)) {
                String today = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
                V3AuthClient.ApiResponse resp = V3AuthClient.getJson(endpoint, "/api/v3/admin/gps/duty-sessions?serviceDate=" + today, token, BuildConfig.DEBUG);
                callbacks.runOnUi(() -> renderGps(body, resp, today));
            }
        });
    }

    private boolean checkOnlineAndAuth(LinearLayout body, V3AuthClient.ApiResponse resp) {
        body.removeAllViews();
        if (resp.statusCode == 401) {
            addInfo(body, "انتهت الجلسة. سجّل الدخول مرة أخرى.", Color.rgb(160, 40, 40));
            SyncScheduler.clearSession(context);
            return false;
        }
        if (!resp.ok) {
            addInfo(body, "غير متصل — الإجراءات الحية معطلة مؤقتًا (" + (resp.errorCode == null ? ("HTTP " + resp.statusCode) : resp.errorCode) + ")",
                    Color.rgb(145, 70, 20));
            return false;
        }
        return true;
    }

    private void renderOverview(LinearLayout body, V3AuthClient.ApiResponse resp) {
        if (!checkOnlineAndAuth(body, resp)) return;
        try {
            JSONObject root = new JSONObject(resp.body);
            JSONObject ops = root.optJSONObject("operations");
            JSONObject fin = root.optJSONObject("finance");
            if (ops != null) {
                addCard(body, "التشغيل المباشر\n"
                        + "العملاء: " + ops.optInt("clients") + " | المناطق: " + ops.optInt("areas") + "\n"
                        + "الماكينات: " + ops.optInt("machines") + " | الدورات النشطة: " + ops.optInt("active_cycles") + "\n"
                        + "الكروت المفتوحة: " + ops.optInt("open_cards") + " | الزيارات المكتملة: " + ops.optInt("completed_visits") + "\n"
                        + "أوامر الورشة (انتظار/تنفيذ/جاهز): "
                        + ops.optInt("wk_queued") + " / " + ops.optInt("wk_in_progress") + " / " + ops.optInt("wk_ready") + "\n"
                        + "تعارضات معلقة: " + ops.optInt("pending_conflicts") + " | اعتمادات معلقة: " + ops.optInt("pending_approvals"));
            }
            if (fin != null) {
                addCard(body, "المالية المباشرة\n"
                        + "عدد الفواتير: " + fin.optInt("invoiceCount") + "\n"
                        + "إجمالي الفواتير: " + formatEgp(fin.optLong("invoiceTotalPiasters")) + "\n"
                        + "صافي الخزنة: " + formatEgp(fin.optLong("treasuryNetPiasters")));
            }
        } catch (Exception e) {
            addInfo(body, "تعذر قراءة ملخص لوحة القيادة.", Color.rgb(160, 40, 40));
        }
    }

    private void renderHealth(LinearLayout body, V3AuthClient.ApiResponse healthResp, V3AuthClient.ApiResponse emResp) {
        if (!checkOnlineAndAuth(body, healthResp)) return;
        try {
            JSONObject h = new JSONObject(healthResp.body);
            JSONObject db = h.optJSONObject("database");
            addCard(body, "مركز صحة النظام: " + h.optString("status") + "\n"
                    + "القاعدة: " + (db == null ? "—" : db.optString("name")) + "\n"
                    + "زمن الاستجابة: " + (db == null ? 0 : db.optLong("latencyMs")) + " ms\n"
                    + "المراقبة الخارجية: معطلة (آمن)");
            JSONArray checks = h.optJSONArray("checks");
            if (checks != null) {
                for (int i = 0; i < checks.length(); i++) {
                    JSONObject c = checks.getJSONObject(i);
                    addCard(body, c.optString("label") + "\nالحالة: " + c.optString("status") + " · " + c.optString("detail"));
                }
            }
            if (emResp.ok) {
                JSONObject em = new JSONObject(emResp.body);
                addCard(body, "منسق الطوارئ (LAN)\n"
                        + "الوضع: " + em.optString("mode") + "\n"
                        + "هدف المزامنة: " + em.optString("syncTarget") + "\n"
                        + "الأجهزة النشطة: " + em.optInt("activePeerCount"));
            }
        } catch (Exception e) {
            addInfo(body, "تعذر قراءة حالة صحة النظام.", Color.rgb(160, 40, 40));
        }
    }

    private void renderDevices(LinearLayout body, V3AuthClient.ApiResponse resp, String endpoint, String token) {
        if (!checkOnlineAndAuth(body, resp)) return;
        try {
            JSONArray devices = new JSONObject(resp.body).optJSONArray("devices");
            if (devices == null || devices.length() == 0) {
                addInfo(body, "لا توجد أجهزة مسجلة حاليًا.", Color.rgb(92, 108, 120));
                return;
            }
            for (int i = 0; i < devices.length(); i++) {
                JSONObject d = devices.getJSONObject(i);
                String id = d.optString("id");
                String status = d.optString("status");
                addCard(body, d.optString("appCode", d.optString("app_code")) + " · " + d.optString("platform")
                        + "\nالحالة: " + status
                        + "\nالمستخدم: " + d.optString("ownerLogin", d.optString("owner_login", "—")));
                if ("pending".equals(status)) {
                    LinearLayout row = newRow();
                    addMiniButton(row, "موافقة على الجهاز", true, () -> sendDeviceDecision(endpoint, token, id, "approve"));
                    addMiniButton(row, "رفض الجهاز", false, () -> sendDeviceDecision(endpoint, token, id, "reject"));
                    body.addView(row);
                }
            }
        } catch (Exception e) {
            addInfo(body, "تعذر قراءة قائمة الأجهزة.", Color.rgb(160, 40, 40));
        }
    }

    private void sendDeviceDecision(String endpoint, String token, String deviceId, String decision) {
        io.execute(() -> {
            String opId = UUID.randomUUID().toString();
            String nowIso = nowIsoUtc();
            String payload = "{\"deviceId\":\"" + deviceId + "\",\"decision\":\"" + decision + "\"}";
            String batch = "{\"operations\":[{\"command\":\"device.approve\",\"envelope\":{"
                    + "\"operationId\":\"" + opId + "\",\"entityType\":\"device\",\"entityId\":\"" + deviceId
                    + "\",\"schemaVersion\":1,\"baseVersion\":null,\"occurredAt\":\"" + nowIso + "\"},"
                    + "\"payload\":" + payload + "}]}";
            V3AuthClient.ApiResponse res = V3AuthClient.postJson(endpoint, "/api/v3/sync/push", token, batch, BuildConfig.DEBUG);
            callbacks.runOnUi(() -> {
                Toast.makeText(context, res.ok ? "تم حفظ قرار الجهاز" : "تعذر تنفيذ القرار (" + res.errorCode + ")", Toast.LENGTH_LONG).show();
                render(endpoint, token);
            });
        });
    }

    private void renderConflicts(LinearLayout body, V3AuthClient.ApiResponse resp, String endpoint, String token) {
        if (!checkOnlineAndAuth(body, resp)) return;
        try {
            JSONArray items = new JSONObject(resp.body).optJSONArray("conflicts");
            if (items == null || items.length() == 0) {
                addInfo(body, "لا توجد تعارضات معلقة.", Color.rgb(20, 125, 117));
                return;
            }
            for (int i = 0; i < items.length(); i++) {
                JSONObject c = items.getJSONObject(i);
                String id = c.optString("id");
                addCard(body, "تعارض: " + c.optString("entityType", c.optString("entity_type"))
                        + "\nالحالة: " + c.optString("state"));
                LinearLayout row = newRow();
                addMiniButton(row, "الحالي", true, () -> decideConflict(endpoint, token, id, "accept_current"));
                addMiniButton(row, "المقترح", false, () -> decideConflict(endpoint, token, id, "accept_proposed"));
                addMiniButton(row, "رفض", false, () -> decideConflict(endpoint, token, id, "reject"));
                body.addView(row);
            }
        } catch (Exception e) {
            addInfo(body, "تعذر قراءة قائمة التعارضات.", Color.rgb(160, 40, 40));
        }
    }

    private void decideConflict(String endpoint, String token, String id, String decision) {
        io.execute(() -> {
            String json = "{\"decision\":\"" + decision + "\",\"reason\":\"Admin mobile decision\"}";
            V3AuthClient.ApiResponse res = V3AuthClient.postJson(endpoint, "/api/v3/admin/conflicts/" + id + "/decision", token, json, BuildConfig.DEBUG);
            callbacks.runOnUi(() -> {
                Toast.makeText(context, res.ok ? "تم حسم التعارض" : "فشل حسم التعارض (" + res.errorCode + ")", Toast.LENGTH_LONG).show();
                render(endpoint, token);
            });
        });
    }

    private void renderApprovals(LinearLayout body, V3AuthClient.ApiResponse resp, String endpoint, String token) {
        if (!checkOnlineAndAuth(body, resp)) return;
        try {
            JSONArray items = new JSONObject(resp.body).optJSONArray("approvals");
            if (items == null || items.length() == 0) {
                addInfo(body, "لا توجد اعتمادات معلقة.", Color.rgb(20, 125, 117));
                return;
            }
            for (int i = 0; i < items.length(); i++) {
                JSONObject a = items.getJSONObject(i);
                String id = a.optString("id");
                addCard(body, "طلب اعتماد: " + a.optString("entityType", a.optString("entity_type"))
                        + "\nالحالة: " + a.optString("state"));
                LinearLayout row = newRow();
                addMiniButton(row, "اعتماد", true, () -> decideApproval(endpoint, token, id, "approve"));
                addMiniButton(row, "رفض", false, () -> decideApproval(endpoint, token, id, "reject"));
                body.addView(row);
            }
        } catch (Exception e) {
            addInfo(body, "تعذر قراءة قائمة الاعتمادات.", Color.rgb(160, 40, 40));
        }
    }

    private void decideApproval(String endpoint, String token, String id, String decision) {
        io.execute(() -> {
            String json = "{\"decision\":\"" + decision + "\",\"reason\":\"Admin mobile decision\"}";
            V3AuthClient.ApiResponse res = V3AuthClient.postJson(endpoint, "/api/v3/admin/approvals/" + id + "/decision", token, json, BuildConfig.DEBUG);
            callbacks.runOnUi(() -> {
                Toast.makeText(context, res.ok ? "تم تسجيل قرار الاعتماد" : "فشل القرار (" + res.errorCode + ")", Toast.LENGTH_LONG).show();
                render(endpoint, token);
            });
        });
    }

    private void renderGps(LinearLayout body, V3AuthClient.ApiResponse resp, String date) {
        if (!checkOnlineAndAuth(body, resp)) return;
        try {
            JSONArray sessions = new JSONObject(resp.body).optJSONArray("sessions");
            if (sessions == null || sessions.length() == 0) {
                addInfo(body, "لا توجد جلسات دوام مسجلة بتاريخ " + date + ".", Color.rgb(92, 108, 120));
                return;
            }
            for (int i = 0; i < sessions.length(); i++) {
                JSONObject s = sessions.getJSONObject(i);
                addCard(body, s.optString("employeeName", s.optString("employee_name", "مندوب"))
                        + "\nالحالة: " + s.optString("status")
                        + "\nالنقاط: " + s.optInt("pointCount", 0));
            }
        } catch (Exception e) {
            addInfo(body, "تعذر قراءة جلسات GPS.", Color.rgb(160, 40, 40));
        }
    }

    private String formatEgp(long piasters) {
        return String.format(Locale.US, "%,.2f ج.م", piasters / 100.0);
    }

    private String nowIsoUtc() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private void addTitle(String text) {
        TextView tv = new TextView(context);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        tv.setTextColor(Color.rgb(26, 48, 62));
        tv.setTypeface(tv.getTypeface(), Typeface.BOLD);
        tv.setGravity(Gravity.RIGHT);
        tv.setTextDirection(View.TEXT_DIRECTION_RTL);
        container.addView(tv);
    }

    private void addSubtitle(String text) {
        TextView tv = new TextView(context);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        tv.setTextColor(Color.rgb(92, 108, 120));
        tv.setGravity(Gravity.RIGHT);
        tv.setTextDirection(View.TEXT_DIRECTION_RTL);
        container.addView(tv);
    }

    private void addInfo(LinearLayout parent, String text, int color) {
        TextView tv = new TextView(context);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        tv.setTextColor(color);
        tv.setGravity(Gravity.RIGHT);
        tv.setTextDirection(View.TEXT_DIRECTION_RTL);
        tv.setPadding(0, dp(8), 0, dp(8));
        parent.addView(tv);
    }

    private void addCard(LinearLayout parent, String text) {
        TextView tv = new TextView(context);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        tv.setTextColor(Color.rgb(34, 52, 64));
        tv.setGravity(Gravity.RIGHT);
        tv.setTextDirection(View.TEXT_DIRECTION_RTL);
        tv.setPadding(dp(12), dp(12), dp(12), dp(12));
        tv.setBackgroundColor(Color.WHITE);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(8);
        parent.addView(tv, params);
    }

    private LinearLayout newRow() {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(6);
        row.setLayoutParams(params);
        return row;
    }

    private void addMiniButton(LinearLayout row, String label, boolean primary, Runnable action) {
        Button b = new Button(context);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        if (primary) {
            b.setBackgroundColor(Color.rgb(20, 125, 117));
            b.setTextColor(Color.WHITE);
        }
        b.setOnClickListener(v -> action.run());
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        p.leftMargin = dp(4);
        p.rightMargin = dp(4);
        row.addView(b, p);
    }

    private void addFullButton(String label, Runnable action) {
        Button b = new Button(context);
        b.setText(label);
        b.setAllCaps(false);
        b.setOnClickListener(v -> action.run());
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        p.topMargin = dp(8);
        container.addView(b, p);
    }

    private void addDivider() {
        View d = new View(context);
        d.setBackgroundColor(Color.rgb(222, 228, 233));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(1));
        p.topMargin = dp(10);
        p.bottomMargin = dp(8);
        container.addView(d, p);
    }

    private int dp(int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}