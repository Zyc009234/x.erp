package com.xerp.payrelay;

import android.app.Notification;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

public class PayListener extends NotificationListenerService {

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null || sbn.getNotification() == null) return;
        String pkg = sbn.getPackageName();
        String source;
        if ("com.tencent.mm".equals(pkg)) source = "wechat";
        else if ("com.eg.android.AlipayGphone".equals(pkg)) source = "alipay";
        else return;

        Bundle extras = sbn.getNotification().extras;
        String title = str(extras.getCharSequence(Notification.EXTRA_TITLE));
        String text = str(extras.getCharSequence(Notification.EXTRA_TEXT));
        String big = str(extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
        String all = (title + " " + text + " " + big).trim();
        long cents = ReceiptNotice.cents(source, title, text + " " + big,
                Notification.CATEGORY_MESSAGE.equals(sbn.getNotification().category) || extras.containsKey(Notification.EXTRA_MESSAGES));
        if (cents <= 0) return;
        final String fSource = source;
        final long fCents = cents;
        final String fText = all;
        final String eventId = RelayClient.digest(pkg + "\n" + sbn.getKey() + "\n" + sbn.getPostTime() + "\n" + all);
        new Thread(() -> {
            try { RelayClient.postWithRetry(getApplicationContext(), "/api/relay/notify", fSource, fCents, fText, eventId, 3); }
            catch (Exception ignored) {}
        }).start();
    }

    private static String str(CharSequence s) {
        return s == null ? "" : s.toString();
    }

}
