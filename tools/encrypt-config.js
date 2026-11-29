// 配置文件加密工具
// 用法: node encrypt-config.js <input.ovpn> <version>
// 输出: pathea.ovpn.enc（把内容上传到 https://www.patheagames.com/pathea/pathea.ovpn）
const fs = require('fs');
const crypto = require('crypto');

const KEY = Buffer.from('fd43930fd7b3288b54d6868114ebdf76758f4e10d7fc83888081c4ab6f8ee91e', 'hex');

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  // 格式: iv(12) + ciphertext + tag(16)
  return Buffer.concat([iv, enc, tag]).toString('base64');
}

const inputPath = process.argv[2];
const version = parseInt(process.argv[3], 10);

if (!inputPath || !version) {
  console.error('用法: node encrypt-config.js <input.ovpn> <version>');
  process.exit(1);
}

const plaintext = fs.readFileSync(inputPath, 'utf8');
const payload = encrypt(plaintext);
const output = `PATHEA-CONFIG v${version}\n${payload}`;
const outPath = 'pathea.ovpn.enc';
fs.writeFileSync(outPath, output, 'utf8');
console.log(`已生成 ${outPath}（版本 ${version}）`);
console.log(`把该文件内容上传到: https://www.patheagames.com/pathea/pathea.ovpn`);
