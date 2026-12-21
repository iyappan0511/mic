package com.securemic;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;

/** Foreground service shown only while receiver recording is on. */
public class QuickshareRecordService extends Service {
    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        String ch = "quickshare_recording";
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm.getNotificationChannel(ch) == null) {
                nm.createNotificationChannel(new NotificationChannel(
                    ch, "Quickshare recording",
                    NotificationManager.IMPORTANCE_LOW));
            }
        }
        Notification n = new NotificationCompat.Builder(this, ch)
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentTitle("● REC — Quickshare 2.0 recording")
            .setContentText("Saving on this phone only. Tap Stop recording in the app.")
            .setOngoing(true)
            .build();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(1002, n,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(1002, n);
        }
        return START_NOT_STICKY;
    }
}
