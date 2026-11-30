package com.xerp.payrelay;

import java.math.BigDecimal;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Notification filtering only; cloud staff must verify the actual payment ledger before issuing a code. */
public final class ReceiptNotice {
    private static final Pattern AMOUNT = Pattern.compile("(?:¥|￥)?\\s*([0-9]+(?:\\.[0-9]{1,2})?)\\s*元|(?:¥|￥)\\s*([0-9]+(?:\\.[0-9]{1,2})?)");
    private ReceiptNotice() { }

    public static long cents(String source, String title, String text, boolean chat) {
        if (chat) return 0;
        boolean paymentTitle = "wechat".equals(source) ? "微信支付".equals(title)
                : "alipay".equals(source) && ("支付宝".equals(title) || "支付宝收款".equals(title) || "收钱到账通知".equals(title));
        if (!paymentTitle || !(text.contains("收款") || text.contains("到账") || text.contains("收到转账"))) return 0;
        if (text.contains("付款") || text.contains("支出") || text.contains("支付成功") || text.contains("收款码")) return 0;
        Matcher m = AMOUNT.matcher(text);
        if (!m.find()) return 0;
        try {
            return new BigDecimal(m.group(1) != null ? m.group(1) : m.group(2)).movePointRight(2).longValueExact();
        } catch (ArithmeticException | NumberFormatException e) { return 0; }
    }
}
