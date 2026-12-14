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
        android.content.Context context=getApplicationContext();
        if(!RelayClient.configured(context))return;
        final String namespace=namespace(context);
        new Thread(() -> {
            try{
                org.json.JSONObject msg=new org.json.JSONObject().put("source",fSource).put("amount",fCents).put("text",fText);
                if(!context.getSharedPreferences(namespace,0).edit().putString(eventId,msg.toString()).commit()){
                    RelayClient.trace(context,"待发送收款未能写入设备");return;
                }
                drain(context);
            }catch(Exception e){RelayClient.trace(context,"收款通知暂存失败");}
        }).start();
    }

    private static String namespace(android.content.Context c){
        return "pending_"+RelayClient.digest(RelayClient.base(c)+"\n"+RelayClient.prefs(c).getString("device",""));
    }
    static synchronized void drain(android.content.Context c){
        if(!RelayClient.configured(c))return;
        String owner=namespace(c);
        android.content.SharedPreferences q=c.getSharedPreferences(owner,0);
        for(java.util.Map.Entry<String,?> entry:q.getAll().entrySet()){
            if(!owner.equals(namespace(c)))return;
            try{
                org.json.JSONObject m=new org.json.JSONObject((String)entry.getValue());
                try {
                    RelayClient.post(c,"/api/relay/notify",m.getString("source"),m.getLong("amount"),m.getString("text"),entry.getKey());
                } catch (RelayClient.ResponseError rejected) {
                    RelayClient.trace(c,"单条收款补发被拒，保留后继续"); continue;
                } catch (Exception offline) { RelayClient.trace(c,"补发连接失败，稍后重试"); return; }
                q.edit().remove(entry.getKey()).commit();
            }catch(Exception e){RelayClient.trace(c,"收款补发失败，已保留");}
        }
    }

    private static String str(CharSequence s) {
        return s == null ? "" : s.toString();
    }

}
