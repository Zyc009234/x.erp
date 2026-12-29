package com.xerp.client;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ResultReceiver;
import android.provider.Settings;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.text.InputType;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * x.erp 安卓客户端：用 WebView 打开局域网里的 x.erp 服务端，并给页面提供手机能力
 * （扫码、保存导出文件、选择导入文件、打印）。页面通过 window.XerpApp 调用这些能力。
 */
public class MainActivity extends Activity {
    static String VERSION = "";
    private static final int REQ_DOC_SCAN = 621, REQ_SCAN = 1, REQ_FILE = 2, REQ_SAVE = 3, REQ_CAMERA_PERMISSION = 4, REQ_INVENTORY_SCAN = 5;
    private static final int DEFAULT_PORT = 8686;
    private static final String UPDATE_MANIFEST = "https://www.zhaoyoucai.xyz/xerp/updates.json";

    private WebView web;
    private FrameLayout root;
    private SharedPreferences prefs;
    private String server = "";
    private ValueCallback<Uri[]> fileCallback;
    private Uri cameraOutput;
    private Intent pendingCamera;
    private volatile File pendingSave;
    private final java.util.concurrent.atomic.AtomicBoolean saving = new java.util.concurrent.atomic.AtomicBoolean();
    private boolean pageFailed;
    private WebView printView;
    private int versionCode = 0;
    private File pendingInstall;
    private long lastBack;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private int connSeq = 0;          // 每次连接加 1，旧的连接结果、超时检查作废
    private boolean pageDone = true;  // 服务端首页是否已加载完
    private static final int LOAD_TIMEOUT = 20000;
    private LinearLayout connBox;     // 「正在连接」遮罩：原生控件，WebView 还没启动好也能马上显示
    private TextView connAddr;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("xerp", MODE_PRIVATE);
        server = prefs.getString("server", "");
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            VERSION = pi.versionName;
            versionCode = Build.VERSION.SDK_INT >= 28 ? (int) pi.getLongVersionCode() : pi.versionCode;
        } catch (Exception ignored) { }

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.WHITE);
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        applyInsets();
        setupWebView();
        setupBack();

        if (server.isEmpty()) askServer(true);
        else connect();
        if (!server.isEmpty()) ui.postDelayed(this::autoCheckUpdate, 5000);
        ui.postDelayed(this::resumePendingInstall, 800);
    }

    /* ---------- 连接：先显示「正在连接」页（随时可以更换服务器），5 秒探测服务端，通了再打开；打开超过 15 秒也提示 ---------- */
    private void connect() {
        invalidateAllNativeScans();
        legacyServerScanWarned = false;
        int seq = ++connSeq;
        String url = server;
        showConnecting();
        new Thread(() -> {
            String err = ping(url, 5000);
            ui.post(() -> {
                if (seq != connSeq) return;  // 期间换了服务器或点了重试
                if (err != null) { showError(err); return; }
                openServer(seq);
            });
        }).start();
    }

    private void openServer(int seq) {
        pageDone = false; pageFailed = false;
        web.loadUrl(server + "/");
        ui.postDelayed(() -> {
            if (seq != connSeq || pageDone) return;
            connSeq++;
            web.stopLoading();
            showError("服务器响应太慢（超过 " + LOAD_TIMEOUT / 1000 + " 秒）");
        }, LOAD_TIMEOUT);
    }

    private void showConnecting() {
        if (connBox == null) {
            connBox = new LinearLayout(this);
            connBox.setOrientation(LinearLayout.VERTICAL);
            connBox.setGravity(Gravity.CENTER_HORIZONTAL);
            connBox.setBackgroundColor(Color.WHITE);
            connBox.setPadding(dp(24), dp(120), dp(24), 0);
            connBox.setClickable(true);  // 挡住下面的 WebView
            ProgressBar pb = new ProgressBar(this);
            connBox.addView(pb, new LinearLayout.LayoutParams(dp(44), dp(44)));
            TextView t = new TextView(this);
            t.setText("正在连接服务器…");
            t.setTextSize(18);
            t.setTextColor(0xFF1F2937);
            t.setGravity(Gravity.CENTER);
            t.setPadding(0, dp(18), 0, dp(6));
            connBox.addView(t);
            connAddr = new TextView(this);
            connAddr.setTextSize(14);
            connAddr.setTextColor(0xFF6B7280);
            connAddr.setGravity(Gravity.CENTER);
            connBox.addView(connAddr);
            Button b = new Button(this);
            b.setText("更换服务器");
            b.setTextSize(16);
            b.setAllCaps(false);
            b.setTextColor(0xFF4F46E5);
            b.setBackgroundColor(0xFFEEF2FF);
            b.setOnClickListener(v -> askServer(false));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(280), dp(48));
            lp.topMargin = dp(32);
            connBox.addView(b, lp);
            root.addView(connBox, new FrameLayout.LayoutParams(-1, -1));
        }
        connAddr.setText(server);
        connBox.setVisibility(View.VISIBLE);
    }

    private void hideConnecting() { if (connBox != null) connBox.setVisibility(View.GONE); }

    /* ---------- 全面屏：内容避开状态栏、导航栏和输入法 ---------- */
    private void applyInsets() {
        getWindow().setStatusBarColor(Color.WHITE);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) c.setSystemBarsAppearance(WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
                    WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        }
        root.setOnApplyWindowInsetsListener((v, in) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets s = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                v.setPadding(s.left, s.top, s.right, s.bottom);
            } else {
                v.setPadding(in.getSystemWindowInsetLeft(), in.getSystemWindowInsetTop(), in.getSystemWindowInsetRight(), in.getSystemWindowInsetBottom());
            }
            return in;
        });
    }

    private static boolean isSameOrigin(Uri u, String baseUrl) {
        if (u == null || baseUrl == null || baseUrl.isEmpty()) return false;
        Uri base = Uri.parse(baseUrl);
        String s1 = u.getScheme(), s2 = base.getScheme();
        String h1 = u.getHost(), h2 = base.getHost();
        if (s1 == null || s2 == null || h1 == null || h2 == null) return false;
        if (!s1.equalsIgnoreCase(s2) || !h1.equalsIgnoreCase(h2)) return false;
        int p1 = u.getPort() != -1 ? u.getPort() : ("https".equalsIgnoreCase(s1) ? 443 : "http".equalsIgnoreCase(s1) ? 80 : -1);
        int p2 = base.getPort() != -1 ? base.getPort() : ("https".equalsIgnoreCase(s2) ? 443 : "http".equalsIgnoreCase(s2) ? 80 : -1);
        return p1 == p2;
    }

    private void setupWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setTextZoom(100);
        s.setAllowFileAccess(false);
        s.setUserAgentString(s.getUserAgentString() + " XerpAndroid/" + VERSION);
        web.addJavascriptInterface(new Bridge(), "XerpApp");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                String scheme = u == null || u.getScheme() == null ? "" : u.getScheme().toLowerCase();
                // 拦截 blob:/javascript: 等 WebView 内部协议，避免系统弹出「没有可以打开链接的应用」
                if ("blob".equals(scheme) || "javascript".equals(scheme)) return true;
                if ("about".equals(scheme) || "data".equals(scheme)) return false;
                // 严格按协议 + 主机 + 端口校验同源，防止前缀匹配（如 https://erp.com.evil.com）把外部页面留在 WebView 中暴露 JS 桥接
                if (!server.isEmpty() && isSameOrigin(u, server)) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (ActivityNotFoundException e) { toast("没有可以打开链接的应用"); }
                return true;
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) { markDone(url); }

            @Override
            public void onPageFinished(WebView view, String url) { markDone(url); }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest req, android.webkit.WebResourceResponse response) {
                if (!req.isForMainFrame()) return;
                pageFailed = true;
                connSeq++;
                showError("HTTP " + response.getStatusCode() + "，请检查服务器地址、端口及反向代理配置");
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) { pageFailed=true; connSeq++; showError(String.valueOf(err.getDescription())); }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                finishFileSelection(null);
                fileCallback = cb;
                String[] accepts = params.getAcceptTypes();
                if (params.isCaptureEnabled() && AttachmentSelection.imagesOnly(accepts)) {
                    try {
                        File dir = new File(getCacheDir(), "document-camera");
                        if (!dir.isDirectory() && !dir.mkdirs()) throw new java.io.IOException("无法建立照片目录");
                        // Keep successful files for WebView's asynchronous read; expire on a later capture.
                        File[] old = dir.listFiles();
                        if (old != null) for (File f : old) if (System.currentTimeMillis()-f.lastModified()>86400000L) f.delete();
                        File photo = File.createTempFile("capture-", ".jpg", dir);
                        cameraOutput = new Uri.Builder().scheme("content").authority(getPackageName()+".attachments").appendPath(photo.getName()).build();
                        pendingCamera = new Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE);
                        pendingCamera.putExtra(android.provider.MediaStore.EXTRA_OUTPUT, cameraOutput);
                        pendingCamera.setClipData(android.content.ClipData.newRawUri("照片", cameraOutput));
                        pendingCamera.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                        if (Build.VERSION.SDK_INT>=23 && checkSelfPermission(android.Manifest.permission.CAMERA)!=android.content.pm.PackageManager.PERMISSION_GRANTED)
                            requestPermissions(new String[]{android.Manifest.permission.CAMERA}, REQ_CAMERA_PERMISSION);
                        else launchDocumentCamera();
                    } catch (Exception e) { finishFileSelection(null); toast("无法打开相机："+e.getMessage()); }
                } else {
                    Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    String[] types = AttachmentSelection.mimeTypes(accepts);
                    i.setType(types.length==1?types[0]:"*/*");
                    if (types.length>1) i.putExtra(Intent.EXTRA_MIME_TYPES, types);
                    i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode()==FileChooserParams.MODE_OPEN_MULTIPLE);
                    try { startActivityForResult(Intent.createChooser(i, "选择文件（可多选）"), REQ_FILE); }
                    catch (ActivityNotFoundException e) { finishFileSelection(null); toast("没有可以选择文件的应用"); }
                }
                return true;
            }
        });
    }

    private void finishFileSelection(Uri[] values) {
        ValueCallback<Uri[]> cb = fileCallback;
        fileCallback = null;
        pendingCamera = null;
        cameraOutput = null;
        if (cb != null) cb.onReceiveValue(values);
    }

    private void launchDocumentCamera() {
        if (fileCallback == null || pendingCamera == null) return;
        try { startActivityForResult(pendingCamera, REQ_FILE); }
        catch (ActivityNotFoundException e) { finishFileSelection(null); toast("没有可用的相机应用"); }
    }

    @Override public void onRequestPermissionsResult(int req, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(req, permissions, results);
        if (req == REQ_CAMERA_PERMISSION) {
            if (results.length>0 && results[0]==android.content.pm.PackageManager.PERMISSION_GRANTED) launchDocumentCamera();
            else { finishFileSelection(null); toast("未授权拍照，可改用选择图片"); }
        }
    }

    /* ---------- 返回键：先关弹窗 / 侧栏，再后退，最后连按两次退出 ---------- */
    private void setupBack() {
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() { handleBack(); }

    private void handleBack() {
        web.evaluateJavascript("(window.__xerpBack&&window.__xerpBack())?1:0", r -> {
            if ("1".equals(r)) return;
            if (web.canGoBack()) { web.goBack(); return; }
            long now = System.currentTimeMillis();
            if (now - lastBack < 2000) finish();
            else { lastBack = now; toast("再按一次退出"); }
        });
    }

    /* ---------- 服务器地址 ---------- */
    static boolean isIpOrLocal(String host) {
        if (host == null || host.isEmpty()) return false;
        if ("localhost".equalsIgnoreCase(host)) return true;
        if (host.contains(":")) return true;
        return host.matches("^\\d{1,3}(\\.\\d{1,3}){3}$");
    }

    static String normalizePath(Uri u) {
        String p = u.getEncodedPath();
        if (p == null || p.isEmpty() || "/".equals(p)) return "";
        return p.replaceAll("/+$", "");
    }

    static String normalize(String s) {
        if (s == null) return "";
        s = s.trim();
        if (s.isEmpty()) return "";
        boolean hasScheme = s.matches("(?i)^https?://.*");
        Uri u = Uri.parse(hasScheme ? s : "http://" + s);
        String host = u.getHost();
        if (host == null || host.isEmpty()) return "";
        int port = u.getPort();
        String scheme = u.getScheme().toLowerCase();
        String path = normalizePath(u);
        String portPart = port > 0 ? ":" + port : ("http".equals(scheme) && isIpOrLocal(host) ? ":" + DEFAULT_PORT : "");
        return scheme + "://" + host + portPart + path;
    }

    static List<String> candidateUrls(String raw) {
        List<String> out = new ArrayList<>();
        if (raw == null) return out;
        String s = raw.trim();
        if (s.isEmpty()) return out;
        boolean hasScheme = s.matches("(?i)^https?://.*");
        Uri u = Uri.parse(hasScheme ? s : "http://" + s);
        String host = u.getHost();
        if (host == null || host.isEmpty()) return out;
        int port = u.getPort();
        String scheme = u.getScheme().toLowerCase();
        String path = normalizePath(u);
        boolean ip = isIpOrLocal(host);
        if (hasScheme) {
            String primary = scheme + "://" + host + (port > 0 ? ":" + port : ("http".equals(scheme) && ip ? ":" + DEFAULT_PORT : "")) + path;
            out.add(primary);
            if ("http".equals(scheme) && port <= 0 && !ip) {
                out.add("https://" + host + path);
            }
        } else if (ip) {
            out.add("http://" + host + (port > 0 ? ":" + port : ":" + DEFAULT_PORT) + path);
        } else if (port > 0) {
            out.add("https://" + host + ":" + port + path);
            out.add("http://" + host + ":" + port + path);
        } else {
            out.add("https://" + host + path);
            out.add("http://" + host + path);
            out.add("http://" + host + ":" + DEFAULT_PORT + path);
        }
        return out;
    }

    private void askServer(boolean first) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int p = dp(20);
        box.setPadding(p, dp(8), p, 0);
        TextView tip = new TextView(this);
        tip.setText("填写 x.erp 服务端地址（局域网 IP 或自建域名，支持 http:// / https://）。\n例如：192.168.1.10:8686 或 https://erp.example.com");
        tip.setTextSize(13);
        tip.setTextColor(0xFF6B7280);
        EditText in = new EditText(this);
        in.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        in.setHint("192.168.1.10:8686 或 erp.example.com");
        in.setText(server);
        in.setSingleLine(true);
        box.addView(tip);
        box.addView(in);
        final List<String[]> histRows = loadServerHistory();
        if (!histRows.isEmpty()) {
            TextView hl = new TextView(this);
            hl.setText("历史服务器（点选切换 / 长按删除）：");
            hl.setTextSize(12);
            hl.setTextColor(0xFF6B7280);
            hl.setPadding(0, dp(10), 0, dp(4));
            box.addView(hl);
            for (final String[] row : histRows) {
                final String hUrl = row[0], hCo = row[1], hAt = row[2];
                String tag = isLanUrl(hUrl) ? "[内网]" : "[外网]";
                TextView btn = new TextView(this);
                btn.setText(tag + " " + (hCo.isEmpty() ? hUrl : hCo + " · " + hUrl) + (hAt.isEmpty() ? "" : "\n" + hAt));
                btn.setTextSize(12);
                btn.setTextColor(0xFF1F2937);
                btn.setPadding(dp(10), dp(8), dp(10), dp(8));
                btn.setBackgroundColor(hUrl.equals(server) ? 0xFFEFF6FF : 0xFFF3F4F6);
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
                lp.setMargins(0, dp(2), 0, dp(2));
                btn.setLayoutParams(lp);
                btn.setOnClickListener(vv -> { in.setText(hUrl); });
                btn.setOnLongClickListener(vv -> {
                    new AlertDialog.Builder(this).setTitle("删除历史地址").setMessage("确认移除 " + hUrl + "？")
                            .setPositiveButton("删除", (dd, ww) -> { removeServerHistory(hUrl); btn.setVisibility(android.view.View.GONE); })
                            .setNegativeButton("取消", null).show();
                    return true;
                });
                box.addView(btn);
            }
        }
        AlertDialog d = new AlertDialog.Builder(this)
                .setTitle(first ? "连接 x.erp 服务器" : "切换服务器")
                .setView(box)
                .setPositiveButton("连接", null)
                .setNeutralButton("自动查找", null)
                .setNegativeButton(first ? "退出" : "取消", (dd, w) -> { if (server.isEmpty()) finish(); })
                .setCancelable(!first)
                .create();
        d.setOnShowListener(x -> {
            d.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                List<String> cands = candidateUrls(in.getText().toString());
                if (cands.isEmpty()) { toast("请填写服务器地址"); return; }
                d.dismiss();
                testAndUse(cands, first);
            });
            d.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> { d.dismiss(); discover(first); });
        });
        d.show();
    }

    private void testAndUse(List<String> cands, boolean first) {
        autoSwitchAttempted = false;
        String primary = cands.get(0);
        ProgressDialog pd = ProgressDialog.show(this, null, "正在连接 " + primary + " …", true, false);
        new Thread(() -> {
            String matched = null, firstErr = null;
            for (String u : cands) {
                String err = ping(u, 5000);
                if (err == null) { matched = u; break; }
                if (firstErr == null) firstErr = err;
            }
            String okUrl = matched, errMsg = firstErr;
            ui.post(() -> {
                pd.dismiss();
                if (okUrl != null) useServer(okUrl);
                else new AlertDialog.Builder(this).setTitle("连接失败").setMessage(primary + "\n\n" + errMsg + "\n\n请确认：地址和端口正确、服务端已启动；若使用域名请确认反代与证书正常。")
                        .setPositiveButton("重新填写", (d, w) -> askServer(first)).setCancelable(false).show();
            });
        }).start();
    }

    static final int MAX_SERVER_HISTORY = 8;
    private boolean autoSwitchAttempted = false;

    static boolean isLanUrl(String url) {
        if (url == null || url.isEmpty()) return false;
        try {
            String host = java.net.URI.create(url).getHost();
            if (host == null) return false;
            host = host.toLowerCase();
            if (host.equals("localhost") || host.endsWith(".local") || host.equals("127.0.0.1")) return true;
            if (host.matches("^10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$")) return true;
            if (host.matches("^192\\.168\\.\\d{1,3}\\.\\d{1,3}$")) return true;
            if (host.matches("^172\\.(1[6-9]|2\\d|3[0-1])\\.\\d{1,3}\\.\\d{1,3}$")) return true;
        } catch (Exception ignored) { }
        return false;
    }

    private List<String[]> loadServerHistory() {
        List<String[]> out = new ArrayList<>();
        try {
            org.json.JSONArray arr = new org.json.JSONArray(prefs.getString("server_history", "[]"));
            for (int i = 0; i < arr.length(); i++) {
                org.json.JSONObject o = arr.optJSONObject(i);
                if (o != null && !o.optString("url", "").isEmpty()) {
                    out.add(new String[]{ o.optString("url", ""), o.optString("companyName", ""), o.optString("lastUsedAt", ""), o.optString("serverId", ""), o.optBoolean("autoSwitchAllowed", false) ? "1" : "0" });
                }
            }
        } catch (Exception ignored) { }
        if (out.isEmpty() && server != null && !server.isEmpty()) {
            out.add(new String[]{ server, "", "", "", "0" });
        }
        return out;
    }

    private void recordServerHistory(String url, String companyName) {
        recordServerHistory(url, companyName, "", false);
    }

    private void recordServerHistory(String url, String companyName, String serverId) {
        recordServerHistory(url, companyName, serverId, false);
    }

    private void recordServerHistory(String url, String companyName, String serverId, boolean autoSwitchAllowed) {
        if (url == null || url.trim().isEmpty()) return;
        url = url.trim().replaceAll("/+$", "");
        List<String[]> cur = loadServerHistory();
        String co = companyName == null ? "" : companyName.trim();
        String sid = serverId == null ? "" : serverId.trim();
        boolean allowAuto = autoSwitchAllowed && !sid.isEmpty();
        for (String[] r : cur) {
            if (r[0].equals(url)) {
                if (co.isEmpty()) co = r[1];
                if (sid.isEmpty() && r.length > 3) sid = r[3];
            }
        }
        if (sid.isEmpty()) allowAuto = false;
        String now = new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.US).format(new java.util.Date());
        org.json.JSONArray next = new org.json.JSONArray();
        try {
            next.put(new org.json.JSONObject().put("url", url).put("companyName", co).put("serverId", sid).put("autoSwitchAllowed", allowAuto).put("lastUsedAt", now).put("isLan", isLanUrl(url)));
            for (String[] r : cur) {
                if (r[0].equals(url) || next.length() >= MAX_SERVER_HISTORY) continue;
                String rSid = r.length > 3 ? r[3] : "";
                boolean rAuto = r.length > 4 && "1".equals(r[4]) && !rSid.isEmpty();
                next.put(new org.json.JSONObject().put("url", r[0]).put("companyName", r[1]).put("serverId", rSid).put("autoSwitchAllowed", rAuto).put("lastUsedAt", r[2]).put("isLan", isLanUrl(r[0])));
            }
        } catch (Exception ignored) { }
        prefs.edit().putString("server_history", next.toString()).apply();
    }

    private void removeServerHistory(String url) {
        List<String[]> cur = loadServerHistory();
        org.json.JSONArray next = new org.json.JSONArray();
        for (String[] r : cur) {
            if (r[0].equals(url)) continue;
            String rSid = r.length > 3 ? r[3] : "";
            boolean rAuto = r.length > 4 && "1".equals(r[4]) && !rSid.isEmpty();
            try { next.put(new org.json.JSONObject().put("url", r[0]).put("companyName", r[1]).put("serverId", rSid).put("autoSwitchAllowed", rAuto).put("lastUsedAt", r[2]).put("isLan", isLanUrl(r[0]))); } catch (Exception ignored) { }
        }
        prefs.edit().putString("server_history", next.toString()).apply();
    }

    static String[] pingInfo(String url, int timeout) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url + "/api/ping").openConnection();
            c.setConnectTimeout(timeout);
            c.setReadTimeout(timeout);
            InputStream is = c.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[2048];
            int n;
            while ((n = is.read(b)) > 0 && bo.size() < 8192) bo.write(b, 0, n);
            String body = bo.toString("UTF-8");
            if (!body.contains("\"XERP\"")) return null;
            String co = "", sid = "", warn = "";
            boolean autoAllowed = false;
            try {
                org.json.JSONObject jo = new org.json.JSONObject(body);
                co = jo.optString("company", jo.optString("companyName", ""));
                sid = jo.optString("deploymentId", jo.optString("serverId", jo.optString("instanceId", "")));
                boolean certain = jo.optBoolean("deploymentIdentityCertain", false);
                autoAllowed = certain && jo.optBoolean("autoSwitchAllowed", false) && !sid.isEmpty();
                warn = jo.optString("deploymentIdentityWarning", "");
            } catch (Exception ignored) { }
            return new String[]{ url, co, sid, autoAllowed ? "1" : "0", warn };
        } catch (Exception e) { return null; }
        finally { if (c != null) c.disconnect(); }
    }

    private void tryAutoSwitchHistory(Runnable onNone) {
        if (autoSwitchAttempted) { if (onNone != null) onNone.run(); return; }
        autoSwitchAttempted = true;
        final String curUrl = server;
        final List<String[]> hist = loadServerHistory();
        String curCo = "", curSid = "";
        boolean curAutoAllowed = false;
        for (String[] r : hist) {
            if (r[0].equals(curUrl)) {
                curCo = r[1];
                if (r.length > 3) curSid = r[3];
                if (r.length > 4) curAutoAllowed = "1".equals(r[4]);
            }
        }
        final String targetCo = curCo;
        final String targetSid = curSid;
        // I6 #243: 仅在双方均存在非空部署实例 ID、deploymentIdentityCertain/autoSwitchAllowed 均为 true 且完全一致时才允许无确认自动切换
        if (targetSid.isEmpty() || !curAutoAllowed || hist.size() < 2) { if (onNone != null) onNone.run(); return; }
        new Thread(() -> {
            List<String[]> ok = Collections.synchronizedList(new ArrayList<>());
            java.util.concurrent.atomic.AtomicBoolean sawUncertain = new java.util.concurrent.atomic.AtomicBoolean(false);
            ExecutorService pool = Executors.newFixedThreadPool(Math.min(4, hist.size()));
            for (String[] r : hist) {
                if (r[0].equals(curUrl)) continue;
                final String cand = r[0];
                pool.execute(() -> {
                    String[] info = pingInfo(cand, 2500);
                    if (info == null) return;
                    String cSid = info.length > 2 ? info[2] : "";
                    boolean cAuto = info.length > 3 && "1".equals(info[3]);
                    if (!cSid.isEmpty() && targetSid.equals(cSid) && !cAuto) {
                        sawUncertain.set(true);
                        return;
                    }
                    boolean matched = cAuto && !cSid.isEmpty() && targetSid.equals(cSid);
                    if (matched) ok.add(info);
                });
            }
            pool.shutdown();
            try { pool.awaitTermination(3500, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) { }
            String[] pickedInfo = null;
            for (String[] info : ok) { if (isLanUrl(info[0])) { pickedInfo = info; break; } }
            if (pickedInfo == null && !ok.isEmpty()) pickedInfo = ok.get(0);
            final String best = pickedInfo != null ? pickedInfo[0] : null;
            final String bestCo = pickedInfo != null ? pickedInfo[1] : targetCo;
            final String bestSid = pickedInfo != null && pickedInfo.length > 2 ? pickedInfo[2] : targetSid;
            final boolean bestAuto = pickedInfo != null && pickedInfo.length > 3 && "1".equals(pickedInfo[3]);
            final boolean hasUncertain = sawUncertain.get();
            ui.post(() -> {
                if (best != null) {
                    recordServerHistory(best, bestCo, bestSid, bestAuto);
                    toast("已自动切换至同公司可用地址：" + best);
                    useServer(best);
                } else {
                    if (hasUncertain) toast("检测到历史服务器身份待确认，请手动选择确认连接");
                    if (onNone != null) onNone.run();
                }
            });
        }).start();
    }

    private void useServer(String url) {
        server = url;
        prefs.edit().putString("server", url).apply();
        recordServerHistory(url, "", "", false);
        new Thread(() -> {
            String[] info = pingInfo(url, 3000);
            if (info != null && ((info[1] != null && !info[1].isEmpty()) || (info.length > 2 && info[2] != null && !info[2].isEmpty()))) {
                recordServerHistory(url, info[1], info.length > 2 ? info[2] : "", info.length > 3 && "1".equals(info[3]));
            }
        }).start();
        web.clearHistory();
        showConnecting();
        openServer(++connSeq);  // 刚探测过，直接打开
        toast("正在连接 " + url);
    }

    /** 返回 null 表示是 x.erp 服务端，否则返回原因 */
    static String ping(String url, int timeout) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url + "/api/ping").openConnection();
            c.setConnectTimeout(timeout);
            c.setReadTimeout(timeout);
            InputStream is = c.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[2048];
            int n;
            while ((n = is.read(b)) > 0 && bo.size() < 8192) bo.write(b, 0, n);
            return bo.toString("UTF-8").contains("\"XERP\"") ? null : "该地址不是 x.erp 服务端";
        } catch (java.net.ConnectException e) {
            return "连接被拒绝（服务端未启动或端口不对）";
        } catch (java.net.SocketTimeoutException e) {
            return "连接超时";
        } catch (java.net.UnknownHostException e) {
            return "找不到该地址";
        } catch (Exception e) {
            return e.getClass().getSimpleName() + "：" + e.getMessage();
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /* ---------- 自动查找：扫描手机所在网段的 8686 端口 ---------- */
    private void discover(boolean first) {
        List<String> prefixes = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (a instanceof Inet4Address && a.isSiteLocalAddress()) {
                        String ip = a.getHostAddress();
                        String pre = ip.substring(0, ip.lastIndexOf('.') + 1);
                        if (!prefixes.contains(pre)) prefixes.add(pre);
                    }
                }
            }
        } catch (Exception ignored) { }
        if (prefixes.isEmpty()) {
            new AlertDialog.Builder(this).setMessage("手机没有连接局域网（Wi-Fi），无法自动查找。").setPositiveButton("好", (d, w) -> askServer(first)).show();
            return;
        }
        ProgressDialog pd = ProgressDialog.show(this, null, "正在局域网里查找 x.erp 服务器…", true, false);
        new Thread(() -> {
            List<String> found = Collections.synchronizedList(new ArrayList<>());
            ExecutorService pool = Executors.newFixedThreadPool(48);
            for (String pre : prefixes) for (int i = 1; i < 255; i++) {
                String url = "http://" + pre + i + ":" + DEFAULT_PORT;
                pool.execute(() -> { if (ping(url, 600) == null) found.add(url); });
            }
            pool.shutdown();
            try { pool.awaitTermination(30, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
            ui.post(() -> {
                pd.dismiss();
                if (found.isEmpty()) {
                    new AlertDialog.Builder(this).setTitle("没有找到")
                            .setMessage("在 " + String.join("*、", prefixes) + "* 网段的 " + DEFAULT_PORT + " 端口没有找到 x.erp。\n如果服务端改过端口，或不在同一网段，请手动填写地址。")
                            .setPositiveButton("手动填写", (d, w) -> askServer(first)).setCancelable(false).show();
                } else if (found.size() == 1) {
                    useServer(found.get(0));
                } else {
                    String[] items = found.toArray(new String[0]);
                    new AlertDialog.Builder(this).setTitle("找到多个服务器").setItems(items, (d, w) -> useServer(items[w]))
                            .setNegativeButton("手动填写", (d, w) -> askServer(first)).setCancelable(false).show();
                }
            });
        }).start();
    }

    private void markDone(String url) {
        if (!pageFailed && url != null && !server.isEmpty() && isSameOrigin(Uri.parse(url), server)) { pageDone = true; autoSwitchAttempted = false; hideConnecting(); }
    }

    private void showError(String why) {
        tryAutoSwitchHistory(null);
        hideConnecting();
        String html = "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><meta charset='utf-8'>"
                + "<style>body{font-family:sans-serif;padding:48px 24px;text-align:center;color:#1f2937}h2{margin:12px 0}p{color:#6b7280;line-height:1.6}"
                + "button{display:block;width:100%;max-width:320px;margin:12px auto;height:46px;border:0;border-radius:10px;font-size:16px}"
                + ".a{background:#4f46e5;color:#fff}.b{background:#eef2ff;color:#4f46e5}</style></head><body>"
                + "<div style='font-size:48px'>📡</div><h2>连不上 x.erp 服务器</h2><p>" + escape(server) + "<br>" + escape(why) + "</p>"
                + "<p>请确认手机连着店里 / 公司的 Wi-Fi，服务器已开机。</p>"
                + "<button class='a' onclick='XerpApp.retry()'>重试</button><button class='b' onclick='XerpApp.changeServer()'>更换服务器 / 切换历史地址</button></body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    static String escape(String s) { return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"); }

    /* ---------- 安卓客户端更新：自动检查，下载后交给系统安装程序，用户还要再确认一次 ---------- */
    private void autoCheckUpdate() {
        long last = prefs.getLong("lastUpdateCheck", 0);
        if (System.currentTimeMillis() - last < 24 * 3600 * 1000L) return;
        prefs.edit().putLong("lastUpdateCheck", System.currentTimeMillis()).apply();
        runUpdateCheck(false);
    }

    private void runUpdateCheck(boolean manual) {
        if (manual) ui.post(() -> toast("正在检查客户端更新…"));
        new Thread(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(UPDATE_MANIFEST).openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(8000);
                c.setRequestProperty("User-Agent", "x.erp/" + VERSION);
                int code = c.getResponseCode();
                if (code != 200) throw new Exception("HTTP " + code);
                JSONObject j = new JSONObject(readText(c.getInputStream()));
                JSONObject pkgs = j.optJSONObject("packages");
                JSONObject p = pkgs == null ? null : pkgs.optJSONObject("android");
                if (p == null) throw new Exception("更新清单里没有安卓版本");
                String latest = p.optString("version", "");
                int latestCode = p.optInt("versionCode", 0);
                boolean newer = latestCode > 0 ? latestCode > versionCode : compareVersion(latest, VERSION) > 0;
                if (!newer) {
                    if (manual) ui.post(() -> toast("已是最新版本 v" + VERSION));
                    return;
                }
                String url = p.optString("url", ""), sha = p.optString("sha256", "");
                if (url.isEmpty() || sha.isEmpty()) throw new Exception("更新清单缺少安装包地址");
                long size = p.optLong("size", 0);
                String notes = notesText(j.optJSONArray("notes"));
                ui.post(() -> showUpdateDialog(latest, url, sha, size, notes));
            } catch (Exception e) {
                if (manual) ui.post(() -> toast("检查更新失败：" + e.getMessage()));
            } finally {
                if (c != null) c.disconnect();
            }
        }).start();
    }

    private static String readText(InputStream in) throws Exception {
        try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = input.read(buf)) > 0) out.write(buf, 0, n);
            return out.toString("UTF-8");
        }
    }

    private static String notesText(JSONArray arr) {
        if (arr == null) return "";
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < arr.length(); i++) b.append("• ").append(arr.optString(i)).append('\n');
        return b.toString();
    }

    private void showUpdateDialog(String latest, String url, String sha, long size, String notes) {
        if (isFinishing() || isDestroyed()) return;
        String msg = "当前版本 v" + VERSION + "，最新版本 v" + latest + (size > 0 ? " · " + formatSize(size) : "") + "\n\n"
            + (notes == null ? "" : notes) + "\n下载后系统会再次确认安装，不会静默更新。";
        new AlertDialog.Builder(this)
            .setTitle("发现新版本 v" + latest)
            .setMessage(msg)
            .setPositiveButton("下载并安装", (d, w) -> downloadUpdate(latest, url, sha, size))
            .setNegativeButton("稍后", null)
            .show();
    }

    private void downloadUpdate(String version, String url, String sha, long size) {
        File base = getExternalFilesDir(null);
        if (base == null) base = getFilesDir();
        File dir = new File(base, "updates");
        if (!dir.exists() && !dir.mkdirs()) { toast("无法创建下载目录"); return; }
        File file = new File(dir, "xerp-" + version + ".apk");
        ProgressDialog pd = new ProgressDialog(this);
        pd.setTitle("下载 x.erp " + version);
        pd.setMessage("准备下载…");
        pd.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
        pd.setMax(100);
        pd.setCancelable(false);
        pd.show();
        new Thread(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(10000);
                c.setReadTimeout(30000);
                c.setRequestProperty("User-Agent", "x.erp/" + VERSION);
                int code = c.getResponseCode();
                if (code != 200) throw new Exception("HTTP " + code);
                long total = c.getContentLengthLong();
                if (total <= 0) total = size;
                long got = 0;
                int lastPct = -1;
                try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(file)) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        got += n;
                        if (total > 0) {
                            int pct = (int) (got * 100 / total);
                            if (pct != lastPct) {
                                lastPct = pct;
                                final int show = pct;
                                ui.post(() -> { if (pd.isShowing()) pd.setProgress(show); });
                            }
                        }
                    }
                }
                String hash = sha256(file);
                if (!hash.equalsIgnoreCase(sha)) throw new Exception("安装包 SHA-256 校验失败");
                ui.post(() -> { pd.dismiss(); installApk(file); });
            } catch (Exception e) {
                try { file.delete(); } catch (Exception ignored) { }
                ui.post(() -> { pd.dismiss(); toast("下载失败：" + e.getMessage()); });
            } finally {
                if (c != null) c.disconnect();
            }
        }).start();
    }

    private static String sha256(File file) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        StringBuilder s = new StringBuilder();
        for (byte b : md.digest()) s.append(String.format("%02x", b));
        return s.toString();
    }

    private void installApk(File file) {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            pendingInstall = file;
            prefs.edit().putString("pendingApk", file.getAbsolutePath()).apply();
            toast("请允许 x.erp 安装未知应用，返回后会继续安装");
            try { startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName()))); }
            catch (Exception e) { toast("请在系统设置里允许安装未知应用"); }
            return;
        }
        pendingInstall = null;
        prefs.edit().remove("pendingApk").apply();
        Uri uri = Uri.parse("content://com.xerp.client.updates/" + Uri.encode(file.getName()));
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(uri, "application/vnd.android.package-archive");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try { startActivity(i); }
        catch (ActivityNotFoundException e) { toast("没有找到系统安装程序"); }
    }

    private static String formatSize(long n) {
        if (n >= 1024 * 1024) return String.format("%.1f MB", n / 1024.0 / 1024.0);
        return Math.max(1, Math.round(n / 1024.0)) + " KB";
    }

    private static int compareVersion(String a, String b) {
        String[] x = String.valueOf(a).split("\\."), y = String.valueOf(b).split("\\.");
        for (int i = 0; i < 3; i++) {
            int n = i < x.length ? parseInt(x[i]) : 0, m = i < y.length ? parseInt(y[i]) : 0;
            if (n != m) return n - m;
        }
        return 0;
    }

    private static int parseInt(String s) {
        try { return Integer.parseInt(s); } catch (Exception e) { return 0; }
    }

    /* ---------- 页面调用的手机能力 ---------- */
    private boolean inventoryScanOpen;
    private String activeScanReqId;
    private String activeDocScanReqId;
    private String activeScanLegacySnap;
    private String activeDocLegacySnap;
    private String activeInventorySession;
    private boolean legacyServerScanWarned;
    private long scanGen;

    private void invalidateAllNativeScans() {
        scanGen++;
        activeScanReqId = null;
        activeDocScanReqId = null;
        activeScanLegacySnap = null;
        activeDocLegacySnap = null;
        activeInventorySession = null;
        inventoryScanOpen = false;
    }

    private static String decodeJsString(String raw) {
        if (raw == null || "null".equals(raw)) return "";
        try {
            Object v = new org.json.JSONTokener(raw).nextValue();
            return v instanceof String ? (String) v : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static final String LEGACY_SESSION_EXPR =
            "JSON.stringify(["
            + "String((typeof ME!=='undefined'&&ME&&(ME.id||ME.username))||''),"
            + "String((typeof LS!=='undefined'&&LS&&typeof LS.get==='function'&&LS.get('token'))||(typeof localStorage!=='undefined'&&localStorage?localStorage.getItem('erp_token'):'')||''),"
            + "String((typeof PORTAL_COMPANY!=='undefined'&&PORTAL_COMPANY&&PORTAL_COMPANY.code)||''),"
            + "String(location.origin||'')"
            + "])";

    private static final String LEGACY_SESSION_PROBE_JS =
            "(function(){try{"
            + "if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return 'V2';"
            + "var me=(typeof ME!=='undefined'&&ME)?ME:null;"
            + "if(!me||!(me.id||me.username))return 'NO_AUTH';"
            + "return 'OK:'+" + LEGACY_SESSION_EXPR + ";"
            + "}catch(e){return 'ERR';}})()";

    private void startLegacyCompatibleScan(final boolean isDoc) {
        ui.post(() -> {
            if (web == null || isDestroyed() || isFinishing()) return;
            final long probeGen = ++scanGen;
            web.evaluateJavascript(LEGACY_SESSION_PROBE_JS, raw -> {
                if (isDestroyed() || isFinishing() || probeGen != scanGen) return;
                String res = decodeJsString(raw);
                if ("V2".equals(res)) {
                    return;
                }
                if ("NO_AUTH".equals(res)) {
                    toast("请先登录");
                    return;
                }
                if (!res.startsWith("OK:")) {
                    toast("当前服务端版本较旧且状态无法校验，请升级服务端或手动输入条码/单号");
                    return;
                }
                String snap = res.substring(3);
                String rid = (isDoc ? "legacy_doc_" : "legacy_scan_") + (++scanGen);
                if (isDoc) {
                    activeDocScanReqId = rid;
                    activeDocLegacySnap = snap;
                } else {
                    activeScanReqId = rid;
                    activeScanLegacySnap = snap;
                }
                if (!legacyServerScanWarned) {
                    legacyServerScanWarned = true;
                    toast("服务端版本较旧，已启用会话隔离兼容扫码；建议尽快升级服务端");
                }
                startActivityForResult(new Intent(MainActivity.this, ScanActivity.class)
                        .putExtra("scanReqId", rid), isDoc ? REQ_DOC_SCAN : REQ_SCAN);
            });
        });
    }

    class Bridge {
        @JavascriptInterface public String version() { return VERSION; }
        @JavascriptInterface public String server() { return server; }
        @JavascriptInterface public int scanBridgeVersion() { return 2; }
        @JavascriptInterface public void checkAppUpdate() { runUpdateCheck(true); }

        @JavascriptInterface public void scanDocumentWithReq(String reqId) {
            final String rid = reqId == null ? "" : reqId.trim();
            if (rid.isEmpty()) return;
            ui.post(() -> {
                activeDocScanReqId = rid;
                activeDocLegacySnap = null;
                scanGen++;
                startActivityForResult(new Intent(MainActivity.this, ScanActivity.class)
                        .putExtra("scanReqId", rid), REQ_DOC_SCAN);
            });
        }
        @JavascriptInterface public void scanWithReq(String reqId) {
            final String rid = reqId == null ? "" : reqId.trim();
            if (rid.isEmpty()) return;
            ui.post(() -> {
                activeScanReqId = rid;
                activeScanLegacySnap = null;
                scanGen++;
                startActivityForResult(new Intent(MainActivity.this, ScanActivity.class)
                        .putExtra("scanReqId", rid), REQ_SCAN);
            });
        }
        @JavascriptInterface public void scanDocument() {
            startLegacyCompatibleScan(true);
        }
        @JavascriptInterface public void scan() {
            startLegacyCompatibleScan(false);
        }

        @JavascriptInterface public void cancelScan(String reqId) {
            final String rid = reqId == null ? "" : reqId.trim();
            ui.post(() -> {
                scanGen++;
                if (rid.isEmpty()) {
                    activeScanReqId = null;
                    activeDocScanReqId = null;
                    activeScanLegacySnap = null;
                    activeDocLegacySnap = null;
                    activeInventorySession = null;
                    inventoryScanOpen = false;
                    return;
                }
                if (rid.equals(activeScanReqId)) {
                    activeScanReqId = null;
                    activeScanLegacySnap = null;
                }
                if (rid.equals(activeDocScanReqId)) {
                    activeDocScanReqId = null;
                    activeDocLegacySnap = null;
                }
                if (rid.equals(activeInventorySession)) {
                    activeInventorySession = null;
                    inventoryScanOpen = false;
                }
            });
        }

        @JavascriptInterface public void scanInventory(String session, String warehouse) {
            final String sess = session == null ? "" : session.trim();
            if (sess.isEmpty()) return;
            ui.post(() -> {
                if (inventoryScanOpen && sess.equals(activeInventorySession)) return;
                inventoryScanOpen = true;
                activeInventorySession = sess;
                final long myGen = ++scanGen;
                ResultReceiver receiver = new ResultReceiver(ui) {
                    @Override protected void onReceiveResult(int ignored, Bundle data) {
                        ResultReceiver reply = data.getParcelable("reply");
                        if (reply == null) return;
                        if (myGen != scanGen || !sess.equals(activeInventorySession)) {
                            Bundle response = new Bundle();
                            response.putString("result", "{\"error\":\"扫码会话已取消\"}");
                            reply.send(0, response);
                            return;
                        }
                        String script = "window.__xerpInventoryScan && window.__xerpInventoryScan("
                                + JSONObject.quote(sess) + "," + JSONObject.quote(data.getString("code")) + ")";
                        web.evaluateJavascript(script, result -> {
                            Bundle response = new Bundle();
                            response.putString("result", result);
                            reply.send(0, response);
                        });
                    }
                };
                startActivityForResult(new Intent(MainActivity.this, ScanActivity.class)
                        .putExtra("inventoryReceiver", receiver)
                        .putExtra("warehouse", warehouse)
                        .putExtra("inventorySession", sess), REQ_INVENTORY_SCAN);
            });
        }

        @JavascriptInterface public void changeServer() { ui.post(() -> askServer(false)); }

        @JavascriptInterface public void retry() { ui.post(() -> { if (server.isEmpty()) askServer(true); else connect(); }); }

        /** 用系统应用打开临时文件（如 PDF 预览），通过只读 ContentProvider 授权，不暴露 blob: 链接 */
        @JavascriptInterface public void openFile(String name, String mime, String base64) {
            if (base64 == null || base64.isEmpty()) { ui.post(() -> toast("附件内容为空")); return; }
            File ready = null;
            try {
                File dir = new File(getCacheDir(), "document-preview");
                if (!dir.isDirectory() && !dir.mkdirs()) throw new java.io.IOException("无法建立预览目录");
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) if (System.currentTimeMillis() - f.lastModified() > 86400000L) f.delete();
                ready = File.createTempFile("pdf-", ".pdf", dir);
                try (OutputStream os = new FileOutputStream(ready)) {
                    for (int k = 0; k < base64.length(); k += 65536) {
                        os.write(Base64.decode(base64.substring(k, Math.min(base64.length(), k + 65536)), Base64.DEFAULT));
                    }
                }
            } catch (Exception ex) {
                if (ready != null) ready.delete();
                ui.post(() -> toast("无法准备附件预览，请检查剩余空间后重试"));
                return;
            }
            final File file = ready;
            final String displayName = (name == null || name.trim().isEmpty()) ? "attachment.pdf" : name.trim();
            final String safeMime = (mime == null || mime.trim().isEmpty()) ? "application/pdf" : mime.trim();
            ui.post(() -> {
                if (isDestroyed() || isFinishing()) { file.delete(); return; }
                Uri uri = new Uri.Builder()
                        .scheme("content")
                        .authority(getPackageName() + ".attachments")
                        .appendPath("preview")
                        .appendPath(file.getName())
                        .appendQueryParameter("name", displayName)
                        .build();
                Intent i = new Intent(Intent.ACTION_VIEW);
                i.setDataAndType(uri, safeMime);
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    startActivity(Intent.createChooser(i, "选择应用打开 PDF"));
                } catch (ActivityNotFoundException e) {
                    toast("未找到可打开 PDF 的应用，请点「保存到手机」后用其他应用查看");
                }
            });
        }

        /** 保存导出的文件：让用户选择保存位置（不需要存储权限） */
        @JavascriptInterface public void saveFile(String name, String mime, String base64) {
            if (!saving.compareAndSet(false, true)) { ui.post(() -> toast("已有文件正在导出，请稍候")); return; }
            File tmp = null;
            try {
                tmp = File.createTempFile("xerp-export-", ".tmp", getCacheDir());
                try (OutputStream os = new FileOutputStream(tmp)) {
                    for (int k = 0; k < base64.length(); k += 65536) {
                        os.write(Base64.decode(base64.substring(k, Math.min(base64.length(), k + 65536)), Base64.DEFAULT));
                    }
                }
            } catch (Exception ex) {
                if (tmp != null) tmp.delete();
                saving.set(false);
                ui.post(() -> toast("导出失败，请检查剩余空间后重试"));
                return;
            }
            final File ready = tmp;
            ui.post(() -> {
                if (isDestroyed() || isFinishing()) { ready.delete(); saving.set(false); return; }
                pendingSave = ready;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType(mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                i.putExtra(Intent.EXTRA_TITLE, name);
                try { startActivityForResult(i, REQ_SAVE); } catch (RuntimeException e) { ready.delete(); pendingSave = null; saving.set(false); toast("没有可以保存文件的应用"); }
            });
        }

        /** 打印：用一个隐藏的 WebView 排版，交给系统打印（可选打印机或「另存为 PDF」） */
        @JavascriptInterface public void print(String title, String html) {
            ui.post(() -> {
                if (printView != null) { toast("正在打印，请完成当前任务后重试"); return; }
                final PrintAttributes attrs = buildPrintAttributes(html);
                printView = new WebView(MainActivity.this);
                printView.setWebViewClient(new WebViewClient() {
                    private boolean started;
                    @Override public void onPageFinished(WebView v, String url) {
                        if (v != printView || started) return;
                        started = true;
                        PrintManager pm = (PrintManager) getSystemService(Context.PRINT_SERVICE);
                        String t = title == null || title.isEmpty() ? "x.erp" : title;
                        try {
                            android.print.PrintDocumentAdapter delegate = v.createPrintDocumentAdapter(t);
                            android.print.PrintJob job = pm.print(t, new android.print.PrintDocumentAdapter() {
                                @Override public void onStart() { delegate.onStart(); }
                                @Override public void onLayout(PrintAttributes oldAttrs, PrintAttributes newAttrs, android.os.CancellationSignal signal, LayoutResultCallback cb, android.os.Bundle extras) {
                                    delegate.onLayout(oldAttrs,newAttrs,signal,cb,extras);
                                }
                                @Override public void onWrite(android.print.PageRange[] pages, android.os.ParcelFileDescriptor out, android.os.CancellationSignal signal, WriteResultCallback cb) {
                                    delegate.onWrite(pages,out,signal,cb);
                                }
                                @Override public void onFinish() {
                                    try { delegate.onFinish(); } finally { releasePrintView(v); }
                                }
                            }, attrs);
                            if (job == null) releasePrintView(v);
                        } catch (RuntimeException e) { releasePrintView(v); toast("无法启动打印，请检查系统打印服务"); }
                    }
                });
                printView.loadDataWithBaseURL(server.isEmpty() ? null : server + "/", html, "text/html", "utf-8", null);
            });
        }

        private PrintAttributes buildPrintAttributes(String html) {
            PrintAttributes.Builder b = new PrintAttributes.Builder();
            if (html != null) {
                java.util.regex.Matcher m = java.util.regex.Pattern
                        .compile("@page\\s*\\{[^}]*size\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)mm\\s+([0-9]+(?:\\.[0-9]+)?)mm")
                        .matcher(html);
                if (m.find()) {
                    double wMm = Double.parseDouble(m.group(1));
                    double hMm = Double.parseDouble(m.group(2));
                    int wMils = (int) Math.round(wMm / 25.4 * 1000.0);
                    int hMils = (int) Math.round(hMm / 25.4 * 1000.0);
                    b.setMediaSize(new PrintAttributes.MediaSize("XERP_" + (int) Math.round(wMm) + "X" + (int) Math.round(hMm),
                            (int) Math.round(wMm) + "x" + (int) Math.round(hMm) + "mm", wMils, hMils));
                    if (wMm <= 100.0) {
                        b.setResolution(new PrintAttributes.Resolution("THERMAL_203", "203dpi", 203, 203));
                        b.setMinMargins(PrintAttributes.Margins.NO_MARGINS);
                    }
                }
            }
            return b.build();
        }

        @JavascriptInterface public void toast(String msg) { ui.post(() -> MainActivity.this.toast(msg)); }
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == REQ_DOC_SCAN) {
            final String returnedId = data != null ? data.getStringExtra("scanReqId") : null;
            final String currentId = activeDocScanReqId;
            final String legacySnap = activeDocLegacySnap;
            if (currentId == null || currentId.isEmpty()) return;
            if (returnedId == null || !returnedId.equals(currentId)) return;
            activeDocScanReqId = null;
            activeDocLegacySnap = null;
            if (legacySnap != null) {
                if (res == RESULT_OK && data != null) {
                    String code = data.getStringExtra("code");
                    String script = "(function(code,rid,expected){try{"
                            + "if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return;"
                            + "var me=(typeof ME!=='undefined'&&ME)?ME:null;"
                            + "if(!me||" + LEGACY_SESSION_EXPR + "!==expected){"
                            + "if(typeof toast==='function')toast('登录状态或公司已变更，扫码结果已取消','error');"
                            + "return;}"
                            + "if(window.__xerpDocScan)window.__xerpDocScan(code,rid);"
                            + "}catch(e){}})("
                            + JSONObject.quote(code) + ","
                            + JSONObject.quote(currentId) + ","
                            + JSONObject.quote(legacySnap) + ")";
                    web.evaluateJavascript(script, null);
                }
                return;
            }
            if (res == RESULT_OK && data != null) {
                web.evaluateJavascript("window.__xerpDocScan&&window.__xerpDocScan("
                        + JSONObject.quote(data.getStringExtra("code")) + ","
                        + JSONObject.quote(currentId) + ")", null);
            } else {
                web.evaluateJavascript("window.__xerpDocScanCancel&&window.__xerpDocScanCancel("
                        + JSONObject.quote(currentId) + ")", null);
            }
        } else if (req == REQ_SCAN) {
            final String returnedId = data != null ? data.getStringExtra("scanReqId") : null;
            final String currentId = activeScanReqId;
            final String legacySnap = activeScanLegacySnap;
            if (currentId == null || currentId.isEmpty()) return;
            if (returnedId == null || !returnedId.equals(currentId)) return;
            activeScanReqId = null;
            activeScanLegacySnap = null;
            if (legacySnap != null) {
                if (res == RESULT_OK && data != null) {
                    String code = data.getStringExtra("code");
                    String script = "(function(code,rid,expected){try{"
                            + "if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return;"
                            + "var me=(typeof ME!=='undefined'&&ME)?ME:null;"
                            + "if(!me||" + LEGACY_SESSION_EXPR + "!==expected){"
                            + "if(typeof pendingComboScan!=='undefined')pendingComboScan=null;"
                            + "if(typeof toast==='function')toast('登录状态或公司已变更，扫码结果已取消','error');"
                            + "return;}"
                            + "if(window.__xerpScanResult)window.__xerpScanResult(code,rid);"
                            + "}catch(e){}})("
                            + JSONObject.quote(code) + ","
                            + JSONObject.quote(currentId) + ","
                            + JSONObject.quote(legacySnap) + ")";
                    web.evaluateJavascript(script, null);
                } else {
                    String script = "(function(expected){try{"
                            + "if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return;"
                            + "if(" + LEGACY_SESSION_EXPR + "===expected&&typeof pendingComboScan!=='undefined')pendingComboScan=null;"
                            + "}catch(e){}})(" + JSONObject.quote(legacySnap) + ")";
                    web.evaluateJavascript(script, null);
                }
                return;
            }
            if (res == RESULT_OK && data != null) {
                String code = data.getStringExtra("code");
                web.evaluateJavascript("window.__xerpScanResult&&window.__xerpScanResult("
                        + JSONObject.quote(code) + ","
                        + JSONObject.quote(currentId) + ")", null);
            } else {
                web.evaluateJavascript("window.__xerpScanCancel&&window.__xerpScanCancel("
                        + JSONObject.quote(currentId) + ")", null);
            }
        } else if (req == REQ_INVENTORY_SCAN) {
            final String returnedSess = data != null ? data.getStringExtra("inventorySession") : null;
            if (returnedSess == null || returnedSess.equals(activeInventorySession)) {
                inventoryScanOpen = false;
                activeInventorySession = null;
            }
        } else if (req == REQ_FILE) {
            Uri[] values = null;
            if (res == RESULT_OK) {
                if (cameraOutput != null) values = new Uri[]{cameraOutput};
                else if (data != null && data.getClipData()!=null) {
                    android.content.ClipData clips=data.getClipData();
                    List<Uri> selected=new ArrayList<>();
                    for(int n=0;n<clips.getItemCount();n++) {
                        Uri u=clips.getItemAt(n).getUri();
                        if(u!=null && !selected.contains(u)) selected.add(u);
                    }
                    values=selected.toArray(new Uri[0]);
                } else if(data!=null && data.getData()!=null) values=new Uri[]{data.getData()};
            }
            finishFileSelection(values);
        } else if (req == REQ_SAVE) {
            final File file = pendingSave;
            if (file == null) return;
            final Uri dest = res == RESULT_OK && data != null ? data.getData() : null;
            if (dest == null) { file.delete(); saving.set(false); }
            else new Thread(() -> {
                try (InputStream in = new FileInputStream(file);
                     OutputStream os = getContentResolver().openOutputStream(dest)) {
                    byte[] buffer = new byte[65536];
                    for (int n; (n = in.read(buffer)) != -1;) os.write(buffer, 0, n);
                    os.flush();
                } catch (Exception e) {
                    ui.post(() -> toast("保存失败，请检查空间并重新选择位置"));
                    return;
                } finally { file.delete(); saving.set(false); }
                ui.post(() -> toast("已保存"));
            }, "xerp-export").start();
            pendingSave = null;
        }
    }

    void toast(String msg) {
        Toast t = Toast.makeText(this, msg, Toast.LENGTH_SHORT);
        t.setGravity(Gravity.CENTER, 0, 0);
        t.show();
    }

    int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private void resumePendingInstall() {
        String path = prefs.getString("pendingApk", "");
        File f = pendingInstall != null ? pendingInstall : (path.isEmpty() ? null : new File(path));
        if (f == null || !f.isFile()) {
            if (!path.isEmpty()) prefs.edit().remove("pendingApk").apply();
            return;
        }
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) return;
        ui.postDelayed(() -> installApk(f), 400);
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumePendingInstall();
    }

    private void releasePrintView(WebView v) {
        if (v == null || printView != v) return;
        printView = null;
        v.stopLoading();
        v.destroy();
    }

    @Override
    protected void onDestroy() {
        invalidateAllNativeScans();
        releasePrintView(printView);
        if (pendingSave != null) pendingSave.delete();
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
