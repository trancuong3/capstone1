package vn.viread.android;

import android.content.Context;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Log;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Simple Android Text‑to‑Speech engine implementation used by ViReadNativeSpeechBridge.
 * It supports Vietnamese locale if the device has a Vietnamese TTS voice installed.
 */
public class AndroidTtsEngine implements ViReadNativeSpeechBridge.TtsEngine {
    private final Context context;
    private TextToSpeech tts;
    private ViReadNativeSpeechBridge.TtsCallback pendingCallback;
    private String pendingUtteranceId;

    public AndroidTtsEngine(Context context) {
        this.context = context.getApplicationContext();
    }

    @Override
    public void initialize(ViReadNativeSpeechBridge.TtsInitCallback callback) {
        tts = new TextToSpeech(context, status -> {
            boolean success = status == TextToSpeech.SUCCESS;
            if (success) {
                // Set Vietnamese language if available, otherwise fallback to default.
                int result = tts.setLanguage(new Locale("vi", "VN"));
                if (result == TextToSpeech.LANG_MISSING_DATA || result == TextToSpeech.LANG_NOT_SUPPORTED) {
                    Log.w("AndroidTtsEngine", "Vietnamese TTS not available, using default language");
                }
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override public void onStart(String utteranceId) {
                        if (pendingCallback != null && utteranceId.equals(pendingUtteranceId)) {
                            pendingCallback.onStart(utteranceId);
                        }
                    }
                    @Override public void onDone(String utteranceId) {
                        if (pendingCallback != null && utteranceId.equals(pendingUtteranceId)) {
                            pendingCallback.onDone(utteranceId);
                            pendingCallback = null;
                            pendingUtteranceId = null;
                        }
                    }
                    @Override public void onError(String utteranceId) {
                        if (pendingCallback != null && utteranceId.equals(pendingUtteranceId)) {
                            pendingCallback.onError(utteranceId, TextToSpeech.ERROR);
                        }
                    }
                    @Override public void onRangeStart(String utteranceId, int start, int end, int frame) {
                        if (pendingCallback != null && utteranceId.equals(pendingUtteranceId)) {
                            pendingCallback.onRangeStart(utteranceId, start, end, frame);
                        }
                    }
                });
            } else {
                Log.e("AndroidTtsEngine", "TTS engine init failed");
            }
            callback.onInitComplete(success);
        });
    }

    @Override
    public boolean isReady() {
        return tts != null;
    }

    @Override
    public int getVietnameseVoicesCount() {
        // Android TTS does not expose voice count straightforwardly; return 1 if Vietnamese available.
        if (tts == null) return 0;
        Locale vi = new Locale("vi", "VN");
        int res = tts.setLanguage(vi);
        return (res == TextToSpeech.LANG_MISSING_DATA || res == TextToSpeech.LANG_NOT_SUPPORTED) ? 0 : 1;
    }

    @Override
    public boolean isVietnameseAvailable() {
        return getVietnameseVoicesCount() > 0;
    }

    @Override
    public boolean speak(String text, float rate, float pitch, String utteranceId,
                         android.media.AudioAttributes attributes,
                         ViReadNativeSpeechBridge.TtsCallback callback) {
        if (tts == null) return false;
        tts.setAudioAttributes(attributes);
        tts.setSpeechRate(rate);
        tts.setPitch(pitch);
        pendingCallback = callback;
        pendingUtteranceId = utteranceId;
        // Use a parameter bundle to set utterance ID.
        Bundle params = new Bundle();
        params.putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, utteranceId);
        int result = tts.speak(text, TextToSpeech.QUEUE_FLUSH, params, utteranceId);
        return result == TextToSpeech.SUCCESS;
    }

    @Override
    public void stop() {
        if (tts != null) {
            tts.stop();
        }
        pendingCallback = null;
        pendingUtteranceId = null;
    }

    @Override
    public void shutdown() {
        if (tts != null) {
            tts.shutdown();
            tts = null;
        }
    }
}
