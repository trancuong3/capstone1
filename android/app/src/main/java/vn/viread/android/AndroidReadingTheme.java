package vn.viread.android;

import android.content.res.Resources;
import android.util.Base64;
import android.webkit.WebView;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import org.json.JSONObject;

/** Installs presentation assets only in the main ViRead document. No page data crosses this boundary. */
final class AndroidReadingTheme {
    private ScriptHandler documentScript;
    private String fallback;
    private String lastCommit;

    void attach(WebView view, TrustedNavigation navigation) {
        detach();
        String origin = navigation.getOrigin();
        try {
            fallback = buildScript(view.getResources(), origin);
        } catch (IOException | Resources.NotFoundException unavailable) {
            // The live site remains usable if an OEM cannot read a packaged resource.
            return;
        }
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                documentScript = WebViewCompat.addDocumentStartJavaScript(
                        view, fallback, Collections.singleton(origin));
                fallback = null;
            }
        } catch (RuntimeException | LinkageError oldProvider) {
            // Some WebView providers advertise document-start support before it is available.
            // Apply the same origin-checked sheet when the top-level page becomes visible.
        }
    }

    static String buildScript(Resources resources, String origin) throws IOException {
        String script = new String(read(resources, R.raw.reading_theme), StandardCharsets.UTF_8);
        String css = new String(read(resources, R.raw.reading_styles), StandardCharsets.UTF_8);
        String owl = Base64.encodeToString(read(resources, R.drawable.reading_owl), Base64.NO_WRAP);
        return script + "(" + JSONObject.quote(origin) + ","
                + JSONObject.quote(css.replace("__OWL_WEBP__", owl)) + ");";
    }

    private static byte[] read(Resources resources, int id) throws IOException {
        try (InputStream input = resources.openRawResource(id);
                ByteArrayOutputStream result = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int length;
            while ((length = input.read(buffer)) != -1) result.write(buffer, 0, length);
            return result.toByteArray();
        }
    }

    void onPageStarted() {
        lastCommit = null;
    }

    void onPageVisible(WebView view, TrustedNavigation navigation, String url) {
        if (fallback == null || !navigation.isTrusted(url) || url.equals(lastCommit)) return;
        lastCommit = url;
        view.evaluateJavascript(fallback, null);
    }

    void detach() {
        if (documentScript != null) {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                documentScript.remove();
            }
            documentScript = null;
        }
        fallback = null;
        lastCommit = null;
    }
}
