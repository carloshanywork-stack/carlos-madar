package com.madar.v3.android.presentation;

/** Keeps visit outcome visible without implying that maintenance was completed. */
public final class VisitStatusLabels {
    private VisitStatusLabels() { }

    public static String label(String status, String reasonCode) {
        if ("planned".equals(status)) return "مخططة";
        if ("in_progress".equals(status)) return "جارية";
        if ("completed".equals(status)) {
            if ("service_completed".equals(reasonCode)) return "تمت الصيانة";
            if ("access_blocked".equals(reasonCode)) return "تعذر الوصول — يلزم تصريح";
            if ("follow_up_required".equals(reasonCode)) return "تحتاج متابعة";
            return "انتهت الزيارة — النتيجة غير محددة";
        }
        return "حالة غير معروفة";
    }
}
