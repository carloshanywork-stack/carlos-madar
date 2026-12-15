package com.madar.v3.android.presentation;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public final class VisitStatusLabelsTest {
    @Test
    public void plannedAndActiveStatesAreClear() {
        assertEquals("مخططة", VisitStatusLabels.label("planned", "not_started"));
        assertEquals("جارية", VisitStatusLabels.label("in_progress", "not_started"));
    }

    @Test
    public void completedOutcomesKeepMaintenanceAndVisitStatusSeparate() {
        assertEquals("تمت الصيانة", VisitStatusLabels.label("completed", "service_completed"));
        assertEquals("تعذر الوصول — يلزم تصريح", VisitStatusLabels.label("completed", "access_blocked"));
        assertEquals("تحتاج متابعة", VisitStatusLabels.label("completed", "follow_up_required"));
    }

    @Test
    public void unknownOutcomesDoNotClaimTheVisitWasServiced() {
        assertEquals("انتهت الزيارة — النتيجة غير محددة", VisitStatusLabels.label("completed", "unknown"));
        assertEquals("حالة غير معروفة", VisitStatusLabels.label("cancelled", "not_started"));
    }
}
