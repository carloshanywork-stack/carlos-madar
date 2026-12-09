package com.madar.rep.app.data.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [
        VisitEntity::class,
        PhotoEntity::class,
        MachineDraftEntity::class,
        NotificationEntity::class,
        MigrationEntity::class,
        RouteSnapshotEntity::class,
        FaultReasonSnapshotEntity::class,
        MachineActionEntity::class,
        AttendanceActionEntity::class,
        AttendanceSnapshotEntity::class,
        MapPackEntity::class,
        LegacyImportEntity::class,
        GpsPointEntity::class,
        SupportReportEntity::class,
        ActionQueueEntity::class,
    ],
    version = 6,
    exportSchema = true,
)
abstract class MadarDatabase : RoomDatabase() {
    abstract fun visits(): VisitDao
    abstract fun photos(): PhotoDao
    abstract fun drafts(): DraftDao
    abstract fun notifications(): NotificationDao
    abstract fun routes(): RouteDao
    abstract fun faultReasons(): FaultReasonDao
    abstract fun machineActions(): MachineActionDao
    abstract fun attendanceActions(): AttendanceActionDao
    abstract fun attendanceSnapshots(): AttendanceSnapshotDao
    abstract fun mapPacks(): MapPackDao
    abstract fun legacyImports(): LegacyImportDao
    abstract fun migration(): MigrationDao
    abstract fun gpsPoints(): GpsPointDao
    abstract fun supportReports(): SupportReportDao
    abstract fun actionQueue(): ActionQueueDao

    companion object {
        @Volatile private var instance: MadarDatabase? = null

        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(database: SupportSQLiteDatabase) {
                database.execSQL(
                    """CREATE TABLE IF NOT EXISTS gps_points (
                        clientPointId TEXT NOT NULL PRIMARY KEY,
                        repId INTEGER NOT NULL,
                        latitude REAL NOT NULL,
                        longitude REAL NOT NULL,
                        accuracy REAL NOT NULL,
                        speed REAL NOT NULL,
                        updatedAt TEXT NOT NULL,
                        state TEXT NOT NULL,
                        contentHash TEXT NOT NULL,
                        attempts INTEGER NOT NULL,
                        lastError TEXT,
                        nextAttemptAt INTEGER NOT NULL,
                        createdAt INTEGER NOT NULL
                    )""".trimIndent()
                )
                database.execSQL("CREATE INDEX IF NOT EXISTS index_gps_points_repId ON gps_points (repId)")
                database.execSQL("CREATE INDEX IF NOT EXISTS index_gps_points_repId_state_updatedAt ON gps_points (repId, state, updatedAt)")
            }
        }

        val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(database: SupportSQLiteDatabase) {
                database.execSQL("""CREATE TABLE IF NOT EXISTS support_reports (
                    reportUuid TEXT NOT NULL PRIMARY KEY,
                    ownerRepId INTEGER NOT NULL,
                    payloadJson TEXT NOT NULL,
                    attachmentPath TEXT,
                    state TEXT NOT NULL,
                    attempts INTEGER NOT NULL,
                    nextAttemptAt INTEGER NOT NULL,
                    lastError TEXT,
                    createdAt INTEGER NOT NULL,
                    updatedAt INTEGER NOT NULL
                )""".trimIndent())
                database.execSQL("CREATE INDEX IF NOT EXISTS index_support_reports_ownerRepId ON support_reports (ownerRepId)")
                database.execSQL("CREATE INDEX IF NOT EXISTS index_support_reports_ownerRepId_state_nextAttemptAt ON support_reports (ownerRepId, state, nextAttemptAt)")
            }
        }

        val MIGRATION_3_4 = object : Migration(3, 4) {
            override fun migrate(database: SupportSQLiteDatabase) {
                database.execSQL("ALTER TABLE gps_points ADD COLUMN ownerScopeId INTEGER NOT NULL DEFAULT 0")
                database.execSQL("UPDATE gps_points SET ownerScopeId = repId WHERE ownerScopeId = 0")
                database.execSQL("CREATE INDEX IF NOT EXISTS index_gps_points_ownerScopeId ON gps_points (ownerScopeId)")
                database.execSQL("CREATE INDEX IF NOT EXISTS index_gps_points_ownerScopeId_state_updatedAt ON gps_points (ownerScopeId, state, updatedAt)")
            }
        }

        val MIGRATION_4_5 = object : Migration(4, 5) {
            override fun migrate(database: SupportSQLiteDatabase) {
                database.execSQL("ALTER TABLE visits ADD COLUMN arrivalConfirmedAt INTEGER")
                database.execSQL("""CREATE TABLE IF NOT EXISTS action_queue (
                    actionUuid TEXT NOT NULL PRIMARY KEY,
                    ownerRepId INTEGER NOT NULL,
                    type TEXT NOT NULL,
                    contentHash TEXT NOT NULL,
                    queuedAt INTEGER NOT NULL
                )""".trimIndent())
                database.execSQL("""INSERT INTO action_queue (actionUuid, ownerRepId, type, contentHash, queuedAt)
                    SELECT visitUuid, ownerRepId, 'visit', contentHash, updatedAt FROM visits
                    WHERE state IN ('queued', 'retry_wait', 'processing', 'syncing', 'needs_login', 'needs_review')
                """.trimIndent())
            }
        }

        val MIGRATION_5_6 = object : Migration(5, 6) {
            override fun migrate(database: SupportSQLiteDatabase) {
                database.execSQL("ALTER TABLE visits ADD COLUMN inspectionItemsJson TEXT NOT NULL DEFAULT '[]'")
            }
        }

        fun get(context: Context): MadarDatabase = instance ?: synchronized(this) {
            instance ?: Room.databaseBuilder(
                context.applicationContext,
                MadarDatabase::class.java,
                "madar-native.db"
            )
                .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                .addMigrations(MIGRATION_1_2)
                .addMigrations(MIGRATION_2_3)
                .addMigrations(MIGRATION_3_4)
                .addMigrations(MIGRATION_4_5)
                .addMigrations(MIGRATION_5_6)
                .build()
                .also { instance = it }
        }
    }
}
