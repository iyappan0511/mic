package com.securemic;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.DisplayMetrics;
import android.view.Surface;

import com.facebook.react.bridge.ActivityEventListener;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;

import java.io.File;
import java.io.FileInputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Receiver-only local recording. Starts ONLY when the user taps Record
 * in Live View and approves the system screen-capture dialog. Records
 * this phone's screen (the live view) + app playback audio to a local
 * MP4, then copies it to Downloads/Quickshare (gallery-visible).
 * Nothing is recorded otherwise; nothing goes to any server.
 * Sender app never uses this module.
 */
public class QuickshareRecordModule extends ReactContextBaseJavaModule
        implements ActivityEventListener {
    private static final int REQ = 9911;
    private Promise pending;
    private MediaProjection projection;
    private VirtualDisplay display;
    private MediaCodec videoCodec;
    private MediaCodec audioCodec;
    private MediaMuxer muxer;
    private AudioRecord audioRecord;
    private Thread videoThread;
    private Thread audioThread;
    private volatile boolean recording = false;
    private int videoTrack = -1;
    private int audioTrack = -1;
    private boolean muxerStarted = false;
    private File outFile;
    private long startNs;

    public QuickshareRecordModule(ReactApplicationContext ctx) {
        super(ctx);
        ctx.addActivityEventListener(this);
    }

    @Override public String getName() { return "QuickshareRecord"; }

    @ReactMethod public void addListener(String e) {}
    @ReactMethod public void removeListeners(double n) {}

    @ReactMethod
    public void startRecording(Promise promise) {
        if (recording) { promise.reject("REC", "Already recording"); return; }
        Activity act = getCurrentActivity();
        if (act == null) { promise.reject("REC", "No activity"); return; }
        if (Build.VERSION.SDK_INT < 29) {
            promise.reject("REC", "Recording needs Android 10+"); return;
        }
        pending = promise;
        MediaProjectionManager mpm = (MediaProjectionManager)
            act.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        act.startActivityForResult(mpm.createScreenCaptureIntent(), REQ);
    }

    @Override
    public void onActivityResult(Activity activity, int requestCode,
                                 int resultCode, Intent data) {
        if (requestCode != REQ || pending == null) return;
        Promise p = pending; pending = null;
        if (resultCode != Activity.RESULT_OK || data == null) {
            p.reject("REC", "Recording permission denied"); return;
        }
        try {
            Context ctx = getReactApplicationContext();
            // FGS (mediaProjection type) must run before getMediaProjection on A14+.
            Intent svc = new Intent(ctx, QuickshareRecordService.class);
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(svc);
            else ctx.startService(svc);
            Thread.sleep(300);
            MediaProjectionManager mpm = (MediaProjectionManager)
                ctx.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            projection = mpm.getMediaProjection(resultCode, data);
            startCapture(activity);
            recording = true;
            p.resolve(true);
        } catch (Exception e) {
            cleanup();
            p.reject("REC", String.valueOf(e.getMessage()));
        }
    }

    @Override public void onNewIntent(Intent intent) {}

    private void startCapture(Activity act) throws Exception {
        DisplayMetrics dm = new DisplayMetrics();
        act.getWindowManager().getDefaultDisplay().getRealMetrics(dm);
        int w = Math.max(360, (dm.widthPixels / 2) & ~1);
        int h = Math.max(640, (dm.heightPixels / 2) & ~1);
        String name = "Quickshare-" + new SimpleDateFormat(
            "yyyyMMdd-HHmmss", Locale.US).format(new Date()) + ".mp4";
        File dir = new File(getReactApplicationContext()
            .getExternalFilesDir(null), "Quickshare");
        if (!dir.exists()) dir.mkdirs();
        outFile = new File(dir, name);
        muxer = new MediaMuxer(outFile.getAbsolutePath(),
            MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);

        MediaFormat vf = MediaFormat.createVideoFormat(
            MediaFormat.MIMETYPE_VIDEO_AVC, w, h);
        vf.setInteger(MediaFormat.KEY_COLOR_FORMAT,
            MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        vf.setInteger(MediaFormat.KEY_BIT_RATE, 800000);
        vf.setInteger(MediaFormat.KEY_FRAME_RATE, 20);
        vf.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
        videoCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        videoCodec.configure(vf, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        Surface surface = videoCodec.createInputSurface();
        videoCodec.start();

        MediaFormat af = MediaFormat.createAudioFormat(
            MediaFormat.MIMETYPE_AUDIO_AAC, 44100, 2);
        af.setInteger(MediaFormat.KEY_AAC_PROFILE,
            MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        af.setInteger(MediaFormat.KEY_BIT_RATE, 64000);
        af.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);
        audioCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        audioCodec.configure(af, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        audioCodec.start();

        display = projection.createVirtualDisplay("QuickshareRecord",
            w, h, dm.densityDpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            surface, null, null);

        AudioPlaybackCaptureConfiguration cfg =
            new AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build();
        int minBuf = AudioRecord.getMinBufferSize(44100,
            AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        audioRecord = new AudioRecord.Builder()
            .setAudioPlaybackCaptureConfig(cfg)
            .setAudioFormat(new AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(44100)
                .setChannelMask(AudioFormat.CHANNEL_IN_STEREO).build())
            .setBufferSizeInBytes(Math.max(minBuf * 2, 16384))
            .build();
        audioRecord.startRecording();
        startNs = System.nanoTime();

        videoThread = new Thread(() -> drain(videoCodec, true));
        audioThread = new Thread(this::pumpAudio);
        videoThread.start();
        audioThread.start();
    }

    private synchronized void maybeStartMuxer() {
        if (!muxerStarted && videoTrack >= 0 && audioTrack >= 0) {
            muxer.start();
            muxerStarted = true;
            notifyAll();
        }
    }

    private void drain(MediaCodec codec, boolean isVideo) {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        while (recording || codec == videoCodec) {
            int idx;
            try { idx = codec.dequeueOutputBuffer(info, 10000); }
            catch (Exception e) { break; }
            if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                synchronized (this) {
                    if (isVideo) videoTrack = muxer.addTrack(codec.getOutputFormat());
                    else audioTrack = muxer.addTrack(codec.getOutputFormat());
                    maybeStartMuxer();
                }
            } else if (idx >= 0) {
                ByteBuffer buf = codec.getOutputBuffer(idx);
                if (buf != null && info.size > 0
                        && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                    synchronized (this) {
                        long deadline = System.currentTimeMillis() + 3000;
                        while (!muxerStarted
                                && System.currentTimeMillis() < deadline) {
                            try { wait(100); } catch (Exception ignored) {}
                        }
                        if (muxerStarted) {
                            buf.position(info.offset);
                            buf.limit(info.offset + info.size);
                            muxer.writeSampleData(
                                isVideo ? videoTrack : audioTrack, buf, info);
                        }
                    }
                }
                codec.releaseOutputBuffer(idx, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break;
            }
            if (!recording && !isVideo) break;
            if (!recording && isVideo && idx < 0) break;
        }
    }

    private void pumpAudio() {
        byte[] buf = new byte[4096];
        Thread drainer = new Thread(() -> drain(audioCodec, false));
        drainer.start();
        while (recording) {
            int read = audioRecord.read(buf, 0, buf.length);
            if (read <= 0) continue;
            int idx = audioCodec.dequeueInputBuffer(10000);
            if (idx < 0) continue;
            ByteBuffer in = audioCodec.getInputBuffer(idx);
            if (in == null) continue;
            in.clear();
            in.put(buf, 0, read);
            long pts = (System.nanoTime() - startNs) / 1000;
            audioCodec.queueInputBuffer(idx, 0, read, pts, 0);
        }
        try {
            int idx = audioCodec.dequeueInputBuffer(10000);
            if (idx >= 0) audioCodec.queueInputBuffer(idx, 0, 0,
                (System.nanoTime() - startNs) / 1000,
                MediaCodec.BUFFER_FLAG_END_OF_STREAM);
        } catch (Exception ignored) {}
        try { drainer.join(3000); } catch (Exception ignored) {}
    }

    @ReactMethod
    public void stopRecording(Promise promise) {
        if (!recording) { promise.reject("REC", "Not recording"); return; }
        recording = false;
        try {
            if (videoCodec != null) videoCodec.signalEndOfInputStream();
            if (videoThread != null) videoThread.join(4000);
            if (audioThread != null) audioThread.join(4000);
        } catch (Exception ignored) {}
        String path = outFile != null ? outFile.getAbsolutePath() : "";
        cleanup();
        // Copy to Downloads/Quickshare so it shows in gallery/files.
        try {
            Context ctx = getReactApplicationContext();
            ContentValues v = new ContentValues();
            v.put(MediaStore.Downloads.DISPLAY_NAME, outFile.getName());
            v.put(MediaStore.Downloads.MIME_TYPE, "video/mp4");
            v.put(MediaStore.Downloads.RELATIVE_PATH,
                Environment.DIRECTORY_DOWNLOADS + "/Quickshare");
            Uri uri = ctx.getContentResolver().insert(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (uri != null) {
                try (OutputStream os = ctx.getContentResolver()
                        .openOutputStream(uri);
                     FileInputStream is = new FileInputStream(outFile)) {
                    byte[] b = new byte[8192]; int n;
                    while ((n = is.read(b)) > 0) os.write(b, 0, n);
                }
                path = "Downloads/Quickshare/" + outFile.getName();
            }
        } catch (Exception ignored) {}
        promise.resolve(path);
    }

    private void cleanup() {
        recording = false;
        try { if (display != null) display.release(); } catch (Exception ignored) {}
        try { if (audioRecord != null) { audioRecord.stop(); audioRecord.release(); } }
        catch (Exception ignored) {}
        try { if (videoCodec != null) { videoCodec.stop(); videoCodec.release(); } }
        catch (Exception ignored) {}
        try { if (audioCodec != null) { audioCodec.stop(); audioCodec.release(); } }
        catch (Exception ignored) {}
        try { if (muxer != null) { if (muxerStarted) muxer.stop(); muxer.release(); } }
        catch (Exception ignored) {}
        try { if (projection != null) projection.stop(); } catch (Exception ignored) {}
        try {
            getReactApplicationContext().stopService(new Intent(
                getReactApplicationContext(), QuickshareRecordService.class));
        } catch (Exception ignored) {}
        display = null; audioRecord = null; videoCodec = null;
        audioCodec = null; muxer = null; projection = null;
        videoTrack = -1; audioTrack = -1; muxerStarted = false;
    }
}
