// 生成管理员密码哈希与令牌密钥
//
// 推荐用法（密码不进 shell 历史和 ps 列表）：
//   read -s -p "新密码: " PWD1; echo
//   printf '%s' "$PWD1" | node scripts/hash-password.js
//   unset PWD1
//
// 也兼容：node scripts/hash-password.js "你的新密码"（密码会留在 ~/.bash_history，不推荐）
// 输出两行，追加到服务器 /opt/iot-backend/.env，然后重启 iot-agent。
'use strict';
const crypto = require('crypto');

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function usage() {
  console.error('用法一（推荐，密码从标准输入读取）：');
  console.error('  read -s -p "新密码: " PWD1; echo');
  console.error('  printf \'%s\' "$PWD1" | node scripts/hash-password.js');
  console.error('  unset PWD1');
  console.error('');
  console.error('用法二（简单，但密码会留在 shell 历史里）：');
  console.error('  node scripts/hash-password.js "至少8位的密码"');
  console.error('');
  console.error('建议用 16 位以上、含大小写数字符号的随机密码。');
}

(async () => {
  const fromArgv = process.argv[2];
  let password = fromArgv || process.env.ADMIN_PASSWORD_PLAIN || '';
  if (!password) password = (await readStdin()).trim();

  if (!password) {
    usage();
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('密码太短：至少 8 位，建议 16 位以上。');
    process.exit(1);
  }
  if (fromArgv) {
    console.error('注意：密码通过命令行参数传入，会留在 ~/.bash_history 中；'
      + '建议下次改用标准输入方式。');
  }

  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);

  console.log('把下面两行追加到 /opt/iot-backend/.env（不要加引号、不要写行尾注释）：');
  console.log('');
  console.log(`ADMIN_PASSWORD_HASH=${salt.toString('hex')}:${hash.toString('hex')}`);
  console.log(`ADMIN_TOKEN_SECRET=${crypto.randomBytes(32).toString('hex')}`);
  console.log('');
  console.log('提示：同一个密码每次生成的哈希都不同，属于正常现象；'
    + '重新生成 ADMIN_TOKEN_SECRET 会让所有已登录会话立即失效。');
})();
