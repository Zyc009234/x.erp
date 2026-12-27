#!/usr/bin/env bash
# 构建「x.erp 移动版」独立安卓 APK（包名 com.xerp.mobile，可与现有 com.xerp.client 同机共存）
# 输出：dist/xerp-mobile-<版本>-android.apk
# 需要：JDK 17+ (JAVA_HOME)、Android SDK (ANDROID_HOME, platforms;android-36, build-tools;36.1.0)、python3
# 签名密钥：~/.xerp-android-mobile/release.jks（与现有安卓端隔离，首次构建自动生成，务必备份）
set -euo pipefail

AND="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$AND/.." && pwd)"
B="$AND/build"
DIST="$ROOT/dist"

step() { printf '==> %s\n' "$1"; }

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/.cache/xerp-android-tools/sdk}}"
if [[ ! -d "$SDK" ]]; then echo "找不到 Android SDK: $SDK" >&2; exit 1; fi
BT="$SDK/build-tools/36.1.0"
ANDROID_JAR="$SDK/platforms/android-36/android.jar"
if [[ ! -f "$ANDROID_JAR" || ! -d "$BT" ]]; then
  echo "缺少 platforms;android-36 或 build-tools;36.1.0（当前 SDK: $SDK）" >&2
  exit 1
fi

JDK="${JAVA_HOME:-}"
if [[ -z "$JDK" ]]; then
  if [[ -d "$HOME/.cache/xerp-android-tools/jdk17/Contents/Home" ]]; then
    JDK="$HOME/.cache/xerp-android-tools/jdk17/Contents/Home"
  elif [[ -d "$HOME/.cache/xerp-android-tools/jdk17" ]]; then
    JDK="$HOME/.cache/xerp-android-tools/jdk17"
  else
    JDK="$(dirname "$(dirname "$(command -v javac)")")"
  fi
fi
export JAVA_HOME="$JDK"
export PATH="$JDK/bin:$PATH"

VERSION="$(python3 -c "import re,pathlib; t=pathlib.Path('$ROOT/src/server.js').read_text('utf-8'); print(re.search(r\"const VERSION = '([\d.]+)'\", t).group(1))")"
VERSION_CODE="$(python3 -c "v=[int(x) for x in '$VERSION'.split('.')]; print(v[0]*10000+v[1]*100+v[2])")"
ZXING="$AND/libs/zxing-core-3.5.3.jar"

step "Building x.erp 移动版 $VERSION ($VERSION_CODE) [com.xerp.mobile]"
rm -rf "$B"
mkdir -p "$B/gen" "$B/classes" "$B/dex" "$DIST"
cp -R "$AND/res" "$B/res"

step "Generating teal launcher icons (pure Python PNG)"
python3 - "$B/res" <<'PYEOF'
import math, os, struct, sys, zlib

out_root = sys.argv[1]

def write_png(path, size):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    m = round(size * 0.06)
    w = size - 2 * m
    r = w * 0.24
    # Rounded square SDF + crisp diagonal X + tiny bottom dot badge to distinguish from classic indigo
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        for x in range(size):
            px = x + 0.5
            py = y + 0.5
            cx = px - (m + w / 2.0)
            cy = py - (m + w / 2.0)
            hx = w / 2.0 - r
            hy = w / 2.0 - r
            dx = max(abs(cx) - hx, 0.0)
            dy = max(abs(cy) - hy, 0.0)
            dist = math.hypot(dx, dy) + min(max(abs(cx) - hx, abs(cy) - hy), 0.0) - r
            if dist > 0.7:
                raw.extend((0, 0, 0, 0))
                continue
            alpha = 1.0 if dist < -0.7 else max(0.0, min(1.0, (0.7 - dist) / 1.4))
            # Teal-cyan gradient (#0D9488 -> #06B6D4)
            t = max(0.0, min(1.0, ((x + y) / (2.0 * size))))
            cr = 13 + (6 - 13) * t
            cg = 148 + (182 - 148) * t
            cb = 136 + (212 - 136) * t
            # Crisp white "X" drawn with two thick diagonal segments
            nx = cx / w
            ny = (cy + 0.02 * w) / w
            arm = 0.23
            thick = 0.068
            def seg_dist(x1, y1, x2, y2, px_, py_):
                vx, vy = x2 - x1, y2 - y1
                wx, wy = px_ - x1, py_ - y1
                d2 = vx * vx + vy * vy
                u = max(0.0, min(1.0, (wx * vx + wy * vy) / d2))
                return math.hypot(px_ - (x1 + u * vx), py_ - (y1 + u * vy))
            d1 = seg_dist(-arm, -arm, arm, arm, nx, ny)
            d2 = seg_dist(-arm, arm, arm, -arm, nx, ny)
            dx_letter = min(d1, d2) - thick
            aa_px = 1.2 / w
            # Small subtle 3x3 grid indicator dot bar at bottom center (mobile grid edition motif)
            dot_hit = False
            for gi in (-1, 0, 1):
                dc = math.hypot(nx - gi * 0.13, ny - 0.345) - 0.032
                if dc <= aa_px:
                    dot_hit = True
                    dx_letter = min(dx_letter, dc)
            if dx_letter < aa_px:
                la = 1.0 if dx_letter < -aa_px else max(0.0, min(1.0, (aa_px - dx_letter) / (2 * aa_px)))
                mix = la * (0.95 if dot_hit else 1.0)
                cr = cr * (1 - mix) + 255 * mix
                cg = cg * (1 - mix) + 255 * mix
                cb = cb * (1 - mix) + 255 * mix
            raw.extend((int(round(cr)), int(round(cg)), int(round(cb)), int(round(alpha * 255))))

    def chunk(ctype, data):
        return struct.pack('>I', len(data)) + ctype + data + struct.pack('>I', zlib.crc32(ctype + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(bytes(raw), 9)) + chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)

for dens, sz in [('mdpi', 48), ('hdpi', 72), ('xhdpi', 96), ('xxhdpi', 144), ('xxxhdpi', 192)]:
    write_png(os.path.join(out_root, f'mipmap-{dens}', 'ic_launcher.png'), sz)
print('Icons generated.')
PYEOF

step "aapt2 compile / link"
"$BT/aapt2" compile --dir "$B/res" -o "$B/res.zip"
"$BT/aapt2" link -o "$B/base.apk" -I "$ANDROID_JAR" --manifest "$AND/AndroidManifest.xml" --java "$B/gen" \
  --version-code "$VERSION_CODE" --version-name "$VERSION" --min-sdk-version 24 --target-sdk-version 36 "$B/res.zip"

step "javac"
SRCS=()
while IFS= read -r line; do SRCS+=("$line"); done < <(find "$AND/src" "$B/gen" -name '*.java' | sort)
"$JDK/bin/javac" -nowarn -Xlint:-options -encoding UTF-8 -source 8 -target 8 \
  -bootclasspath "$ANDROID_JAR:$BT/core-lambda-stubs.jar" -classpath "$ZXING" -d "$B/classes" "${SRCS[@]}"

step "d8"
CLASSES=()
while IFS= read -r line; do CLASSES+=("$line"); done < <(find "$B/classes" -name '*.class' | sort)
"$BT/d8" --release --min-api 24 --lib "$ANDROID_JAR" --output "$B/dex" "${CLASSES[@]}" "$ZXING"

step "Packaging & zipalign"
cp "$B/base.apk" "$B/unsigned.apk"
(cd "$B/dex" && zip -q -u "$B/unsigned.apk" *.dex)
"$BT/zipalign" -f -p 4 "$B/unsigned.apk" "$B/aligned.apk"

KEY_DIR="$HOME/.xerp-android-mobile"
KS="$KEY_DIR/release.jks"
KS_PROPS="$KEY_DIR/keystore.properties"
if [[ ! -f "$KS" ]]; then
  if [[ "${XERP_ALLOW_NEW_MOBILE_KEYSTORE:-}" != "1" ]]; then
    echo "错误：未找到移动版签名密钥 $KS。正式发版必须使用已备份的同一签名密钥，禁止静默生成新密钥。" >&2
    echo "如确为首次本地开发测试且需生成新测试密钥，请显式设置 XERP_ALLOW_NEW_MOBILE_KEYSTORE=1" >&2
    exit 1
  fi
  step "Creating isolated release keystore for x.erp 移动版 (~/.xerp-android-mobile/release.jks)"
  mkdir -p "$KEY_DIR"
  PW="$(python3 -c "import secrets,string; a=string.ascii_letters+string.digits; print(''.join(secrets.choice(a) for _ in range(24)))")"
  "$JDK/bin/keytool" -genkeypair -keystore "$KS" -alias xerp-mobile -keyalg RSA -keysize 3072 -validity 18250 \
    -storepass "$PW" -keypass "$PW" -dname "CN=x.erp Mobile, O=x.erp, C=CN"
  printf 'storePassword=%s\n' "$PW" > "$KS_PROPS"
  chmod 600 "$KS" "$KS_PROPS"
fi
PW="$(grep '^storePassword=' "$KS_PROPS" | head -n1 | cut -d= -f2- | tr -d '\r\n')"
APK="$DIST/xerp-mobile-$VERSION-android.apk"

step "Signing & verifying"
"$BT/apksigner" sign --ks "$KS" --ks-key-alias xerp-mobile --ks-pass "pass:$PW" --key-pass "pass:$PW" --out "$APK" "$B/aligned.apk"
CERT_INFO="$("$BT/apksigner" verify --verbose --print-certs "$APK")"
echo "$CERT_INFO"
if [[ "${XERP_REQUIRE_MOBILE_FINGERPRINT:-}" == "1" && -z "${XERP_MOBILE_EXPECTED_SHA256:-}" ]]; then
  echo "错误：正式发布模式（XERP_REQUIRE_MOBILE_FINGERPRINT=1）必须配置 XERP_MOBILE_EXPECTED_SHA256 固定证书指纹。" >&2
  exit 1
fi
if [[ -n "${XERP_MOBILE_EXPECTED_SHA256:-}" ]]; then
  EXP_FP="$(echo "$XERP_MOBILE_EXPECTED_SHA256" | tr -d ': ' | tr '[:upper:]' '[:lower:]')"
  ACT_FP="$(echo "$CERT_INFO" | grep -i 'certificate SHA-256 digest:' | head -n1 | sed 's/.*digest:[[:space:]]*//' | tr -d ': ' | tr '[:upper:]' '[:lower:]')"
  if [[ -z "$ACT_FP" || "$ACT_FP" != "$EXP_FP" ]]; then
    echo "移动版签名证书指纹不匹配！期望: $EXP_FP，实际: ${ACT_FP:-未读取}" >&2
    exit 1
  fi
  echo "证书 SHA-256 指纹核验通过: $ACT_FP"
fi
BADGING="$("$BT/aapt2" dump badging "$APK" | head -n 5)"
echo "$BADGING"
grep -q "package: name='com.xerp.mobile'" <<< "$BADGING" || { echo "包名校验失败" >&2; exit 1; }
grep -q "versionCode='$VERSION_CODE'" <<< "$BADGING" || { echo "versionCode 校验失败，期望 $VERSION_CODE" >&2; exit 1; }
grep -q "versionName='$VERSION'" <<< "$BADGING" || { echo "versionName 校验失败，期望 $VERSION" >&2; exit 1; }
step "Done: $APK ($(wc -c < "$APK" | tr -d ' ') bytes)"
