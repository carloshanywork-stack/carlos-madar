package com.madar.v3.android.sync;

import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class V3SyncTransportTest {
    @Test
    public void allowsHttpsEndpointsAlways() {
        assertTrue(V3SyncTransport.isAllowedEndpoint("https://v3.example.invalid", false));
        assertTrue(V3SyncTransport.isAllowedEndpoint("https://v3.example.invalid/", true));
    }

    @Test
    public void allowsLoopbackOnlyInDebug() {
        assertTrue(V3SyncTransport.isAllowedEndpoint("http://127.0.0.1:4174", true));
        assertTrue(V3SyncTransport.isAllowedEndpoint("http://10.0.2.2:4174", true));
        assertFalse(V3SyncTransport.isAllowedEndpoint("http://127.0.0.1:4174", false));
        assertFalse(V3SyncTransport.isAllowedEndpoint("http://10.0.2.2:4174", false));
    }

    @Test
    public void rejectsInsecureRemoteOrMalformedEndpoints() {
        assertFalse(V3SyncTransport.isAllowedEndpoint("http://example.invalid", true));
        assertFalse(V3SyncTransport.isAllowedEndpoint("ftp://127.0.0.1:4174", true));
        assertFalse(V3SyncTransport.isAllowedEndpoint("", true));
        assertFalse(V3SyncTransport.isAllowedEndpoint(null, true));
    }

    @Test
    public void mapsLocalOperationTypesToServerV3Commands() {
        assertEquals("gps.duty.start", V3SyncTransport.mapLocalCommand("duty.started"));
        assertEquals("gps.duty.stop", V3SyncTransport.mapLocalCommand("duty.ended"));
        assertEquals("maintenance.visit.start", V3SyncTransport.mapLocalCommand("visit.started"));
        assertEquals("maintenance.visit.finish", V3SyncTransport.mapLocalCommand("visit.completed"));
        assertEquals("gps.points.append", V3SyncTransport.mapLocalCommand("gps.points.append"));
        assertEquals("gps.points.append", V3SyncTransport.mapLocalCommand("gps.point.record"));
        assertEquals("gps.points.append", V3SyncTransport.mapLocalCommand("gps.point"));
        assertEquals("duty_session", V3SyncTransport.mapEntityType("gps.points.append"));
        assertEquals("visit", V3SyncTransport.mapEntityType("maintenance.visit.start"));
        assertEquals("file.upload.required", V3SyncTransport.mapLocalCommand("visit.photo.captured"));
        assertNull(V3SyncTransport.mapLocalCommand("unknown.command"));
    }

    @Test
    public void buildsValidPushBatchEnvelope() throws Exception {
        String payloadJson = "{\"visitId\":\"v-1\"}";
        String body = V3SyncTransport.buildPushBatchBody(
                "op-123", "maintenance.visit.start", "visit", "visit-456", 2L, payloadJson, "2026-12-15T10:00:00.000Z"
        );
        assertTrue(body.contains("\"command\":\"maintenance.visit.start\""));
        assertTrue(body.contains("\"operationId\":\"op-123\""));
        assertTrue(body.contains("\"entityType\":\"visit\""));
        assertTrue(body.contains("\"entityId\":\"visit-456\""));
        assertTrue(body.contains("\"schemaVersion\":1"));
        assertTrue(body.contains("\"baseVersion\":2"));
        assertFalse(body.contains("expectedVersion"));
        assertTrue(body.contains("\"visitId\":\"v-1\""));
    }

    @Test
    public void buildsServerContractForResumablePhotoTransfer() throws Exception {
        String photoId = "123e4567-e89b-42d3-a456-426614174001";
        String sha256 = "a".repeat(64);
        String body = V3SyncTransport.buildFileTransferInitBody(
                "123e4567-e89b-42d3-a456-426614174002", photoId, sha256, 70000);
        assertTrue(body.contains("\"expectedSha256\":\"" + sha256 + "\""));
        assertTrue(body.contains("\"expectedBytes\":70000"));
        assertTrue(body.contains("\"displayName\":\"MADAR_" + photoId + ".jpg\""));
        assertFalse(body.contains("\"sha256\":"));
        assertFalse(body.contains("\"byteSize\":"));
        String first = V3SyncTransport.fileLinkOperationId(photoId);
        assertEquals(first, V3SyncTransport.fileLinkOperationId(photoId));
        assertTrue(first.matches("[0-9a-f-]{36}"));
    }

    @Test
    public void uploadsPhotoOverLoopbackResumingFromServerOffsetAndLinksSelectedRole() throws Exception {
        String transferId = UUID.randomUUID().toString();
        String fileId = UUID.randomUUID().toString();
        String photoId = UUID.randomUUID().toString();
        byte[] photo = new byte[600_123];
        for (int i = 0; i < photo.length; i++) photo[i] = (byte) (i * 31);
        int acceptedPrefix = 29_771;
        AtomicReference<Throwable> serverFailure = new AtomicReference<>();
        ByteArrayOutputStream receivedChunks = new ByteArrayOutputStream();
        AtomicReference<Integer> firstOffset = new AtomicReference<>();
        AtomicReference<Integer> chunkCount = new AtomicReference<>(0);
        AtomicReference<String> linkBody = new AtomicReference<>();
        ServerSocket server = new ServerSocket();
        server.bind(new InetSocketAddress("127.0.0.1", 0));
        Thread serverThread = new Thread(() -> {
            try {
                // init + three resumed chunks + complete + link
                for (int requestIndex = 0; requestIndex < 6; requestIndex++) {
                    try (Socket socket = server.accept()) {
                        socket.setSoTimeout(10_000);
                        SyntheticRequest request = readRequest(socket);
                        String path = request.path.split("\\?", 2)[0];
                        if ("POST".equals(request.method) && path.equals("/api/v3/files/transfers")) {
                            String init = new String(request.body, StandardCharsets.UTF_8);
                            assertTrue(init.matches(".*\"operationId\":\"[0-9a-f-]{36}\".*"));
                            assertTrue(init.contains("\"displayName\":\"MADAR_" + photoId + ".jpg\""));
                            assertTrue(init.contains("\"expectedBytes\":" + photo.length));
                            assertTrue(init.matches(".*\"expectedSha256\":\"[0-9a-f]{64}\".*"));
                            respond(socket.getOutputStream(), 201, "{\"transferId\":\"" + transferId
                                    + "\",\"completedBytes\":" + acceptedPrefix + "}");
                        } else if ("PUT".equals(request.method)
                                && path.equals("/api/v3/files/transfers/" + transferId + "/chunks")) {
                            String offsetText = queryValue(request.path.split("\\?", 2)[1], "offset");
                            int offset = Integer.parseInt(offsetText);
                            if (firstOffset.get() == null) firstOffset.set(offset);
                            assertTrue(request.body.length > 0 && request.body.length <= 256 * 1024);
                            assertEquals(receivedChunks.size() + acceptedPrefix, offset);
                            receivedChunks.write(request.body);
                            chunkCount.set(chunkCount.get() + 1);
                            respond(socket.getOutputStream(), 200, "{\"transferId\":\"" + transferId
                                    + "\",\"completedBytes\":" + (offset + request.body.length) + "}");
                        } else if ("POST".equals(request.method)
                                && path.equals("/api/v3/files/transfers/" + transferId + "/complete")) {
                            assertEquals("{}", new String(request.body, StandardCharsets.UTF_8));
                            respond(socket.getOutputStream(), 200, "{\"fileId\":\"" + fileId + "\",\"state\":\"verified\"}");
                        } else if ("POST".equals(request.method)
                                && path.equals("/api/v3/files/" + fileId + "/links")) {
                            linkBody.set(new String(request.body, StandardCharsets.UTF_8));
                            respond(socket.getOutputStream(), 201, "{\"linkId\":\"" + UUID.randomUUID() + "\"}");
                        } else {
                            respond(socket.getOutputStream(), 404, "{}");
                        }
                    }
                }
            } catch (Throwable failure) {
                serverFailure.compareAndSet(null, failure);
            }
        }, "synthetic-photo-transfer-http");
        serverThread.start();
        try {
            String base = "http://127.0.0.1:" + server.getLocalPort();
            String digest = sha256(photo);
            V3SyncTransport.FileUploadResult result = V3SyncTransport.uploadPhotoChunked(
                    base, "synthetic-bearer", photo, "image/jpeg", digest,
                    UUID.randomUUID().toString(), photoId, "after", UUID.randomUUID().toString(), true);

            serverThread.join(10_000);
            assertFalse("Synthetic HTTP server did not finish", serverThread.isAlive());
            if (serverFailure.get() != null) throw new AssertionError("Synthetic HTTP server rejected the upload", serverFailure.get());
            assertTrue(result.ok);
            assertEquals(fileId, result.fileId);
            assertEquals(acceptedPrefix, firstOffset.get().intValue());
            assertTrue(chunkCount.get() >= 3);
            byte[] acceptedTail = Arrays.copyOfRange(photo, acceptedPrefix, photo.length);
            assertTrue(Arrays.equals(acceptedTail, receivedChunks.toByteArray()));
            assertTrue(linkBody.get().contains("\"entityType\":\"visit\""));
            assertTrue(linkBody.get().contains("\"role\":\"after\""));
            assertTrue(linkBody.get().contains("\"operationId\":\""
                    + V3SyncTransport.fileLinkOperationId(photoId) + "\""));
        } finally {
            server.close();
            serverThread.join(1_000);
            Arrays.fill(photo, (byte) 0);
        }
    }

    @Test
    public void parsesBatchOutcomesAndRejectsReceiptMismatch() {
        String appliedJson = "{\"requestId\":\"r1\",\"results\":[{\"index\":0,\"operationId\":\"op-1\",\"response\":{\"status\":\"applied\"}}]}";
        V3SyncTransport.PushResult applied = V3SyncTransport.parsePushBatchResponse(200, appliedJson, "op-1");
        assertEquals("applied", applied.state);
        assertFalse(applied.retryable);

        String conflictJson = "{\"requestId\":\"r2\",\"results\":[{\"index\":0,\"operationId\":\"op-2\",\"response\":{\"status\":\"conflict\"}}]}";
        V3SyncTransport.PushResult conflict = V3SyncTransport.parsePushBatchResponse(200, conflictJson, "op-2");
        assertEquals("conflict", conflict.state);
        assertFalse(conflict.retryable);

        V3SyncTransport.PushResult mismatch = V3SyncTransport.parsePushBatchResponse(200, appliedJson, "op-different");
        assertEquals("retry", mismatch.state);
        assertTrue(mismatch.retryable);
        assertEquals("RECEIPT_MISMATCH", mismatch.errorCode);
    }

    private static SyntheticRequest readRequest(Socket socket) throws Exception {
        InputStream input = socket.getInputStream();
        ByteArrayOutputStream headerBytes = new ByteArrayOutputStream();
        int state = 0;
        while (state < 4) {
            int next = input.read();
            if (next < 0) throw new IllegalStateException("Unexpected end of HTTP headers");
            headerBytes.write(next);
            if ((state == 0 || state == 2) && next == '\r') state++;
            else if ((state == 1 || state == 3) && next == '\n') state++;
            else state = next == '\r' ? 1 : 0;
        }
        String[] lines = headerBytes.toString(StandardCharsets.ISO_8859_1.name()).split("\\r\\n");
        String[] requestLine = lines[0].split(" ", 3);
        if (requestLine.length != 3) throw new IllegalArgumentException("Malformed HTTP request line");
        Map<String, String> headers = new HashMap<>();
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon > 0) headers.put(lines[i].substring(0, colon).trim().toLowerCase(java.util.Locale.ROOT),
                    lines[i].substring(colon + 1).trim());
        }
        int length = Integer.parseInt(headers.getOrDefault("content-length", "0"));
        byte[] body = new byte[length];
        int offset = 0;
        while (offset < length) {
            int read = input.read(body, offset, length - offset);
            if (read < 0) throw new IllegalStateException("Unexpected end of HTTP body");
            offset += read;
        }
        return new SyntheticRequest(requestLine[0], requestLine[1], body);
    }

    private static void respond(OutputStream output, int status, String body) throws Exception {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String reason = status >= 200 && status < 300 ? "OK" : "Not Found";
        output.write(("HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: application/json\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Connection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        output.write(bytes);
        output.flush();
    }

    private static String queryValue(String query, String name) {
        for (String pair : query.split("&")) {
            String[] parts = pair.split("=", 2);
            if (parts.length == 2 && name.equals(parts[0])) return parts[1];
        }
        throw new IllegalArgumentException("Missing query parameter: " + name);
    }

    private static String sha256(byte[] bytes) throws Exception {
        byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder hex = new StringBuilder(digest.length * 2);
        for (byte value : digest) hex.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
        return hex.toString();
    }

    private static final class SyntheticRequest {
        final String method;
        final String path;
        final byte[] body;
        SyntheticRequest(String method, String path, byte[] body) {
            this.method = method;
            this.path = path;
            this.body = body;
        }
    }
}
