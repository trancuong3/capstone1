package vn.viread.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.os.Looper;
import android.view.View;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.test.core.app.ApplicationProvider;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.Shadows;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.LooperMode;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
@LooperMode(LooperMode.Mode.PAUSED)
public final class AndroidReadingThemeTest {
    @Test
    public void readingThemeIsSelfContainedAndLockedToTopLevelOrigin() throws Exception {
        Context app = ApplicationProvider.getApplicationContext();
        String origin = new TrustedNavigation(BuildConfig.FRONTEND_URL).getOrigin();
        String script = AndroidReadingTheme.buildScript(app.getResources(), origin);
        assertTrue(script.contains("window !== window.top"));
        assertTrue(script.contains("location.origin !== origin"));
        assertTrue(script.contains(org.json.JSONObject.quote(origin)));
        assertTrue(script.contains("data:image") && script.contains("webp;base64,"));
        assertFalse(script.contains("__OWL_WEBP__"));
        assertFalse(script.contains("document.cookie"));
        assertFalse(script.contains("localStorage"));
        assertFalse(script.contains("fetch("));
        assertFalse(script.contains("XMLHttpRequest"));
        assertFalse(script.contains("innerHTML"));
        assertFalse(script.contains("setInterval("));
        assertFalse(script.contains("addJavascriptInterface"));
        assertTrue(script.contains("prefers-reduced-motion"));
        assertTrue(script.contains("mobile-bottom-nav"));
        assertTrue(script.contains("family-reading-desk"));
        assertTrue(script.contains("data-reading-shell"));
        assertTrue(script.contains("data-admin-workspace"));
        // Robolectric's legacy decoder substitutes a synthetic bitmap for WebP.
        // Verify the bytes that are actually sent to the native and browser decoders.
        try (InputStream stream = app.getResources().openRawResource(R.drawable.reading_owl)) {
            byte[] bytes = stream.readAllBytes();
            assertTrue(bytes.length > 1024);
            assertEquals("RIFF", new String(bytes, 0, 4, StandardCharsets.US_ASCII));
            assertEquals("WEBP", new String(bytes, 8, 4, StandardCharsets.US_ASCII));
        }
    }

    @Test
    public void retryAfterSuccessfulNavigationShowsProgressAndRetainsTimeoutRecovery() {
        try (ActivityController<MainActivity> controller =
                     Robolectric.buildActivity(MainActivity.class).setup()) {
            MainActivity activity = controller.get();
            WebView web = activity.getWebViewForTest();
            WebViewClient client = Shadows.shadowOf(web).getWebViewClient();
            String origin = new ServerEndpointStore(activity).getActiveOrigin();
            client.onPageFinished(web, origin + "/dashboard");
            activity.onMainFrameFailure(origin + "/books", "ViRead", "Offline", "ERR_NETWORK");
            assertEquals(View.VISIBLE, activity.getErrorOverlayForTest().getVisibility());
            assertEquals(View.GONE, activity.findViewById(R.id.error_detail).getVisibility());
            activity.getRetryButtonForTest().performClick();
            assertEquals(origin + "/books", Shadows.shadowOf(web).getLastLoadedUrl());
            assertEquals(View.VISIBLE, activity.getStartupOverlayForTest().getVisibility());
            assertEquals(View.INVISIBLE, web.getVisibility());
            TextView subtitle = activity.findViewById(R.id.loading_message);
            assertEquals(activity.getString(R.string.loading_subtitle), subtitle.getText());
            Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(9));
            assertEquals(activity.getString(R.string.loading_hint_stage2), subtitle.getText());
            Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(12));
            assertEquals(activity.getString(R.string.loading_hint_stage3), subtitle.getText());
            Shadows.shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(70));
            assertEquals(View.VISIBLE, activity.getErrorOverlayForTest().getVisibility());
            assertEquals(activity.getString(R.string.timeout_message),
                    activity.getErrorMessageViewForTest().getText());
            activity.getHomeButtonForTest().performClick();
            client.onPageCommitVisible(web, origin + "/login");
            assertEquals(View.VISIBLE, web.getVisibility());
            assertEquals(View.GONE, activity.getStartupOverlayForTest().getVisibility());
            assertEquals(View.GONE, activity.getErrorOverlayForTest().getVisibility());
        }
    }

    @Test
    @Config(qualifiers = "w320dp-h480dp-land")
    public void compactScreenKeepsRecoveryActionsReachableAndTouchSized() {
        try (ActivityController<MainActivity> controller =
                     Robolectric.buildActivity(MainActivity.class).setup()) {
            MainActivity activity = controller.get();
            assertTrue(activity.getStartupOverlayForTest() instanceof ScrollView);
            ScrollView panel = (ScrollView) activity.getErrorOverlayForTest();
            assertTrue(panel.isFillViewport());
            assertEquals(View.ACCESSIBILITY_LIVE_REGION_POLITE,
                    activity.findViewById(R.id.loading_message).getAccessibilityLiveRegion());
            assertEquals(View.ACCESSIBILITY_LIVE_REGION_ASSERTIVE,
                    activity.getErrorTitleViewForTest().getAccessibilityLiveRegion());
            int min = Math.round(48 * activity.getResources().getDisplayMetrics().density);
            for (int id : new int[]{R.id.retry, R.id.check_connection, R.id.open_home}) {
                TextView action = activity.findViewById(id);
                assertTrue(action.getMinHeight() >= min);
                assertTrue(action.isClickable());
            }
        }
    }
}
