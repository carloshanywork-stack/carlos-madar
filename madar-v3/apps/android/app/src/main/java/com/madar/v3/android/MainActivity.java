package com.madar.v3.android;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.StatFs;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.madar.v3.android.data.DutySessionEntity;
import com.madar.v3.android.data.MachineEntity;
import com.madar.v3.android.data.PhotoEntity;
import com.madar.v3.android.data.QueuedOperationEntity;
import com.madar.v3.android.data.V3Database;
import com.madar.v3.android.data.VisitEntity;
import com.madar.v3.android.diagnostics.DiagnosticReport;
import com.madar.v3.android.location.LocationForegroundService;
import com.madar.v3.android.presentation.AdminConsoleRenderer;
import com.madar.v3.android.presentation.VisitStatusLabels;
import com.madar.v3.android.security.LocalCipher;
import com.madar.v3.android.sync.SyncScheduler;
import com.madar.v3.android.sync.V3AuthClient;

import org.json.JSONException;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int REQUEST_LOCATION = 1201;
    private static final int REQUEST_CAMERA = 1202;
    private static final int REQUEST_DIAGNOSTIC_EXPORT = 1203;
    private static final String STATE_PHOTO_ID = "pending_photo_id";
    private static final String STATE_PHOTO_VISIT = "pending_photo_visit";
    private static final String STATE_DIAGNOSTIC_JSON = "pending_diagnostic_json";

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private LinearLayout content;
    private String pendingPhotoId;
    private String pendingPhotoVisitId;
    private File pendingPhotoFile;
    private String pendingDiagnosticJson;

    private static final class VisitCard {
        final VisitEntity visit;
        final MachineEntity machine;
        VisitCard(VisitEntity visit, MachineEntity machine) { this.visit = visit; this.machine = machine; }
    }
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState != null) {
            pendingPhotoId = savedInstanceState.getString(STATE_PHOTO_ID);
            pendingPhotoVisitId = savedInstanceState.getString(STATE_PHOTO_VISIT);
            pendingDiagnosticJson = savedInstanceState.getString(STATE_DIAGNOSTIC_JSON);
            if (pendingPhotoId != null) pendingPhotoFile = captureStagingFile(pendingPhotoId);
        }
        getWindow().setStatusBarColor(Color.rgb(246, 248, 250));
        getWindow().setNavigationBarColor(Color.rgb(246, 248, 250));
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        content.setPadding(dp(20), dp(22), dp(20), dp(30));
        content.setBackgroundColor(Color.rgb(246, 248, 250));
        scroll.addView(content, new ScrollView.LayoutParams(ScrollView.LayoutParams.MATCH_PARENT, ScrollView.LayoutParams.WRAP_CONTENT));
        setContentView(scroll);
        render();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        if (pendingPhotoId != null) outState.putString(STATE_PHOTO_ID, pendingPhotoId);
        if (pendingPhotoVisitId != null) outState.putString(STATE_PHOTO_VISIT, pendingPhotoVisitId);
        if (pendingDiagnosticJson != null) outState.putString(STATE_DIAGNOSTIC_JSON, pendingDiagnosticJson);
        super.onSaveInstanceState(outState);
    }

    @Override
    protected void onDestroy() {
        io.shutdown();
        super.onDestroy();
    }

    private void render() {
        if (content == null) return;
        content.removeAllViews();

        String savedEndpoint = getSharedPreferences(SyncScheduler.PREFS_NAME, MODE_PRIVATE)
                .getString(SyncScheduler.KEY_ENDPOINT, "");
        String savedToken = SyncScheduler.readDecryptedToken(this);
        boolean hasSession = savedEndpoint != null && !savedEndpoint.trim().isEmpty()
                && savedToken != null && !savedToken.trim().isEmpty();

        if ("admin".equals(BuildConfig.APP_ROLE)) {
            if (hasSession) {
                AdminConsoleRenderer renderer = new AdminConsoleRenderer(this, content, io, new AdminConsoleRenderer.Callbacks() {
                    @Override public void onLogout() { performLogout(savedEndpoint, savedToken); }
                    @Override public void onReload() { render(); }
                    @Override public void onOpenDiagnostics() { chooseDiagnosticError(null); }
                    @Override public void runOnUi(Runnable action) { runOnUiThread(action); }
                });
                renderer.render(savedEndpoint, savedToken);
                return;
            }
            addText("MADAR إدارة", 27, Color.rgb(26, 48, 62), true);
            addText("تطبيق الإدارة Online فقط — سجّل الدخول بخادم MADAR V3 المعزول", 15, Color.rgb(92, 108, 120), false);
            addDivider();
            addLoginForm(savedEndpoint, false);
            addDiagnosticControls(null);
            return;
        }

        boolean demoEnabled = getPreferences(MODE_PRIVATE).getBoolean("local_test_demo_enabled", false);
        if (!hasSession && !demoEnabled) {
            addText("MADAR مندوب", 27, Color.rgb(26, 48, 62), true);
            addText("ربط الجهاز وتسجيل الدخول لخادم MADAR V3 المعزول", 15, Color.rgb(92, 108, 120), false);
            addDivider();
            addLoginForm(savedEndpoint, BuildConfig.DEBUG);
            addDiagnosticControls(null);
            return;
        }

        addText("MADAR مندوب", 25, Color.rgb(26, 48, 62), true);
        if (hasSession) {
            String lastSync = getSharedPreferences(SyncScheduler.PREFS_NAME, MODE_PRIVATE)
                    .getString(SyncScheduler.KEY_LAST_SYNC_STATUS, "جاهز للمزامنة");
            addText("متصل بحساب معتمد · الخادم: " + savedEndpoint + " · آخر مزامنة: " + lastSync,
                    13, Color.rgb(20, 125, 117), false);
            addButton("تسجيل الخروج ومسح الجلسة", () -> performLogout(savedEndpoint, savedToken));
        } else {
            addText("وضع اختبار محلي صناعي (بدون جلسة خادم V3).", 14, Color.rgb(125, 71, 21), false);
        }
        addDivider();

        V3Database db = V3Database.get(getApplicationContext());
        io.execute(() -> {
            List<VisitEntity> visits = db.dao().listVisits();
            List<VisitCard> cards = new ArrayList<>();
            for (VisitEntity visit : visits) cards.add(new VisitCard(visit, db.dao().findMachine(visit.machineId)));
            List<PhotoEntity> unfinishedCaptures = db.dao().listCapturingPhotos();
            DutySessionEntity session = db.dao().activeDutySession();
            int pending = db.dao().countPendingOperations();
            runOnUiThread(() -> renderRepData(cards, unfinishedCaptures, session, pending));
        });
    }

    private void addLoginForm(String initialEndpoint, boolean allowSyntheticFallback) {
        String defaultEndpoint = (initialEndpoint != null && !initialEndpoint.trim().isEmpty())
                ? initialEndpoint.trim()
                : (BuildConfig.DEBUG ? "http://10.0.2.2:4174" : "");
        EditText endpointInput = new EditText(this);
        endpointInput.setHint("عنوان خادم V3 (مثال: http://10.0.2.2:4174)");
        endpointInput.setText(defaultEndpoint);
        endpointInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        content.addView(endpointInput);

        EditText loginInput = new EditText(this);
        loginInput.setHint("اسم المستخدم");
        loginInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        content.addView(loginInput);

        EditText passwordInput = new EditText(this);
        passwordInput.setHint("كلمة المرور");
        passwordInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        content.addView(passwordInput);

        TextView statusLabel = new TextView(this);
        statusLabel.setTextColor(Color.rgb(145, 70, 20));
        statusLabel.setPadding(0, dp(6), 0, dp(6));
        statusLabel.setGravity(Gravity.RIGHT);
        content.addView(statusLabel);

        addButton("تسجيل الدخول إلى MADAR V3", () -> {
            String ep = endpointInput.getText() == null ? "" : endpointInput.getText().toString().trim();
            String user = loginInput.getText() == null ? "" : loginInput.getText().toString().trim();
            String pass = passwordInput.getText() == null ? "" : passwordInput.getText().toString();
            passwordInput.setText("");
            statusLabel.setText("جارٍ التحقق من الخادم والجهاز…");
            String installId = getOrCreateInstallationId();
            io.execute(() -> {
                V3AuthClient.AuthResult result = V3AuthClient.login(ep, user, pass, BuildConfig.APP_ROLE, installId, BuildConfig.DEBUG);
                if (!result.ok) {
                    runOnUiThread(() -> statusLabel.setText(result.errorMessageAr));
                    return;
                }
                try {
                    SyncScheduler.saveApprovedEndpointAndSession(getApplicationContext(), ep, result.accessToken, result.deviceId);
                    if ("rep".equals(BuildConfig.APP_ROLE)) {
                        SyncScheduler.enqueue(getApplicationContext());
                        SyncScheduler.enqueuePeriodic(getApplicationContext());
                    }
                    runOnUiThread(() -> {
                        Toast.makeText(this, "تم تسجيل الدخول بنجاح", Toast.LENGTH_SHORT).show();
                        render();
                    });
                } catch (Exception e) {
                    runOnUiThread(() -> statusLabel.setText("تعذر حفظ الجلسة المشفرة داخل الجهاز."));
                }
            });
        });

        if (allowSyntheticFallback) {
            addButton("متابعة بوضع الاختبار المحلي الصناعي (DEBUG)", () -> {
                getPreferences(MODE_PRIVATE).edit().putBoolean("local_test_demo_enabled", true).apply();
                render();
            });
        }
    }

    private String getOrCreateInstallationId() {
        android.content.SharedPreferences prefs = getSharedPreferences(SyncScheduler.PREFS_NAME, MODE_PRIVATE);
        String existing = prefs.getString("installation_id", null);
        if (existing != null && existing.length() >= 8) return existing;
        String created = UUID.randomUUID().toString();
        prefs.edit().putString("installation_id", created).apply();
        return created;
    }

    private void performLogout(String endpoint, String token) {
        io.execute(() -> {
            V3AuthClient.logout(endpoint, token, BuildConfig.DEBUG);
            SyncScheduler.clearSession(getApplicationContext());
            runOnUiThread(() -> {
                Toast.makeText(this, "تم تسجيل الخروج ومسح الجلسة", Toast.LENGTH_SHORT).show();
                render();
            });
        });
    }

    private void renderRepData(List<VisitCard> visits, List<PhotoEntity> unfinishedCaptures,
                               DutySessionEntity session, int pending) {
        if (content == null || isFinishing()) return;
        addText(session == null ? "الدوام متوقف" : "الدوام مفتوح — حفظ محلي", 17,
                session == null ? Color.rgb(92, 108, 120) : Color.rgb(20, 125, 117), true);
        addText("طلبات محفوظة محليًا: " + pending + " — المزامنة غير مفعّلة لعدم إعداد V3 API.", 14,
                Color.rgb(92, 108, 120), false);
        String trackingStatus = getSharedPreferences("madar_v3_location", MODE_PRIVATE)
                .getString("status", "not_started");
        addText("حالة GPS: " + trackingStatusText(trackingStatus), 14, Color.rgb(92, 108, 120), false);
        if (session == null) {
            addButton("بدء يوم العمل وحفظ الحدث محليًا", this::requestLocationAndStartDuty);
        } else {
            addButton("إنهاء يوم العمل وحفظ الحدث محليًا", () -> finishDuty(session));
        }
        if (BuildConfig.DEBUG) addButton("إضافة ماكينة وزيارة صناعية", this::seedSyntheticCase);
        addDivider();
        addText("الزيارات المخزنة", 20, Color.rgb(26, 48, 62), true);
        if (visits.isEmpty()) addText("لا توجد زيارات محلية. لا يتم إنشاء سجل تشغيل تلقائيًا.", 15, Color.rgb(92, 108, 120), false);

        for (VisitCard card : visits) {
            VisitEntity visit = card.visit;
            MachineEntity machine = card.machine;
            String label = machine == null ? "ماكينة غير متاحة" : machine.code + " — " + machine.nameAr;
            addCard(label + "\nالحالة: " + VisitStatusLabels.label(visit.status, visit.reasonCode));
            if ("planned".equals(visit.status)) {
                addButton("بدء الزيارة", () -> changeVisit(visit, "in_progress", "visit.started", null));
            } else if ("in_progress".equals(visit.status)) {
                addButton("إنهاء الزيارة واختيار السبب", () -> promptVisitCompletion(visit));
                addButton("التقاط صورة وحفظها مشفرة", () -> new AlertDialog.Builder(this)
                        .setTitle("نوع صورة الزيارة")
                        .setItems(new String[]{"قبل الصيانة", "بعد الصيانة"},
                                (dialog, selected) -> beginPhotoCapture(visit, selected == 0 ? "before" : "after"))
                        .setNegativeButton("إلغاء", null)
                        .show());
            }
        }
        if (!unfinishedCaptures.isEmpty()) {
            addDivider();
            addText("التقاطات صور غير مكتملة", 18, Color.rgb(125, 71, 21), true);
            for (PhotoEntity photo : unfinishedCaptures) {
                File capture = captureStagingFile(photo.id);
                if (capture.isFile() && capture.length() > 0) {
                    addButton("استكمال حفظ الصورة المشفرة", () -> recoverCapturedPhoto(photo));
                } else {
                    addText("يوجد سجل التقاط بلا ملف صالح: " + photo.id, 13,
                            Color.rgb(92, 108, 120), false);
                    addButton("تنظيف الالتقاط غير المكتمل", () -> cleanUnfinishedCapture(photo));
                }
            }
        }
        addButton("إعادة محاولة المزامنة المحلية", () -> {
            SyncScheduler.enqueue(this);
            Toast.makeText(this, "تمت جدولة المزامنة مع خادم MADAR V3", Toast.LENGTH_SHORT).show();
        });
        addDiagnosticControls(pending);
    }

    private void addDiagnosticControls(Integer pendingOperations) {
        addDivider();
        addText("تقرير تشخيص اختياري", 18, Color.rgb(26, 48, 62), true);
        addText("راجع المعاينة قبل الحفظ. لا صور أو مرفقات، ولا إرسال تلقائي لأي جهة.", 14,
                Color.rgb(92, 108, 120), false);
        addButton("معاينة تقرير تشخيص منقح", () -> chooseDiagnosticError(pendingOperations));
    }

    private void chooseDiagnosticError(Integer pendingOperations) {
        String[] labels = {"التطبيق", "واجهة V3 المحلية", "التخزين", "حفظ الطابور", "المزامنة", "غير محدد"};
        String[] codes = {"APP_INIT_FAILED", "LOCAL_API_UNAVAILABLE", "STORAGE_UNAVAILABLE",
                "QUEUE_SAVE_FAILED", "SYNC_FAILED", "UNKNOWN"};
        new AlertDialog.Builder(this)
                .setTitle("اختار نوع العطل")
                .setItems(labels, (dialog, index) -> promptDiagnosticDescription(codes[index], pendingOperations))
                .setNegativeButton("إلغاء", null)
                .show();
    }

    private void promptDiagnosticDescription(String errorCode, Integer pendingOperations) {
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(18), dp(8), dp(18), dp(2));
        TextView guidance = new TextView(this);
        guidance.setText("الوصف اختياري. احذف أي اسم أو بيانات شخصية/مالية قبل المعاينة.");
        form.addView(guidance);
        EditText description = new EditText(this);
        description.setHint("وصف عام للمشكلة");
        description.setMinLines(2);
        description.setMaxLines(4);
        description.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        form.addView(description);
        CheckBox reviewed = new CheckBox(this);
        reviewed.setText("راجعت الوصف وحذفت التفاصيل الخاصة وكلمات المرور والرموز.");
        form.addView(reviewed);
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("تفاصيل اختيارية")
                .setView(form)
                .setNegativeButton("إلغاء", null)
                .setPositiveButton("معاينة التقرير", null)
                .create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            String text = description.getText() == null ? "" : description.getText().toString();
            if (!text.trim().isEmpty() && !reviewed.isChecked()) {
                Toast.makeText(this, "راجع الوصف وحدد مربع المراجعة أولًا", Toast.LENGTH_LONG).show();
                return;
            }
            try {
                JSONObject report = buildDiagnosticReport(errorCode, text, reviewed.isChecked(), pendingOperations);
                dialog.dismiss();
                showDiagnosticPreview(report);
            } catch (Exception failure) {
                Toast.makeText(this, "تعذر تجهيز تقرير التشخيص", Toast.LENGTH_LONG).show();
            }
        }));
        dialog.show();
    }

    private JSONObject buildDiagnosticReport(String errorCode, String description, boolean reviewed,
                                              Integer pendingOperations) throws Exception {
        Integer freePercent = null;
        try {
            StatFs stats = new StatFs(getFilesDir().getAbsolutePath());
            long totalBytes = stats.getTotalBytes();
            if (totalBytes > 0) {
                freePercent = (int) Math.max(0, Math.min(100, (stats.getAvailableBytes() * 100L) / totalBytes));
            }
        } catch (RuntimeException ignored) { }
        boolean localDatabaseAvailable = "rep".equals(BuildConfig.APP_ROLE)
                && getPreferences(MODE_PRIVATE).getBoolean("local_test_demo_enabled", false);
        SimpleDateFormat timestamp = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        timestamp.setTimeZone(TimeZone.getTimeZone("UTC"));
        Map<String, Object> report = DiagnosticReport.create(BuildConfig.APP_ROLE, BuildConfig.VERSION_NAME,
                System.getProperty("os.arch", "unknown"), Build.VERSION.SDK_INT, Build.VERSION.RELEASE,
                errorCode, description, reviewed, pendingOperations, freePercent, localDatabaseAvailable,
                timestamp.format(new Date()));
        return toDiagnosticJsonObject(report);
    }

    private JSONObject toDiagnosticJsonObject(Map<String, Object> values) throws JSONException {
        JSONObject result = new JSONObject();
        for (Map.Entry<String, Object> entry : values.entrySet()) {
            result.put(entry.getKey(), toDiagnosticJsonValue(entry.getValue()));
        }
        return result;
    }

    private Object toDiagnosticJsonValue(Object value) throws JSONException {
        if (value == null) return JSONObject.NULL;
        if (value instanceof Map<?, ?>) {
            JSONObject object = new JSONObject();
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                object.put(String.valueOf(entry.getKey()), toDiagnosticJsonValue(entry.getValue()));
            }
            return object;
        }
        if (value instanceof List<?>) {
            JSONArray array = new JSONArray();
            for (Object item : (List<?>) value) array.put(toDiagnosticJsonValue(item));
            return array;
        }
        return value;
    }

    private void showDiagnosticPreview(JSONObject report) throws JSONException {
        TextView preview = new TextView(this);
        preview.setText(report.toString(2));
        preview.setTextColor(Color.rgb(34, 52, 64));
        preview.setTextSize(12);
        preview.setTextDirection(View.TEXT_DIRECTION_LTR);
        preview.setPadding(dp(12), dp(8), dp(12), dp(8));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(preview);
        new AlertDialog.Builder(this)
                .setTitle("راجع التقرير قبل التصدير")
                .setView(scroll)
                .setNegativeButton("رجوع", null)
                .setPositiveButton("حفظ JSON يدويًا", (dialog, index) -> beginDiagnosticExport(report.toString()))
                .show();
    }

    private void beginDiagnosticExport(String json) {
        pendingDiagnosticJson = json;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, "MADAR-V3-diagnostic-" + UUID.randomUUID() + ".json");
        try {
            startActivityForResult(intent, REQUEST_DIAGNOSTIC_EXPORT);
        } catch (Exception failure) {
            pendingDiagnosticJson = null;
            Toast.makeText(this, "لا توجد طريقة متاحة لاختيار مكان الحفظ", Toast.LENGTH_LONG).show();
        }
    }

    private void saveDiagnosticToUri(@Nullable Uri uri, String json) {
        if (uri == null) {
            Toast.makeText(this, "تم إلغاء الحفظ؛ لم يُكتب التقرير", Toast.LENGTH_LONG).show();
            return;
        }
        io.execute(() -> {
            boolean saved = false;
            try (OutputStream output = getContentResolver().openOutputStream(uri, "wt")) {
                if (output == null) throw new IllegalStateException("diagnostic output stream unavailable");
                output.write(json.getBytes(StandardCharsets.UTF_8));
                output.flush();
                saved = true;
            } catch (Exception ignored) { }
            final boolean result = saved;
            runOnUiThread(() -> Toast.makeText(this,
                    result ? "تم حفظ تقرير التشخيص في المكان الذي اخترته" : "تعذر حفظ التقرير؛ لم يتم إرساله",
                    Toast.LENGTH_LONG).show());
        });
    }

    private void requestLocationAndStartDuty() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS, Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION}, REQUEST_LOCATION);
            return;
        }
        if (!hasLocationPermission()) {
            requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION}, REQUEST_LOCATION);
            return;
        }
        startDuty();
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_LOCATION && hasLocationPermission()) startDuty();
    }

    private void startDuty() {
        io.execute(() -> {
            try {
                V3Database db = V3Database.get(getApplicationContext());
                if (db.dao().activeDutySession() != null) {
                    runOnUiThread(this::render);
                    return;
                }
                long now = System.currentTimeMillis();
                String id = UUID.randomUUID().toString();
                String eventId = UUID.randomUUID().toString();
                JSONObject payload = new JSONObject();
                payload.put("sessionId", id);
                payload.put("eventId", eventId);
                payload.put("startedAt", now);
                payload.put("startedOffline", true);
                QueuedOperationEntity operation = operation("duty.started", id, payload, now);
                DutySessionEntity session = new DutySessionEntity(id, "active", now, null, eventId, null);
                db.dao().saveDutyAndOperation(session, operation);
                runOnUiThread(() -> {
                    Intent intent = new Intent(this, LocationForegroundService.class)
                            .setAction(LocationForegroundService.ACTION_START)
                            .putExtra(LocationForegroundService.EXTRA_SESSION_ID, id);
                    try {
                        ContextCompat.startForegroundService(this, intent);
                    } catch (SecurityException | IllegalStateException serviceFailure) {
                        getSharedPreferences("madar_v3_location", MODE_PRIVATE).edit()
                                .putString("status", "start_failed").putLong("updatedAt", System.currentTimeMillis()).apply();
                        Toast.makeText(this, "حُفظ بدء الدوام؛ تعذر تشغيل تتبع GPS. راجع الإذن والإشعار.", Toast.LENGTH_LONG).show();
                    }
                    SyncScheduler.enqueue(this);
                    if (!"start_failed".equals(getSharedPreferences("madar_v3_location", MODE_PRIVATE).getString("status", "starting"))) {
                        Toast.makeText(this, "بدأ الدوام وحُفظ الحدث محليًا؛ حالة GPS ظاهرة على الشاشة", Toast.LENGTH_LONG).show();
                    }
                    render();
                });
            } catch (Exception failure) {
                runOnUiThread(() -> Toast.makeText(this, "تعذر حفظ الدوام بأمان؛ لم يبدأ التتبع", Toast.LENGTH_LONG).show());
            }
        });
    }

    private void finishDuty(DutySessionEntity current) {
        io.execute(() -> {
            try {
                long now = System.currentTimeMillis();
                String eventId = UUID.randomUUID().toString();
                JSONObject payload = new JSONObject();
                payload.put("sessionId", current.id);
                payload.put("eventId", eventId);
                payload.put("endedAt", now);
                DutySessionEntity ended = new DutySessionEntity(current.id, "closed", current.startedAt, now,
                        current.startEventId, eventId);
                V3Database.get(getApplicationContext()).dao().saveDutyAndOperation(ended,
                        operation("duty.ended", current.id, payload, now));
                runOnUiThread(() -> {
                    startService(new Intent(this, LocationForegroundService.class).setAction(LocationForegroundService.ACTION_STOP));
                    SyncScheduler.enqueue(this);
                    Toast.makeText(this, "انتهى الدوام وحُفظ الحدث محليًا", Toast.LENGTH_LONG).show();
                    render();
                });
            } catch (Exception failure) {
                runOnUiThread(() -> Toast.makeText(this, "تعذر إنهاء الدوام بأمان؛ احتُفظ بالحالة الحالية", Toast.LENGTH_LONG).show());
            }
        });
    }

    private void promptVisitCompletion(VisitEntity visit) {
        String[] reasonLabels = {"تمت الصيانة", "لا يمكن الوصول", "تحتاج متابعة"};
        String[] reasonCodes = {"service_completed", "access_blocked", "follow_up_required"};
        new AlertDialog.Builder(this)
                .setTitle("سبب نتيجة الزيارة")
                .setItems(reasonLabels, (dialog, index) -> {
                    EditText note = new EditText(this);
                    note.setHint("ملاحظة اختيارية");
                    note.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
                    new AlertDialog.Builder(this).setTitle("ملاحظة الزيارة")
                            .setView(note)
                            .setNegativeButton("رجوع", null)
                            .setPositiveButton("حفظ وإنهاء", (d, which) -> changeVisit(visit, "completed", "visit.completed", reasonCodes[index], note.getText().toString()))
                            .show();
                })
                .setNegativeButton("إلغاء", null)
                .show();
    }

    private void changeVisit(VisitEntity current, String status, String operationType, String reason) {
        changeVisit(current, status, operationType, reason, current.note);
    }

    private void changeVisit(VisitEntity current, String status, String operationType, String reason, String note) {
        io.execute(() -> {
            try {
                long now = System.currentTimeMillis();
                String resolvedReason = reason == null ? current.reasonCode : reason;
                Long closedAt = "completed".equals(status) ? now : current.closedAt;
                VisitEntity updated = new VisitEntity(current.id, current.machineId, status,
                        resolvedReason, note, current.openedAt, closedAt, current.serverVersion);
                JSONObject payload = new JSONObject();
                payload.put("visitId", current.id);
                payload.put("machineId", current.machineId);
                payload.put("status", status);
                payload.put("reasonCode", resolvedReason);
                payload.put("note", note == null ? "" : note);
                payload.put("changedAt", now);
                V3Database.get(getApplicationContext()).dao().transitionVisitAndOperation(current.status, updated,
                        operation(operationType, current.id, payload, now));
                runOnUiThread(() -> {
                    SyncScheduler.enqueue(this);
                    render();
                });
            } catch (Exception failure) {
                runOnUiThread(() -> Toast.makeText(this, "تعذر حفظ التغيير بأمان؛ الحالة لم تتغير", Toast.LENGTH_LONG).show());
            }
        });
    }

    private void seedSyntheticCase() {
        io.execute(() -> {
            try {
                V3Database db = V3Database.get(getApplicationContext());
                long now = System.currentTimeMillis();
                MachineEntity machine = new MachineEntity("synthetic-machine-001", "TEST-001", "ماكينة صناعية للاختبار",
                        30.0444, 31.2357, 0, now);
                VisitEntity visit = new VisitEntity("synthetic-visit-001", machine.id, "planned", "not_started",
                        null, now, null, 0);
                db.runInTransaction(() -> {
                    db.dao().upsertMachine(machine);
                    db.dao().createPlannedVisit(visit);
                });
                runOnUiThread(() -> {
                    Toast.makeText(this, "أُضيفت بيانات TEST صناعية فقط", Toast.LENGTH_LONG).show();
                    render();
                });
            } catch (Exception failure) {
                runOnUiThread(() -> Toast.makeText(this, "تعذر إنشاء بيانات الاختبار", Toast.LENGTH_LONG).show());
            }
        });
    }

    private void beginPhotoCapture(VisitEntity visit, String photoRole) {
        if (!"before".equals(photoRole) && !"after".equals(photoRole)) {
            Toast.makeText(this, "اختيار نوع الصورة غير صالح", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            String photoId = UUID.randomUUID().toString();
            File staging = captureStagingFile(photoId);
            File parent = staging.getParentFile();
            if (parent == null || (!parent.isDirectory() && !parent.mkdirs())) throw new IllegalStateException("capture staging unavailable");
            if (staging.exists() && !staging.delete()) throw new IllegalStateException("capture staging is busy");
            PhotoEntity capture = new PhotoEntity(photoId, visit.id, "capture-staging/" + photoId + ".jpg",
                    "capturing", null, photoRole, System.currentTimeMillis());
            io.execute(() -> {
                try {
                    V3Database.get(getApplicationContext()).dao().upsertPhoto(capture);
                    runOnUiThread(() -> launchCamera(photoId, visit.id, staging));
                } catch (Exception failure) {
                    runOnUiThread(() -> Toast.makeText(this, "تعذر حفظ مرجع الصورة؛ الكاميرا لم تُفتح", Toast.LENGTH_LONG).show());
                }
            });
        } catch (Exception failure) {
            Toast.makeText(this, "مساحة الصورة غير متاحة", Toast.LENGTH_LONG).show();
        }
    }

    private void launchCamera(String photoId, String visitId, File staging) {
        Intent capture = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        if (capture.resolveActivity(getPackageManager()) == null) {
            io.execute(() -> V3Database.get(getApplicationContext()).dao().deleteUnfinishedCapture(photoId));
            Toast.makeText(this, "لا يوجد تطبيق كاميرا متاح", Toast.LENGTH_LONG).show();
            return;
        }
        try {
            Uri output = FileProvider.getUriForFile(this, getPackageName() + ".files", staging);
            capture.putExtra(MediaStore.EXTRA_OUTPUT, output);
            capture.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            pendingPhotoId = photoId;
            pendingPhotoVisitId = visitId;
            pendingPhotoFile = staging;
            startActivityForResult(capture, REQUEST_CAMERA);
        } catch (Exception failure) {
            io.execute(() -> V3Database.get(getApplicationContext()).dao().deleteUnfinishedCapture(photoId));
            Toast.makeText(this, "تعذر فتح الكاميرا بأمان", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_DIAGNOSTIC_EXPORT) {
            String diagnosticJson = pendingDiagnosticJson;
            pendingDiagnosticJson = null;
            if (resultCode != Activity.RESULT_OK) {
                Toast.makeText(this, "تم إلغاء الحفظ؛ لم يُكتب التقرير", Toast.LENGTH_LONG).show();
                return;
            }
            saveDiagnosticToUri(data == null ? null : data.getData(), diagnosticJson);
            return;
        }
        if (requestCode != REQUEST_CAMERA || pendingPhotoId == null) return;
        final String photoId = pendingPhotoId;
        final String visitId = pendingPhotoVisitId;
        final File staging = pendingPhotoFile;
        pendingPhotoId = null;
        pendingPhotoVisitId = null;
        pendingPhotoFile = null;
        if (resultCode != Activity.RESULT_OK || staging == null || !staging.isFile() || staging.length() == 0) {
            io.execute(() -> {
                V3Database.get(getApplicationContext()).dao().deleteUnfinishedCapture(photoId);
                if (staging != null && staging.exists()) staging.delete();
            });
            Toast.makeText(this, "لم تُحفظ صورة", Toast.LENGTH_SHORT).show();
            return;
        }
        io.execute(() -> finalizeCapturedPhoto(photoId, visitId, staging));
    }

    private void finalizeCapturedPhoto(String photoId, String visitId, File staging) {
        File destination = new File(new File(getFilesDir(), "visit-photos"), photoId + ".enc");
        boolean committed = false;
        try {
            String digest = LocalCipher.encryptFile(getApplicationContext(), staging, destination);
            String storedPath = "visit-photos/" + photoId + ".enc";
            PhotoEntity capture = V3Database.get(getApplicationContext()).dao().findPhoto(photoId);
            if (capture == null || (!"before".equals(capture.photoRole) && !"after".equals(capture.photoRole))) {
                throw new IllegalStateException("The selected photo role was not persisted");
            }
            PhotoEntity photo = new PhotoEntity(photoId, visitId, storedPath, "pending", digest,
                    capture.photoRole, System.currentTimeMillis());
            JSONObject payload = new JSONObject();
            payload.put("photoId", photoId);
            payload.put("visitId", visitId);
            payload.put("role", capture.photoRole);
            payload.put("contentSha256", digest);
            payload.put("capturedAt", photo.capturedAt);
            V3Database.get(getApplicationContext()).dao().savePhotoAndOperation(photo,
                    operation("visit.photo.captured", photoId, payload, photo.capturedAt));
            committed = true;
            boolean stagingRemoved = !staging.exists() || staging.delete();
            runOnUiThread(() -> {
                SyncScheduler.enqueue(this);
                String message = stagingRemoved ? "حُفظت الصورة مشفرة داخل التطبيق"
                        : "حُفظت الصورة مشفرة؛ تعذر حذف نسخة الالتقاط المؤقتة";
                Toast.makeText(this, message, Toast.LENGTH_LONG).show();
                render();
            });
        } catch (Exception failure) {
            if (!committed && destination.exists()) destination.delete();
            runOnUiThread(() -> {
                Toast.makeText(this, "تعذر تثبيت الصورة المشفرة؛ احتُفظ بملف الالتقاط لإعادة المحاولة", Toast.LENGTH_LONG).show();
                render();
            });
        }
    }

    private void recoverCapturedPhoto(PhotoEntity photo) {
        io.execute(() -> {
            V3Database db = V3Database.get(getApplicationContext());
            PhotoEntity current = db.dao().findPhoto(photo.id);
            if (current == null || !"capturing".equals(current.uploadState)) return;
            File staging = captureStagingFile(photo.id);
            File destination = new File(new File(getFilesDir(), "visit-photos"), photo.id + ".enc");
            File partial = new File(destination.getParentFile(), destination.getName() + ".partial");
            if (destination.exists()) destination.delete();
            if (partial.exists()) partial.delete();
            if (staging.isFile() && staging.length() > 0) finalizeCapturedPhoto(photo.id, photo.visitId, staging);
            else runOnUiThread(this::render);
        });
    }

    private void cleanUnfinishedCapture(PhotoEntity photo) {
        io.execute(() -> {
            V3Database db = V3Database.get(getApplicationContext());
            PhotoEntity current = db.dao().findPhoto(photo.id);
            if (current == null || !"capturing".equals(current.uploadState)) return;
            File staging = captureStagingFile(photo.id);
            File destination = new File(new File(getFilesDir(), "visit-photos"), photo.id + ".enc");
            File partial = new File(destination.getParentFile(), destination.getName() + ".partial");
            if (staging.exists()) staging.delete();
            if (destination.exists()) destination.delete();
            if (partial.exists()) partial.delete();
            db.dao().deleteUnfinishedCapture(photo.id);
            runOnUiThread(this::render);
        });
    }

    private File captureStagingFile(String id) {
        return new File(new File(getFilesDir(), "capture-staging"), id + ".jpg");
    }

    private QueuedOperationEntity operation(String type, String entityId, JSONObject payload, long createdAt) throws Exception {
        String id = UUID.randomUUID().toString();
        return new QueuedOperationEntity(id, type, entityId,
                LocalCipher.encryptText(getApplicationContext(), payload.toString()), "pending", createdAt, 0);
    }

    private String trackingStatusText(String value) {
        if ("starting".equals(value)) return "جارٍ تشغيل خدمة الموقع";
        if ("waiting_for_location".equals(value)) return "تعمل؛ في انتظار أول نقطة";
        if ("recording".equals(value)) return "تُحفظ النقاط محليًا";
        if ("waiting_for_precise_location".equals(value)) return "في انتظار GPS بدقة مناسبة؛ لم تُحفظ الإشارة التقريبية بعد";
        if ("recording_precise".equals(value)) return "تُحفظ نقطة GPS بدقة 15 مترًا أو أفضل";
        if ("recording_approximate".equals(value)) return "تُحفظ نقطة تقريبية بعد انتهاء مهلة انتظار GPS";
        if ("mock_location_rejected".equals(value)) return "رُفضت إشارة موقع تجريبية";
        if ("permission_required".equals(value)) return "إذن الموقع غير متاح";
        if ("start_failed".equals(value)) return "تعذر بدء الخدمة";
        if ("no_location_provider".equals(value)) return "لا يوجد مزود موقع متاح";
        if ("storage_error".equals(value)) return "تعذر حفظ نقطة الموقع";
        if ("no_active_duty".equals(value)) return "لا توجد جلسة دوام نشطة";
        if ("stopped".equals(value) || "not_started".equals(value)) return "متوقف";
        return "جارٍ فحص الحالة";
    }

    private void addText(String text, int size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, size);
        view.setTextColor(color);
        view.setGravity(Gravity.RIGHT);
        view.setTextDirection(View.TEXT_DIRECTION_RTL);
        if (bold) view.setTypeface(view.getTypeface(), android.graphics.Typeface.BOLD);
        view.setPadding(0, dp(7), 0, dp(7));
        content.addView(view, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
    }

    private void addCard(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        view.setTextColor(Color.rgb(34, 52, 64));
        view.setTextDirection(View.TEXT_DIRECTION_RTL);
        view.setGravity(Gravity.RIGHT);
        view.setPadding(dp(14), dp(14), dp(14), dp(14));
        view.setBackgroundColor(Color.WHITE);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(12);
        content.addView(view, params);
    }

    private void addButton(String label, Runnable action) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextDirection(View.TEXT_DIRECTION_RTL);
        button.setOnClickListener(view -> action.run());
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(8);
        content.addView(button, params);
    }

    private void addDivider() {
        View divider = new View(this);
        divider.setBackgroundColor(Color.rgb(222, 228, 233));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(1));
        params.topMargin = dp(14);
        params.bottomMargin = dp(10);
        content.addView(divider, params);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}


