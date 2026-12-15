package com.madar.v3.android.security;

import android.content.Context;
import android.util.Base64;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

public final class LocalCipher {
    private static final int MAX_ENCRYPTED_PHOTO_BYTES = 50 * 1024 * 1024;
    private static final byte FORMAT_VERSION = 1;
    private static final int GCM_TAG_BITS = 128;
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_PREFIX = "madar.v3.local.";

    private LocalCipher() {}

    private static String alias(Context context) {
        return KEY_PREFIX + context.getPackageName().replace('.', '_');
    }

    private static SecretKey key(Context context) throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        keyStore.load(null);
        String name = alias(context);
        if (keyStore.containsAlias(name)) {
            return ((KeyStore.SecretKeyEntry) keyStore.getEntry(name, null)).getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(name,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    public static String encryptText(Context context, String plainText) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(context));
        byte[] encrypted = cipher.doFinal(plainText.getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        ByteBuffer envelope = ByteBuffer.allocate(1 + 1 + iv.length + encrypted.length);
        envelope.put(FORMAT_VERSION).put((byte) iv.length).put(iv).put(encrypted);
        return Base64.encodeToString(envelope.array(), Base64.NO_WRAP | Base64.URL_SAFE);
    }

    public static String decryptText(Context context, String encoded) throws Exception {
        byte[] envelope = Base64.decode(encoded, Base64.NO_WRAP | Base64.URL_SAFE);
        if (envelope.length < 2) throw new IllegalArgumentException("Encrypted payload is truncated");
        ByteBuffer input = ByteBuffer.wrap(envelope);
        if (input.get() != FORMAT_VERSION) throw new IllegalArgumentException("Encrypted payload version is unsupported");
        int ivLength = Byte.toUnsignedInt(input.get());
        if (ivLength < 12 || input.remaining() <= ivLength) throw new IllegalArgumentException("Encrypted payload is invalid");
        byte[] iv = new byte[ivLength];
        input.get(iv);
        byte[] ciphertext = new byte[input.remaining()];
        input.get(ciphertext);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(context), new GCMParameterSpec(GCM_TAG_BITS, iv));
        return new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8);
    }

    public static String encryptFile(Context context, File source, File destination) throws Exception {
        if (!source.isFile() || source.length() == 0) throw new IllegalArgumentException("Capture file is missing or empty");
        File parent = destination.getParentFile();
        if (parent == null || (!parent.isDirectory() && !parent.mkdirs())) throw new IllegalStateException("Photo storage is unavailable");
        if (destination.exists()) throw new IllegalStateException("Encrypted photo destination already exists");
        File staging = new File(parent, destination.getName() + ".partial");
        if (staging.exists()) throw new IllegalStateException("A prior incomplete write needs recovery");

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(context));
        byte[] iv = cipher.getIV();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[64 * 1024];
        try {
            try (FileInputStream input = new FileInputStream(source);
                 FileOutputStream output = new FileOutputStream(staging)) {
                output.write(FORMAT_VERSION);
                output.write(iv.length);
                output.write(iv);
                int read;
                while ((read = input.read(buffer)) != -1) {
                    digest.update(buffer, 0, read);
                    byte[] encrypted = cipher.update(buffer, 0, read);
                    if (encrypted != null && encrypted.length > 0) output.write(encrypted);
                }
                byte[] finalBlock = cipher.doFinal();
                if (finalBlock.length > 0) output.write(finalBlock);
                output.flush();
                output.getFD().sync();
            }
        } catch (Exception failure) {
            if (staging.exists()) staging.delete();
            throw failure;
        } finally {
            Arrays.fill(buffer, (byte) 0);
        }
        if (destination.exists()) {
            staging.delete();
            throw new IllegalStateException("Encrypted photo destination already exists");
        }
        if (!staging.renameTo(destination)) {
            staging.delete();
            throw new IllegalStateException("Could not commit encrypted photo");
        }
        StringBuilder hex = new StringBuilder();
        for (byte value : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", value));
        return hex.toString();
    }

    /** Decrypts an authenticated file into a digest only; plaintext is never written to disk. */
    public static String decryptFileSha256(Context context, File encryptedFile) throws Exception {
        if (!encryptedFile.isFile() || encryptedFile.length() < 2) {
            throw new IllegalArgumentException("Encrypted photo is missing or truncated");
        }
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] buffer = new byte[64 * 1024];
        try (FileInputStream input = new FileInputStream(encryptedFile)) {
            int version = input.read();
            int ivLength = input.read();
            if (version != FORMAT_VERSION || ivLength < 12 || ivLength > 32) {
                throw new IllegalArgumentException("Encrypted photo header is invalid");
            }
            byte[] iv = new byte[ivLength];
            int ivRead = 0;
            while (ivRead < ivLength) {
                int count = input.read(iv, ivRead, ivLength - ivRead);
                if (count < 0) break;
                ivRead += count;
            }
            if (ivRead != ivLength || encryptedFile.length() <= 2L + ivLength + GCM_TAG_BITS / 8) {
                throw new IllegalArgumentException("Encrypted photo is truncated");
            }
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(context), new GCMParameterSpec(GCM_TAG_BITS, iv));
            Arrays.fill(iv, (byte) 0);
            int read;
            while ((read = input.read(buffer)) != -1) {
                byte[] plaintext = cipher.update(buffer, 0, read);
                if (plaintext != null) {
                    digest.update(plaintext);
                    Arrays.fill(plaintext, (byte) 0);
                }
            }
            byte[] finalPlaintext = cipher.doFinal();
            digest.update(finalPlaintext);
            Arrays.fill(finalPlaintext, (byte) 0);
        } finally {
            Arrays.fill(buffer, (byte) 0);
        }
        StringBuilder hex = new StringBuilder();
        for (byte value : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", value));
        return hex.toString();
    }

    /** Decrypts a bounded photo into memory for an authenticated upload; never writes plaintext to disk. */
    public static byte[] decryptPhotoBytes(Context context, File encryptedFile) throws Exception {
        if (!encryptedFile.isFile() || encryptedFile.length() < 32
                || encryptedFile.length() > MAX_ENCRYPTED_PHOTO_BYTES + 64) {
            throw new IllegalArgumentException("Encrypted photo is missing, truncated, or too large");
        }
        byte[] buffer = new byte[64 * 1024];
        byte[] plaintext = null;
        try (FileInputStream input = new FileInputStream(encryptedFile)) {
            int version = input.read();
            int ivLength = input.read();
            if (version != FORMAT_VERSION || ivLength < 12 || ivLength > 32) {
                throw new IllegalArgumentException("Encrypted photo header is invalid");
            }
            byte[] iv = new byte[ivLength];
            int ivRead = 0;
            while (ivRead < ivLength) {
                int count = input.read(iv, ivRead, ivLength - ivRead);
                if (count < 0) break;
                ivRead += count;
            }
            if (ivRead != ivLength) throw new IllegalArgumentException("Encrypted photo IV is truncated");
            long plainSize = encryptedFile.length() - 2L - ivLength - GCM_TAG_BITS / 8;
            if (plainSize <= 0 || plainSize > MAX_ENCRYPTED_PHOTO_BYTES) {
                Arrays.fill(iv, (byte) 0);
                throw new IllegalArgumentException("Photo exceeds the upload limit");
            }
            plaintext = new byte[(int) plainSize];
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(context), new GCMParameterSpec(GCM_TAG_BITS, iv));
            Arrays.fill(iv, (byte) 0);
            int offset = 0;
            int read;
            while ((read = input.read(buffer)) != -1) {
                byte[] block = cipher.update(buffer, 0, read);
                if (block != null && block.length > 0) {
                    if ((long) offset + block.length > plaintext.length) {
                        Arrays.fill(block, (byte) 0);
                        throw new IllegalArgumentException("Encrypted photo length is inconsistent");
                    }
                    System.arraycopy(block, 0, plaintext, offset, block.length);
                    offset += block.length;
                    Arrays.fill(block, (byte) 0);
                }
            }
            byte[] finalBlock = cipher.doFinal();
            if ((long) offset + finalBlock.length != plaintext.length) {
                Arrays.fill(finalBlock, (byte) 0);
                throw new IllegalArgumentException("Encrypted photo length is inconsistent");
            }
            System.arraycopy(finalBlock, 0, plaintext, offset, finalBlock.length);
            Arrays.fill(finalBlock, (byte) 0);
            return plaintext;
        } catch (Exception failure) {
            if (plaintext != null) Arrays.fill(plaintext, (byte) 0);
            throw failure;
        } finally {
            Arrays.fill(buffer, (byte) 0);
        }
    }
}
