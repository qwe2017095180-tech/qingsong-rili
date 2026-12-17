#!/usr/bin/env bash
# 创建本机固定的代码签名证书，避免每次重新编译「轻松日程.app」后 ad-hoc 签名的
# cdhash 变化，导致 macOS「完全磁盘访问权限」需要反复重新授权。
set -euo pipefail

CERT_NAME="${QINGSONG_SIGN_IDENTITY:-QingsongRili Local Signing}"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

# 1. 已存在同名有效代码签名证书则直接复用
EXISTING="$(security find-identity -v -p codesigning "$KEYCHAIN" 2>/dev/null | grep "\"${CERT_NAME}\"" | head -n 1 | awk '{print $2}' || true)"
if [ -n "$EXISTING" ]; then
  echo "已存在有效的本机代码签名证书：${CERT_NAME} (${EXISTING})"
  exit 0
fi

if [ ! -f "$KEYCHAIN" ]; then
  echo "❌ 未找到登录钥匙串：${KEYCHAIN}" >&2
  echo "   请确认已登录 macOS 桌面会话，并保证登录钥匙串存在后重试。" >&2
  exit 1
fi

echo "正在创建本机代码签名证书：${CERT_NAME} ..."

# 2. 临时目录承载私钥/p12，退出时无条件删除，绝不残留在项目目录
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# 3. OpenSSL 配置（macOS 自带 LibreSSL 与 Homebrew OpenSSL 3 均可用）
cat > "$TMP_DIR/cert.cnf" <<EOF
[req]
distinguished_name = req_distinguished_name
prompt = no
x509_extensions = v3_codesign

[req_distinguished_name]
CN = ${CERT_NAME}

[v3_codesign]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
EOF

# 4. 生成 10 年有效期自签名代码签名证书，并导出 DER 供系统信任设置使用
openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
  -keyout "$TMP_DIR/key.pem" \
  -out "$TMP_DIR/cert.pem" \
  -config "$TMP_DIR/cert.cnf" \
  -extensions v3_codesign >/dev/null 2>&1

openssl x509 -in "$TMP_DIR/cert.pem" -outform der -out "$TMP_DIR/cert.cer"

# 5. 打包为 p12（随机密码；OpenSSL 3 优先 legacy 算法，失败则回退）
PASS="$(openssl rand -hex 16)"
if openssl pkcs12 -help 2>&1 | grep -q -- -legacy; then
  if ! openssl pkcs12 -export -legacy \
      -inkey "$TMP_DIR/key.pem" \
      -in "$TMP_DIR/cert.pem" \
      -out "$TMP_DIR/cert.p12" \
      -passout "pass:${PASS}" >/dev/null 2>&1; then
    openssl pkcs12 -export \
      -inkey "$TMP_DIR/key.pem" \
      -in "$TMP_DIR/cert.pem" \
      -out "$TMP_DIR/cert.p12" \
      -passout "pass:${PASS}" >/dev/null
  fi
else
  openssl pkcs12 -export \
    -inkey "$TMP_DIR/key.pem" \
    -in "$TMP_DIR/cert.pem" \
    -out "$TMP_DIR/cert.p12" \
    -passout "pass:${PASS}" >/dev/null
fi

# 6. 导入登录钥匙串，仅授权 codesign / security 使用该私钥
security import "$TMP_DIR/cert.p12" -k "$KEYCHAIN" -P "$PASS" \
  -T /usr/bin/codesign -T /usr/bin/security

# 7. 设为代码签名受信任根证书（会触发系统身份验证窗口）
echo "接下来 macOS 会弹出系统身份验证窗口，请通过触控 ID 或登录密码确认信任此本机代码签名证书…"
security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$TMP_DIR/cert.cer"

# 8. 校验证书可用性
IDENTITY_LINE="$(security find-identity -v -p codesigning "$KEYCHAIN" 2>/dev/null | grep "\"${CERT_NAME}\"" | head -n 1 || true)"
if [ -z "$IDENTITY_LINE" ]; then
  echo "❌ 已尝试导入证书，但在钥匙串中仍查不到有效的代码签名身份：${CERT_NAME}" >&2
  echo "   排查建议：" >&2
  echo "   1) 打开「钥匙串访问」，查看登录钥匙串中是否出现该证书且未被标记为不受信任；" >&2
  echo "   2) 确认证书未被吊销或过期，且「信任」设置中「代码签名」为「始终信任」；" >&2
  echo "   3) 确认登录钥匙串未处于锁定状态（可在「钥匙串访问」中解锁）；" >&2
  echo "   4) 重新运行本脚本重试：./tools/setup-mac-signing.sh" >&2
  exit 1
fi

SHA1="$(echo "$IDENTITY_LINE" | awk '{print $2}')"
echo "✅ 本机固定代码签名证书已就绪：${CERT_NAME}"
echo "   SHA-1 指纹：${SHA1}"
echo "   打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」重新授权一次，"
echo "   之后运行 ./tools/build-mac-app.sh 重新编译即可保持授权。"