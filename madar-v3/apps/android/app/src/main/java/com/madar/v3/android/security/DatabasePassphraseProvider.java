package com.madar.v3.android.security;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.io.File;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Locale;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Stores a random SQLCipher key only as an Android Keystore-wrapped envelope. */
public final class DatabasePassphraseProvider {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String PREFS = "madar_v3_database_keys";
    private static final String KEY_PREFIX = "madar.v3.room.wrap.";
    private static final byte FORMAT_VERSION = 1;
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;
    private static final int PASSPHRASE_BYTES = 32;

    private DatabasePassphraseProvider() {}

    public static byte[] getOrCreate(Context context, String databaseName) {
        if (context == null || databaseName == null || databaseName.trim().isEmpty()) {
            throw new IllegalArgumentException("A database context and name are required");
        }
        Context app = context.getApplicationContext();
        String entry = digestHex(databaseName);
        SharedPreferences preferences = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String wrapped = preferences.getString(entry, null);
        boolean databaseExists = hasDatabaseArtifacts(app, databaseName);

        try {
            KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
            keyStore.load(null);
            String alias = KEY_PREFIX + digestHex(app.getPackageName() + "\n" + databaseName);
            if (wrapped != null) {
                if (!keyStore.containsAlias(alias)) {
                    throw new IllegalStateException("The database wrapping key is missing; refusing to replace it");
                }
                return unwrap(app, databaseName, wrapped, (SecretKey) keyStore.getKey(alias, null));
            }
            if (databaseExists) {
                throw new IllegalStateException("Encrypted database key metadata is missing; refusing to create a new key");
            }

            SecretKey key = keyStore.containsAlias(alias)
                    ? (SecretKey) keyStore.getKey(alias, null)
                    : createWrappingKey(alias);
            byte[] passphrase = new byte[PASSPHRASE_BYTES];
            new SecureRandom().nextBytes(passphrase);
            String envelope = wrap(app, databaseName, passphrase, key);
            if (!preferences.edit().putString(entry, envelope).commit()) {
                Arrays.fill(passphrase, (byte) 0);
                throw new IllegalStateException("Could not persist the encrypted database key");
            }
            return passphrase;
        } catch (IllegalStateException failure) {
            throw failure;
        } catch (Exception failure) {
            throw new IllegalStateException("Could not securely load the database key", failure);
        }
    }

    private static SecretKey createWrappingKey(String alias) throws Exception {
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(alias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    private static String wrap(Context context, String databaseName, byte[] passphrase, SecretKey key) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        cipher.updateAAD(aad(context, databaseName));
        byte[] iv = cipher.getIV();
        byte[] ciphertext = cipher.doFinal(passphrase);
        try {
            ByteBuffer envelope = ByteBuffer.allocate(1 + 1 + iv.length + ciphertext.length);
            envelope.put(FORMAT_VERSION).put((byte) iv.length).put(iv).put(ciphertext);
            return Base64.encodeToString(envelope.array(), Base64.NO_WRAP | Base64.URL_SAFE);
        } finally {
            Arrays.fill(iv, (byte) 0);
            Arrays.fill(ciphertext, (byte) 0);
        }
    }

    private static byte[] unwrap(Context context, String databaseName, String encoded, SecretKey key) throws Exception {
        byte[] envelope = Base64.decode(encoded, Base64.NO_WRAP | Base64.URL_SAFE);
        try {
            if (envelope.length < 1 + 1 + IV_BYTES + TAG_BITS / 8) {
                throw new IllegalArgumentException("Encrypted database key is truncated");
            }
            ByteBuffer input = ByteBuffer.wrap(envelope);
            if (input.get() != FORMAT_VERSION) throw new IllegalArgumentException("Encrypted database key version is unsupported");
            int ivLength = Byte.toUnsignedInt(input.get());
            if (ivLength != IV_BYTES || input.remaining() <= ivLength + TAG_BITS / 8) {
                throw new IllegalArgumentException("Encrypted database key envelope is invalid");
            }
            byte[] iv = new byte[ivLength];
            byte[] ciphertext = new byte[input.remaining() - ivLength];
            input.get(iv).get(ciphertext);
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, iv));
                cipher.updateAAD(aad(context, databaseName));
                byte[] passphrase = cipher.doFinal(ciphertext);
                if (passphrase.length != PASSPHRASE_BYTES) {
                    Arrays.fill(passphrase, (byte) 0);
                    throw new IllegalArgumentException("Encrypted database key has an invalid length");
                }
                return passphrase;
            } finally {
                Arrays.fill(iv, (byte) 0);
                Arrays.fill(ciphertext, (byte) 0);
            }
        } finally {
            Arrays.fill(envelope, (byte) 0);
        }
    }

    private static byte[] aad(Context context, String databaseName) {
        return ("madar-v3-room-key-v1\n" + context.getPackageName() + "\n" + databaseName)
                .getBytes(StandardCharsets.UTF_8);
    }

    private static boolean hasDatabaseArtifacts(Context context, String name) {
        File database = context.getDatabasePath(name);
        String path = database.getAbsolutePath();
        return database.exists() || new File(path + "-wal").exists() || new File(path + "-shm").exists()
                || new File(path + "-journal").exists();
    }

    private static String digestHex(String value) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte item : digest) hex.append(String.format(Locale.ROOT, "%02x", item));
            Arrays.fill(digest, (byte) 0);
            return hex.toString();
        } catch (Exception failure) {
            throw new IllegalStateException("SHA-256 is unavailable", failure);
        }
    }
}
