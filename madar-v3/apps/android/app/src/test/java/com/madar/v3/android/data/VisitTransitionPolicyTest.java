package com.madar.v3.android.data;

import org.junit.Test;

import static org.junit.Assert.assertThrows;

public final class VisitTransitionPolicyTest {
    private static final long OPENED_AT = 1_000L;

    @Test
    public void plannedVisitCanStartAndKeepsItsInitialFields() {
        VisitTransitionPolicy.validate(visit("planned", "not_started", null),
                visit("in_progress", "not_started", null), operation("visit.started"));
    }

    @Test
    public void activeVisitCanCompleteWithEachSupportedOutcome() {
        for (String reason : new String[] {"service_completed", "access_blocked", "follow_up_required"}) {
            VisitTransitionPolicy.validate(visit("in_progress", "not_started", null),
                    visit("completed", reason, OPENED_AT + 1), operation("visit.completed"));
        }
    }

    @Test
    public void cannotSkipStartOrReopenACompletedVisit() {
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                visit("planned", "not_started", null), visit("completed", "service_completed", OPENED_AT + 1),
                operation("visit.completed")));
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                visit("completed", "service_completed", OPENED_AT + 1), visit("in_progress", "service_completed", OPENED_AT + 1),
                operation("visit.started")));
    }

    @Test
    public void rejectsWrongEventReasonOrCloseTime() {
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                visit("planned", "not_started", null), visit("in_progress", "not_started", null),
                operation("visit.completed")));
        VisitEntity changedNote = new VisitEntity("visit-1", "machine-1", "in_progress", "not_started",
                "unexpected edit", OPENED_AT, null, 7);
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                visit("planned", "not_started", null), changedNote, operation("visit.started")));
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                visit("in_progress", "not_started", null), visit("completed", "unknown", OPENED_AT + 1),
                operation("visit.completed")));
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                visit("in_progress", "not_started", null), visit("completed", "service_completed", OPENED_AT - 1),
                operation("visit.completed")));
    }

    @Test
    public void rejectsChangingVisitIdentityVersionOrOperationTarget() {
        VisitEntity original = visit("planned", "not_started", null);
        VisitEntity changedIdentity = new VisitEntity("other-visit", "machine-1", "in_progress",
                "not_started", null, OPENED_AT, null, 7);
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                original, changedIdentity, operation("visit.started")));

        VisitEntity changedVersion = new VisitEntity("visit-1", "machine-1", "in_progress",
                "not_started", null, OPENED_AT, null, 8);
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                original, changedVersion, operation("visit.started")));

        QueuedOperationEntity wrongTarget = new QueuedOperationEntity("operation-1", "visit.started",
                "other-visit", "encrypted", "pending", OPENED_AT, 0);
        assertThrows(IllegalStateException.class, () -> VisitTransitionPolicy.validate(
                original, visit("in_progress", "not_started", null), wrongTarget));
    }

    private static VisitEntity visit(String status, String reason, Long closedAt) {
        return new VisitEntity("visit-1", "machine-1", status, reason, null, OPENED_AT, closedAt, 7);
    }

    private static QueuedOperationEntity operation(String type) {
        return new QueuedOperationEntity("operation-1", type, "visit-1", "encrypted", "pending", OPENED_AT, 0);
    }
}
