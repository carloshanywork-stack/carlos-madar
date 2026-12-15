package com.madar.v3.android.data;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** Enforces the local field-visit lifecycle before a Room transaction persists it. */
public final class VisitTransitionPolicy {
    private static final Set<String> COMPLETION_REASONS = new HashSet<>(Arrays.asList(
            "service_completed", "access_blocked", "follow_up_required"));

    private VisitTransitionPolicy() { }

    public static void validate(VisitEntity current, VisitEntity next, QueuedOperationEntity operation) {
        if (current == null || next == null || operation == null) {
            throw new IllegalArgumentException("Visit transition data is required");
        }
        if (!current.id.equals(next.id) || !current.machineId.equals(next.machineId)
                || current.openedAt != next.openedAt || current.serverVersion != next.serverVersion) {
            throw new IllegalStateException("Visit identity and server version are immutable locally");
        }
        if (!current.id.equals(operation.entityId)) {
            throw new IllegalStateException("Queued operation must target the visit being changed");
        }

        if ("planned".equals(current.status) && "in_progress".equals(next.status)) {
            if (!"visit.started".equals(operation.operationType)
                    || !current.reasonCode.equals(next.reasonCode)
                    || !same(current.note, next.note)
                    || current.closedAt != null || next.closedAt != null) {
                throw new IllegalStateException("Invalid visit start transition");
            }
            return;
        }

        if ("in_progress".equals(current.status) && "completed".equals(next.status)) {
            if (!"visit.completed".equals(operation.operationType)
                    || !COMPLETION_REASONS.contains(next.reasonCode)
                    || next.closedAt == null || next.closedAt < next.openedAt
                    || current.closedAt != null) {
                throw new IllegalStateException("Invalid visit completion transition");
            }
            return;
        }

        throw new IllegalStateException("Visit state transition is not allowed: "
                + current.status + " -> " + next.status);
    }

    private static boolean same(String left, String right) {
        return left == null ? right == null : left.equals(right);
    }
}
