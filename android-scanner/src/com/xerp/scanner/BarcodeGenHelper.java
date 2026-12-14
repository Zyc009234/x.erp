package com.xerp.scanner;

import android.app.Activity;
import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.EncodeHintType;
import com.google.zxing.MultiFormatWriter;
import com.google.zxing.common.BitMatrix;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

public final class BarcodeGenHelper {
    private static final SecureRandom RNG = new SecureRandom();
    public static final int DEFAULT_DPI = 203;
    private static final String[] EAN_L = {"0001101","0011001","0010011","0111101","0100011","0110001","0101111","0111011","0110111","0001011"};
    private static final String[] EAN_G = {"0100111","0110011","0011011","0100001","0011101","0111001","0000101","0010001","0001001","0010111"};
    private static final String[] EAN_R = {"1110010","1100110","1101100","1000010","1011100","1001110","1010000","1000100","1001000","1110100"};
    private static final String[] EAN_P = {"LLLLLL","LLGLGG","LLGGLG","LLGGGL","LGLLGG","LGGLLG","LGGGLL","LGLGLG","LGLGGL","LGGLGL"};
    private static final String[] C128 = ("212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 "
            + "221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 "
            + "223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 "
            + "131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 "
            + "113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 "
            + "312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 "
            + "112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 "
            + "121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 "
            + "131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112").split(" ");

    private static WebView printWebView;

    private BarcodeGenHelper() { }

    public static String generateInternalEan13(Set<String> usedCodes) {
        for (int attempt = 0; attempt < 200; attempt++) {
            StringBuilder sb = new StringBuilder("20");
            for (int i = 0; i < 10; i++) sb.append(RNG.nextInt(10));
            String body = sb.toString();
            int sum = 0;
            for (int i = 0; i < 12; i++) {
                int d = body.charAt(i) - '0';
                sum += (i % 2 == 0) ? d : d * 3;
            }
            int check = (10 - (sum % 10)) % 10;
            String code = body + check;
            if (usedCodes == null || !usedCodes.contains(code)) return code;
        }
        return "20" + (System.currentTimeMillis() % 10000000000L);
    }

    public static Bitmap renderBarcodeBitmap(String text, BarcodeFormat fmt, int width, int height) {
        try {
            Map<EncodeHintType, Object> hints = new EnumMap<>(EncodeHintType.class);
            hints.put(EncodeHintType.MARGIN, 1);
            hints.put(EncodeHintType.CHARACTER_SET, "UTF-8");
            BitMatrix m = new MultiFormatWriter().encode(text, fmt, width, height, hints);
            int w = m.getWidth(), h = m.getHeight();
            int[] pixels = new int[w * h];
            for (int y = 0; y < h; y++) {
                int off = y * w;
                for (int x = 0; x < w; x++) pixels[off + x] = m.get(x, y) ? Color.BLACK : Color.WHITE;
            }
            Bitmap bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
            bmp.setPixels(pixels, 0, w, 0, 0, w, h);
            return bmp;
        } catch (Exception e) {
            return null;
        }
    }

    public static boolean supportsCode128(String text) {
        if (text == null || text.isEmpty()) return false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c < 32 || c > 126) return false;
        }
        return true;
    }

    public static void showFullscreenBarcode(Activity act, String title, String subtitle, String code) {
        if (code == null || code.trim().isEmpty()) {
            Ui.toast(act, "该商品还没有条码");
            return;
        }
        Dialog d = new Dialog(act);
        d.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout root = Ui.col(act);
        root.setBackgroundColor(Color.WHITE);
        root.setGravity(Gravity.CENTER);
        root.setPadding(Ui.dp(act, 24), Ui.dp(act, 32), Ui.dp(act, 24), Ui.dp(act, 24));

        TextView tTitle = Ui.tv(act, title, 20, Ui.INK, true);
        tTitle.setGravity(Gravity.CENTER);
        root.addView(tTitle);
        if (subtitle != null && !subtitle.isEmpty()) {
            TextView tSub = Ui.tv(act, subtitle, 14, Ui.MUTED, false);
            tSub.setGravity(Gravity.CENTER);
            tSub.setPadding(0, Ui.dp(act, 4), 0, Ui.dp(act, 16));
            root.addView(tSub);
        }

        ImageView img = new ImageView(act);
        img.setAdjustViewBounds(true);
        img.setPadding(Ui.dp(act, 12), Ui.dp(act, 16), Ui.dp(act, 12), Ui.dp(act, 16));
        img.setBackground(Ui.outlined(act, Color.WHITE, Ui.LINE, 1, 12));
        root.addView(img, new LinearLayout.LayoutParams(-1, Ui.dp(act, 220)));

        TextView tCode = Ui.tv(act, code, 22, Ui.INK, true);
        tCode.setGravity(Gravity.CENTER);
        tCode.setPadding(0, Ui.dp(act, 12), 0, Ui.dp(act, 18));
        root.addView(tCode);

        final boolean[] isQr = {!supportsCode128(code)};
        Runnable draw = () -> {
            Bitmap b = isQr[0]
                    ? renderBarcodeBitmap(code, BarcodeFormat.QR_CODE, 600, 600)
                    : renderBarcodeBitmap(code, BarcodeFormat.CODE_128, 900, 320);
            if (b != null) img.setImageBitmap(b);
        };
        draw.run();

        LinearLayout bar = Ui.row(act);
        Button switchBtn = Ui.outlineBtn(act, isQr[0] ? "切换一维条码" : "切换二维码", Ui.LINE, Ui.INK);
        switchBtn.setOnClickListener(v -> {
            isQr[0] = !isQr[0];
            switchBtn.setText(isQr[0] ? "切换一维条码" : "切换二维码");
            draw.run();
        });
        Button copyBtn = Ui.outlineBtn(act, "复制条码", Ui.ACCENT, Ui.ACCENT);
        copyBtn.setOnClickListener(v -> {
            ClipboardManager cm = (ClipboardManager) act.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("barcode", code));
            Ui.toast(act, "已复制：" + code);
        });
        bar.addView(switchBtn, new LinearLayout.LayoutParams(0, -2, 1));
        bar.addView(Ui.space(act, 10, 1));
        bar.addView(copyBtn, new LinearLayout.LayoutParams(0, -2, 1));
        root.addView(bar, new LinearLayout.LayoutParams(-1, -2));

        Button close = Ui.btn(act, "关闭", Ui.PRIMARY, Color.WHITE);
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(-1, Ui.dp(act, 48));
        clp.topMargin = Ui.dp(act, 12);
        close.setOnClickListener(v -> d.dismiss());
        root.addView(close, clp);

        d.setContentView(root);
        Window w = d.getWindow();
        if (w != null) w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        d.show();
    }

    public static boolean isValidEan13(String text) {
        if (text == null || text.length() != 13) return false;
        int sum = 0;
        for (int i = 0; i < 12; i++) {
            char c = text.charAt(i);
            if (c < '0' || c > '9') return false;
            sum += (c - '0') * (i % 2 == 0 ? 1 : 3);
        }
        char last = text.charAt(12);
        if (last < '0' || last > '9') return false;
        return ((10 - (sum % 10)) % 10) == (last - '0');
    }

    public static BarcodeFormat selectFormat(String text) {
        return selectFormat(text, "auto");
    }

    public static BarcodeFormat selectFormat(String text, String symbology) {
        if ("qr".equals(symbology)) return BarcodeFormat.QR_CODE;
        if ("code128".equals(symbology)) return supportsCode128(text) ? BarcodeFormat.CODE_128 : BarcodeFormat.QR_CODE;
        if (isValidEan13(text)) return BarcodeFormat.EAN_13;
        if (supportsCode128(text)) return BarcodeFormat.CODE_128;
        return BarcodeFormat.QR_CODE;
    }

    public static final class LabelLayout {
        public final int wMm, hMm, dpi, dotsPerModule, totalModules, nameMaxLines;
        public final boolean sheet, autoFit;
        public final BarcodeFormat format;
        public final double padX, padY, innerW, innerH, barWmm, barH, gapMm, needH;
        public final double coPt, namePt, specPt, pricePt, codePt;
        public final List<String> issues;

        public LabelLayout(int wMm, int hMm, boolean sheet, boolean autoFit, int dpi, BarcodeFormat format,
                           int totalModules, int dotsPerModule, double padX, double padY, double innerW, double innerH,
                           double barWmm, double barH, double gapMm, int nameMaxLines,
                           double coPt, double namePt, double specPt, double pricePt, double codePt,
                           double needH, List<String> issues) {
            this.wMm = wMm; this.hMm = hMm; this.sheet = sheet; this.autoFit = autoFit; this.dpi = dpi;
            this.format = format; this.totalModules = totalModules; this.dotsPerModule = dotsPerModule;
            this.padX = padX; this.padY = padY; this.innerW = innerW; this.innerH = innerH;
            this.barWmm = barWmm; this.barH = barH; this.gapMm = gapMm; this.nameMaxLines = nameMaxLines;
            this.coPt = coPt; this.namePt = namePt; this.specPt = specPt; this.pricePt = pricePt;
            this.codePt = codePt; this.needH = needH; this.issues = issues;
        }
    }

    public static int[] paperSize(String tpl) {
        if ("l2020".equals(tpl)) return new int[]{20, 20, 0};
        if ("l4020".equals(tpl)) return new int[]{40, 20, 0};
        if ("l5030".equals(tpl)) return new int[]{50, 30, 0};
        if ("l6040".equals(tpl)) return new int[]{60, 40, 0};
        if ("a4".equals(tpl)) return new int[]{70, 37, 1};
        return new int[]{40, 30, 0};
    }

    private static int countCode128Modules(String text) {
        if (!supportsCode128(text)) return 0;
        boolean allDigitsEven = text.length() >= 4 && text.length() % 2 == 0 && text.matches("^\\d+$");
        int dataSyms = allDigitsEven ? (text.length() / 2) : text.length();
        return (dataSyms + 3) * 11 + 2 + 20;
    }

    private static int estLines(String txt, double pt, double innerW, int maxLines) {
        if (txt == null || txt.isEmpty()) return 0;
        double units = 0;
        for (int i = 0; i < txt.length(); i++) units += txt.charAt(i) > 127 ? 1.0 : 0.55;
        double perLine = Math.max(4.0, innerW / Math.max(1.2, pt * 0.3528));
        return Math.min(maxLines, Math.max(1, (int) Math.ceil(units / perLine)));
    }

    public static LabelLayout computeLayout(String tpl, boolean autoFit, int dpi, boolean showCo, String companyName,
                                            String prodName, String spec, boolean showPrice, String code) {
        return computeLayout(tpl, autoFit, dpi, showCo, companyName, prodName, spec, showPrice, code, "auto");
    }

    public static LabelLayout computeLayout(String tpl, boolean autoFit, int dpi, boolean showCo, String companyName,
                                            String prodName, String spec, boolean showPrice, String code, String symbology) {
        int[] sz = paperSize(tpl);
        int wMm = sz[0], hMm = sz[1];
        boolean sheet = sz[2] == 1;
        int effDpi = dpi > 0 ? dpi : DEFAULT_DPI;
        double fs = Math.min(wMm, hMm * 1.4) / 40.0;
        boolean compact = hMm <= 20;
        double padY = autoFit ? (compact ? 0.8 : 1.2) : (compact ? Math.min(1.0, 1.5 * fs) : 1.5 * fs);
        double padX = autoFit ? (wMm <= 25 ? 1.0 : 1.5) : 2.0 * fs;
        double innerW = wMm - 2.0 * padX;
        double innerH = hMm - 2.0 * padY;

        BarcodeFormat fmt = selectFormat(code, symbology);
        boolean isQr = fmt == BarcodeFormat.QR_CODE;
        int totalMods = fmt == BarcodeFormat.EAN_13 ? 113 : (fmt == BarcodeFormat.CODE_128 ? countCode128Modules(code) : 25);
        double minBarH = isQr ? (compact ? 8.5 : 11.5) : (compact ? 5.2 : 7.0);

        boolean hasCo = showCo && companyName != null && !companyName.isEmpty();
        boolean hasSpec = spec != null && !spec.isEmpty();
        double coPt = 6.5 * fs, namePt = 9.0 * fs, specPt = 7.0 * fs, pricePt = 11.0 * fs, codePt = 7.0 * fs;
        double barH = isQr ? Math.min(innerW, Math.max(minBarH, hMm * 0.56)) : (compact ? Math.max(minBarH, hMm * 0.30) : hMm * 0.30);
        double gapMm = compact ? 0.3 : 0.6;
        int nameMaxLines = compact ? 1 : 2;
        if (isQr && !autoFit) {
            double baseTextH = (hasCo ? coPt * 0.3528 * 1.15 : 0)
                    + estLines(prodName, namePt, innerW, nameMaxLines) * namePt * 0.3528 * 1.15
                    + (hasSpec ? specPt * 0.3528 * 1.15 : 0)
                    + (showPrice ? pricePt * 0.3528 * 1.15 : 0)
                    + codePt * 0.3528 * 1.1;
            int baseBlocks = 2 + (hasCo ? 1 : 0) + 1 + (hasSpec ? 1 : 0) + (showPrice ? 1 : 0);
            double spare = Math.max(minBarH, innerH - baseTextH - Math.max(1, baseBlocks - 1) * gapMm);
            barH = Math.min(innerW, spare);
        }

        if (autoFit) {
            double[] scales = {1.0, 0.92, 0.85, 0.78, 0.72, 0.66};
            for (double sc : scales) {
                coPt = Math.max(5.0, 6.5 * fs * sc);
                namePt = Math.max(6.0, 9.0 * fs * sc);
                specPt = Math.max(5.0, 7.0 * fs * sc);
                pricePt = Math.max(6.5, 10.5 * fs * sc);
                codePt = Math.max(5.5, 7.0 * fs * sc);
                gapMm = sc < 0.8 ? 0.2 : (compact ? 0.3 : 0.5);
                nameMaxLines = (compact || sc < 0.85) ? 1 : 2;
                double textH = (hasCo ? coPt * 0.3528 * 1.15 : 0)
                        + estLines(prodName, namePt, innerW, nameMaxLines) * namePt * 0.3528 * 1.15
                        + (hasSpec ? specPt * 0.3528 * 1.15 : 0)
                        + (showPrice ? pricePt * 0.3528 * 1.15 : 0)
                        + codePt * 0.3528 * 1.1;
                int blocks = 2 + (hasCo ? 1 : 0) + 1 + (hasSpec ? 1 : 0) + (showPrice ? 1 : 0);
                double fixedH = textH + Math.max(0, blocks - 1) * gapMm;
                barH = isQr ? Math.min(innerW, Math.max(minBarH, innerH - fixedH))
                        : Math.max(minBarH, Math.min(hMm * 0.34, innerH * 0.36));
                double need = fixedH + barH;
                if (need > innerH) {
                    double spare = innerH - fixedH;
                    if (spare >= minBarH) { barH = spare; need = innerH; }
                }
                if (need <= innerH + 0.05) break;
            }
        }
        double barBoxMm = isQr ? Math.min(innerW, barH) : innerW;
        int availDots = (int) Math.floor(barBoxMm * effDpi / 25.4);
        int dpm = totalMods > 0 ? (availDots / totalMods) : 0;
        double barWmm = (totalMods > 0 && dpm >= 1) ? Math.min(barBoxMm, totalMods * dpm * 25.4 / effDpi) : barBoxMm;
        double textH = (hasCo ? coPt * 0.3528 * 1.15 : 0)
                + estLines(prodName, namePt, innerW, nameMaxLines) * namePt * 0.3528 * 1.15
                + (hasSpec ? specPt * 0.3528 * 1.15 : 0)
                + (showPrice ? pricePt * 0.3528 * 1.15 : 0)
                + codePt * 0.3528 * 1.1;
        int blocks = 2 + (hasCo ? 1 : 0) + 1 + (hasSpec ? 1 : 0) + (showPrice ? 1 : 0);
        double needH = textH + barH + Math.max(0, blocks - 1) * gapMm;

        List<String> issues = new ArrayList<>();
        if (code == null || code.isEmpty()) {
            issues.add("缺少条码或商品编码");
        } else if (fmt != BarcodeFormat.QR_CODE) {
            if (dpm < 1) issues.add(String.format(Locale.US, "条码超宽：%d DPI 下无法在 %.1fmm 内完整打印", effDpi, innerW));
            else if (dpm < 2) issues.add(String.format(Locale.US, "条码偏密：%d DPI 下最细条仅 1 点，可能难以扫描", effDpi));
        }
        if (needH > innerH + 0.2) {
            issues.add(String.format(Locale.US, "内容超出 %d×%dmm 高度（需约 %.1fmm，可用 %.1fmm）", wMm, hMm, needH, innerH));
        }
        return new LabelLayout(wMm, hMm, sheet, autoFit, effDpi, fmt, totalMods, dpm, padX, padY, innerW, innerH,
                barWmm, barH, gapMm, nameMaxLines, coPt, namePt, specPt, pricePt, codePt, needH, issues);
    }

    public static void printLabels(Activity act, String companyName, List<Models.LabelJob> jobs, String tpl, boolean showCo, boolean showSpec, boolean showPrice, boolean seesPrice) {
        printLabels(act, companyName, jobs, tpl, showCo, showSpec, showPrice, seesPrice, false, "auto");
    }

    public static void printLabels(Activity act, String companyName, List<Models.LabelJob> jobs, String tpl, boolean showCo, boolean showSpec, boolean showPrice, boolean seesPrice, boolean autoFit) {
        printLabels(act, companyName, jobs, tpl, showCo, showSpec, showPrice, seesPrice, autoFit, "auto");
    }

    public static void printLabels(Activity act, String companyName, List<Models.LabelJob> jobs, String tpl, boolean showCo, boolean showSpec, boolean showPrice, boolean seesPrice, boolean autoFit, String symbology) {
        if (jobs.isEmpty()) { Ui.toast(act, "打印队列为空"); return; }
        int total = 0;
        for (Models.LabelJob j : jobs) total += Math.max(0, j.copies);
        if (total == 0) { Ui.toast(act, "请至少打印 1 张标签"); return; }
        if (total > 2000) { Ui.toast(act, "一次最多打印 2000 张"); return; }

        int[] sz = paperSize(tpl);
        int wMm = sz[0], hMm = sz[1];
        boolean sheet = sz[2] == 1;
        double fs = Math.min(wMm, hMm * 1.4) / 40.0;
        boolean compact = hMm <= 20;
        double padY = compact ? Math.min(1.0, 1.5 * fs) : 1.5 * fs;
        double padX = 2.0 * fs;
        double barHBase = compact ? Math.max(5.2, hMm * 0.30) : hMm * 0.30;

        StringBuilder css = new StringBuilder();
        css.append("@page{size:").append(sheet ? "A4 portrait" : (wMm + "mm " + hMm + "mm"))
                .append(";margin:").append(sheet ? "10mm 0 0 0" : "0").append("}");
        css.append("*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}");
        css.append("html,body{margin:0;padding:0;font-family:sans-serif;color:#000}");
        css.append(".lb{width:").append(wMm).append("mm;height:").append(hMm).append("mm;padding:")
                .append(String.format(Locale.US, "%.1fmm %.1fmm", padY, padX))
                .append(";display:flex;flex-direction:column;justify-content:space-between;overflow:hidden;background:#fff;")
                .append(sheet ? "" : "page-break-after:always;").append("}");
        css.append(".lb-co{font-size:").append(String.format(Locale.US, "%.1fpt", 6.5 * fs)).append(";color:#333;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}");
        css.append(".lb-name{font-size:").append(String.format(Locale.US, "%.1fpt", 9.0 * fs)).append(";font-weight:700;line-height:1.15;max-height:").append(compact ? "1.2em" : "2.3em").append(";overflow:hidden}");
        css.append(".lb-spec{font-size:").append(String.format(Locale.US, "%.1fpt", 7.0 * fs)).append(";white-space:nowrap;overflow:hidden;text-overflow:ellipsis}");
        css.append(".lb-price{font-size:").append(String.format(Locale.US, "%.1fpt", 11.0 * fs)).append(";font-weight:800;line-height:1.1}");
        css.append(".lb-bar{height:").append(String.format(Locale.US, "%.1fmm", barHBase)).append(";margin-top:").append(compact ? "0.4mm" : "1mm").append(";display:flex;align-items:center;justify-content:center;flex-shrink:0}");
        css.append(".lb-code{font:").append(String.format(Locale.US, "%.1fpt/1 monospace", 7.0 * fs)).append(";text-align:center;letter-spacing:.5px}");
        if (sheet) css.append(".sheet{display:grid;grid-template-columns:repeat(3,70mm);grid-auto-rows:37mm;width:210mm}");

        StringBuilder body = new StringBuilder();
        if (sheet) body.append("<div class='sheet'>");
        for (Models.LabelJob j : jobs) {
            if (j.copies <= 0) continue;
            String code = j.code();
            String spec = j.product.spec;
            if (j.unit != null) {
                String uInfo = "1" + j.unit.name + "=" + j.unit.rate + j.product.unit;
                spec = (showSpec && !spec.isEmpty()) ? (spec + " · " + uInfo) : uInfo;
            } else if (!showSpec) {
                spec = "";
            }
            LabelLayout ly = computeLayout(tpl, autoFit, DEFAULT_DPI, showCo, companyName, j.product.name, spec, showPrice && seesPrice, code, symbology);
            String svg = renderBarcodeSvg(code, ly);
            StringBuilder card = new StringBuilder();
            card.append("<div class='lb'");
            if (autoFit) card.append(String.format(Locale.US, " style='padding:%.1fmm %.1fmm;gap:%.1fmm'", ly.padY, ly.padX, ly.gapMm));
            card.append(">");
            if (showCo && !companyName.isEmpty()) {
                card.append("<div class='lb-co'").append(autoFit ? String.format(Locale.US, " style='font-size:%.1fpt'", ly.coPt) : "").append(">").append(esc(companyName)).append("</div>");
            }
            card.append("<div class='lb-name'").append(autoFit ? String.format(Locale.US, " style='font-size:%.1fpt;max-height:%.2fem'", ly.namePt, ly.nameMaxLines * 1.18) : "").append(">").append(esc(j.product.name)).append("</div>");
            if (!spec.isEmpty()) {
                card.append("<div class='lb-spec'").append(autoFit ? String.format(Locale.US, " style='font-size:%.1fpt'", ly.specPt) : "").append(">").append(esc(spec)).append("</div>");
            }
            if (showPrice && seesPrice) {
                double p = (j.unit != null && j.unit.price != null) ? j.unit.price : j.product.price * (j.unit != null ? j.unit.rate : 1);
                String uName = j.unit != null ? j.unit.name : j.product.unit;
                card.append("<div class='lb-price'").append(autoFit ? String.format(Locale.US, " style='font-size:%.1fpt'", ly.pricePt) : "").append(">").append(esc(j.product.salesCurrency)).append(" ").append(String.format(Locale.US, "%.2f", p)).append("<small>/").append(esc(uName)).append("</small></div>");
            }
            card.append("<div class='lb-bar'").append((autoFit || ly.format == BarcodeFormat.QR_CODE) ? String.format(Locale.US, " style='height:%.1fmm;margin-top:0'", ly.barH) : "").append(">").append(svg.isEmpty() ? "<span>不支持字符</span>" : svg).append("</div>");
            card.append("<div class='lb-code'").append(autoFit ? String.format(Locale.US, " style='font-size:%.1fpt'", ly.codePt) : "").append(">").append(esc(code)).append("</div></div>");
            String one = card.toString();
            for (int k = 0; k < j.copies; k++) body.append(one);
        }
        if (sheet) body.append("</div>");

        String html = "<!doctype html><html><head><meta charset='utf-8'><style>" + css + "</style></head><body>" + body + "</body></html>";
        final PrintAttributes attrs = buildPrintAttributes(wMm, hMm, sheet);
        printWebView = new WebView(act);
        printWebView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                PrintManager pm = (PrintManager) act.getSystemService(Context.PRINT_SERVICE);
                if (pm != null) pm.print("条码标签", view.createPrintDocumentAdapter("条码标签"), attrs);
            }
        });
        printWebView.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    public static PrintAttributes buildPrintAttributes(int wMm, int hMm, boolean sheet) {
        PrintAttributes.Builder b = new PrintAttributes.Builder();
        if (sheet) {
            b.setMediaSize(PrintAttributes.MediaSize.ISO_A4);
        } else {
            int wMils = (int) Math.round(wMm / 25.4 * 1000.0);
            int hMils = (int) Math.round(hMm / 25.4 * 1000.0);
            b.setMediaSize(new PrintAttributes.MediaSize("LABEL_" + wMm + "X" + hMm, wMm + "x" + hMm + "mm", wMils, hMils));
            b.setResolution(new PrintAttributes.Resolution("THERMAL_203", "203dpi", DEFAULT_DPI, DEFAULT_DPI));
            b.setMinMargins(PrintAttributes.Margins.NO_MARGINS);
        }
        return b.build();
    }

    private static String renderBarcodeSvg(String text, LabelLayout ly) {
        if (text == null || text.isEmpty()) return "";
        if (ly.format == BarcodeFormat.EAN_13) return ean13Svg(text, 40, ly);
        if (ly.format == BarcodeFormat.CODE_128) return barcodeSvg(text, 40, ly);
        return qrSvg(text, ly);
    }

    private static String ean13Svg(String text, int h, LabelLayout ly) {
        if (!isValidEan13(text)) return "";
        String par = EAN_P[text.charAt(0) - '0'];
        StringBuilder bits = new StringBuilder("101");
        for (int i = 1; i <= 6; i++) bits.append((par.charAt(i - 1) == 'L' ? EAN_L : EAN_G)[text.charAt(i) - '0']);
        bits.append("01010");
        for (int i = 7; i <= 12; i++) bits.append(EAN_R[text.charAt(i) - '0']);
        bits.append("101");
        StringBuilder bars = new StringBuilder();
        int i = 0;
        while (i < bits.length()) {
            if (bits.charAt(i) == '1') {
                int j = i + 1;
                while (j < bits.length() && bits.charAt(j) == '1') j++;
                bars.append("<rect x='").append(11 + i).append("' y='0' width='").append(j - i).append("' height='").append(h).append("'/>");
                i = j;
            } else i++;
        }
        String wStyle = ly.dotsPerModule >= 1 ? String.format(Locale.US, "width:%.2fmm;margin:0 auto", ly.barWmm) : "width:100%";
        return "<svg viewBox='0 0 113 " + h + "' preserveAspectRatio='none' shape-rendering='crispEdges' style='" + wStyle + ";height:100%;display:block' fill='#000'>" + bars + "</svg>";
    }

    private static String qrSvg(String text, LabelLayout ly) {
        try {
            Map<EncodeHintType, Object> hints = new EnumMap<>(EncodeHintType.class);
            hints.put(EncodeHintType.MARGIN, 1);
            hints.put(EncodeHintType.CHARACTER_SET, "UTF-8");
            BitMatrix m = new MultiFormatWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, hints);
            int w = m.getWidth(), h = m.getHeight();
            StringBuilder rects = new StringBuilder();
            for (int y = 0; y < h; y++) {
                for (int x = 0; x < w; x++) {
                    if (m.get(x, y)) rects.append("<rect x='").append(x).append("' y='").append(y).append("' width='1' height='1'/>");
                }
            }
            return "<svg viewBox='0 0 " + w + " " + h + "' shape-rendering='crispEdges' style='height:100%;width:auto;display:block;margin:0 auto' fill='#000'>" + rects + "</svg>";
        } catch (Exception e) {
            return "";
        }
    }

    private static String barcodeSvg(String text, int h, LabelLayout ly) {
        if (!supportsCode128(text)) return "";
        boolean allDigitsEven = text.length() >= 4 && text.length() % 2 == 0 && text.matches("^\\d+$");
        int[] codes = new int[allDigitsEven ? text.length() / 2 + 3 : text.length() + 3];
        int idx = 0;
        if (allDigitsEven) {
            codes[idx++] = 105;
            for (int i = 0; i < text.length(); i += 2) codes[idx++] = Integer.parseInt(text.substring(i, i + 2));
        } else {
            codes[idx++] = 104;
            for (int i = 0; i < text.length(); i++) codes[idx++] = text.charAt(i) - 32;
        }
        int sum = 0;
        for (int i = 0; i < idx; i++) sum += codes[i] * (i == 0 ? 1 : i);
        codes[idx++] = sum % 103;
        codes[idx] = 106;

        StringBuilder pat = new StringBuilder();
        for (int c : codes) pat.append(C128[c]);

        int x = 10;
        StringBuilder bars = new StringBuilder();
        for (int i = 0; i < pat.length(); i++) {
            int w = pat.charAt(i) - '0';
            if (i % 2 == 0) bars.append("<rect x='").append(x).append("' y='0' width='").append(w).append("' height='").append(h).append("'/>");
            x += w;
        }
        String wStyle = (ly != null && ly.dotsPerModule >= 1) ? String.format(Locale.US, "width:%.2fmm;margin:0 auto", ly.barWmm) : "width:100%";
        return "<svg viewBox='0 0 " + (x + 10) + " " + h + "' preserveAspectRatio='none' shape-rendering='crispEdges' style='" + wStyle + ";height:100%;display:block' fill='#000'>" + bars + "</svg>";
    }

    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }
}
