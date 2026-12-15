package com.madar.v3.android.data;

import android.content.Context;

import androidx.room.Database;
import androidx.room.Room;
import androidx.room.RoomDatabase;
import androidx.room.migration.Migration;
import androidx.sqlite.db.SupportSQLiteDatabase;

import com.madar.v3.android.security.DatabasePassphraseProvider;

import net.zetetic.database.sqlcipher.SupportOpenHelperFactory;

@Database(entities = {
        MachineEntity.class,
        VisitEntity.class,
        PhotoEntity.class,
        DutySessionEntity.class,
        GpsPointEntity.class,
        QueuedOperationEntity.class
}, version = 2, exportSchema = true)
public abstract class V3Database extends RoomDatabase {
    private static final Migration MIGRATION_1_2 = new Migration(1, 2) {
        @Override
        public void migrate(SupportSQLiteDatabase database) {
            database.execSQL("ALTER TABLE visit_photos ADD COLUMN photoRole TEXT");
        }
    };
    private static volatile V3Database instance;
    private static volatile boolean sqlCipherLoaded;

    public abstract V3Dao dao();

    public static V3Database get(Context context) {
        V3Database value = instance;
        if (value == null) {
            synchronized (V3Database.class) {
                value = instance;
                if (value == null) {
                    String databaseName = "madar-v3-" + BuildConfigRole.role(context) + ".db";
                    value = encryptedBuilder(context.getApplicationContext(), databaseName).build();
                    instance = value;
                }
            }
        }
        return value;
    }

    public static RoomDatabase.Builder<V3Database> encryptedBuilder(Context context, String databaseName) {
        loadSqlCipher();
        byte[] passphrase = DatabasePassphraseProvider.getOrCreate(context.getApplicationContext(), databaseName);
        SupportOpenHelperFactory factory = new SupportOpenHelperFactory(passphrase);
        return Room.databaseBuilder(context.getApplicationContext(), V3Database.class, databaseName)
                .openHelperFactory(factory)
                .addMigrations(MIGRATION_1_2);
    }

    private static void loadSqlCipher() {
        if (sqlCipherLoaded) return;
        synchronized (V3Database.class) {
            if (!sqlCipherLoaded) {
                System.loadLibrary("sqlcipher");
                sqlCipherLoaded = true;
            }
        }
    }
}
