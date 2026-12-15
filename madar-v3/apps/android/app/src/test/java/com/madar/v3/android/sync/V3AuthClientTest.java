package com.madar.v3.android.sync;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class V3AuthClientTest {
    @Test
    public void mapsAppCodeForEachAndroidFlavor() {
        assertEquals("rep-android", V3AuthClient.appCodeForRole("rep"));
        assertEquals("admin-android", V3AuthClient.appCodeForRole("admin"));
    }

    @Test
    public void buildsValidLoginPayloadMatchingServerContract() {
        String json = V3AuthClient.buildLoginJson("rep1", "Pass!12345678", "rep", "inst-12345678");
        assertTrue(json.contains("\"login\":\"rep1\""));
        assertTrue(json.contains("\"appCode\":\"rep-android\""));
        assertTrue(json.contains("\"installationId\":\"inst-12345678\""));
        assertTrue(json.contains("\"platform\":\"android\""));
    }

    @Test
    public void rejectsDisallowedEndpointsBeforeAnyNetworkCall() {
        V3AuthClient.AuthResult result = V3AuthClient.login(
                "http://example.invalid", "rep1", "Pass!12345678", "rep", "inst-12345678", true
        );
        assertFalse(result.ok);
        assertEquals("ENDPOINT_REJECTED", result.errorCode);
        assertTrue(result.errorMessageAr.contains("HTTPS"));
    }

    @Test
    public void mapsArabicErrorMessagesAccurately() {
        assertTrue(V3AuthClient.mapErrorMessageAr("DEVICE_PENDING_APPROVAL", 403).contains("موافقة الأدمن"));
        assertTrue(V3AuthClient.mapErrorMessageAr("LOGIN_REJECTED", 401).contains("غير معتمد"));
        assertTrue(V3AuthClient.mapErrorMessageAr("NETWORK_ERROR", 0).contains("تعذر الاتصال"));
    }
}