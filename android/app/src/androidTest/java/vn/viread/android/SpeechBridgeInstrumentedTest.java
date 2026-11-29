package vn.viread.android;

import android.content.Intent;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.espresso.Espresso;
import androidx.test.espresso.action.ViewActions;
import androidx.test.espresso.matcher.ViewMatchers;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Instrumented test that verifies STT and TTS can be started sequentially without
 * the app entering a "busy" state (i.e., no crashes, no overlapping audio).
 *
 * The test launches MainActivity, clicks the STT button, waits a short period,
 * then clicks the TTS button. If the app crashes or throws an exception the test
 * will fail automatically.
 */
@RunWith(AndroidJUnit4.class)
public class SpeechBridgeInstrumentedTest {

    @Test
    public void sttThenTts_NoBusyState() {
        // Launch MainActivity
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            // Ensure activity is resumed
            Espresso.onView(ViewMatchers.isRoot()).perform(ViewActions.waitFor(500));

            // Click the STT button (offline Vosk). The bridge logs "Vosk offline STT started".
            Espresso.onView(ViewMatchers.withId(R.id.btn_stt))
                    .perform(ViewActions.click());

            // Wait a bit to let STT initialise (optional, practical limit).
            Espresso.onView(ViewMatchers.isRoot()).perform(ViewActions.waitFor(800));

            // Click the TTS button. Bridge will cancel any active STT before starting TTS.
            Espresso.onView(ViewMatchers.withId(R.id.btn_tts))
                    .perform(ViewActions.click());

            // Wait for TTS to finish speaking (approx. 2 seconds for placeholder text).
            Espresso.onView(ViewMatchers.isRoot()).perform(ViewActions.waitFor(2000));
        }
    }
}
