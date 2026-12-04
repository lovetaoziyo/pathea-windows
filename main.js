const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage } = require('electron');
const { exec } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let vpnCleanedUp = false;
const MANAGEMENT_PORT = 7505;

// 配置文件远程更新
const CONFIG_URL = 'https://www.patheagames.com/pathea/pathea.ovpn';
const CONFIG_KEY = Buffer.from('fd43930fd7b3288b54d6868114ebdf76758f4e10d7fc83888081c4ab6f8ee91e', 'hex');

// 快捷方式定义（label 由语言决定）
const SHORTCUTS = [
  { key: 'ad', url: 'https://account.patheagames.com:9252' },
  { key: 'itsm', url: 'https://itsm.pathea.com' },
  { key: 'portal', url: 'https://hao.pathea.com' },
  { key: 'wiki', url: 'https://wiki.pathea.com' },
  { key: 'rustdesk', rustdesk: true }
];

// 托盘菜单翻译
const MENU_STRINGS = {
  zh: {
    tooltip: 'Pathea助手',
    openMain: '打开主界面',
    connectVpn: '连接 VPN',
    disconnectVpn: '断开 VPN',
    quit: '退出',
    ad: 'AD 账号密码管理',
    itsm: 'IT 服务支持',
    portal: 'Pathea 门户导航',
    wiki: 'Wiki 知识库',
    rustdesk: 'RustDesk 远程协助',
    startFailed: '启动失败: ',
    openvpnNotFound: '未找到 openvpn.exe：',
    configNotFound: '未找到 pathea.ovpn：'
  },
  en: {
    tooltip: 'Pathea Assistant',
    openMain: 'Open Main Window',
    connectVpn: 'Connect VPN',
    disconnectVpn: 'Disconnect VPN',
    quit: 'Quit',
    ad: 'AD Account Management',
    itsm: 'IT Service Support',
    portal: 'Pathea Portal',
    wiki: 'Wiki',
    rustdesk: 'RustDesk Remote Desktop',
    startFailed: 'Failed to start: ',
    openvpnNotFound: 'openvpn.exe not found: ',
    configNotFound: 'pathea.ovpn not found: '
  }
};

function menuLang() {
  return (app.getLocale() || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function mt(key) {
  const s = MENU_STRINGS[menuLang()] || MENU_STRINGS.zh;
  return s[key] || MENU_STRINGS.zh[key] || key;
}

const RUSTDESK_URL = 'https://soft.pathea.com/software/ruskdesk_windows_x64.zip';

// 忽略内部服务 SSL 证书错误（内部 CA）
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  event.preventDefault();
  callback(true);
});

function getOpenVpnDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'openvpn')
    : path.join(__dirname, 'resources', 'openvpn');
}

function getCredentialsPath() {
  return path.join(app.getPath('userData'), 'credentials.json');
}

function saveCredentials(username, password) {
  fs.writeFileSync(getCredentialsPath(), JSON.stringify({ username, password }), 'utf8');
}

function loadCredentials() {
  try {
    return JSON.parse(fs.readFileSync(getCredentialsPath(), 'utf8'));
  } catch (e) {
    return null;
  }
}

// ---- 配置文件远程更新 ----

function getUpdatedConfigPath() {
  return path.join(app.getPath('userData'), 'pathea.ovpn');
}

function getConfigVersionPath() {
  return path.join(app.getPath('userData'), 'config-version.txt');
}

function decryptConfig(payloadBase64) {
  const buf = Buffer.from(payloadBase64, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const enc = buf.subarray(12, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', CONFIG_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

function fetchConfig() {
  return new Promise((resolve, reject) => {
    const req = https.get(CONFIG_URL, { timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function checkConfigUpdate() {
  fetchConfig().then((text) => {
    const lines = text.trim().split(/\r?\n/);
    const m = (lines[0] || '').match(/^PATHEA-CONFIG v(\d+)$/);
    if (!m || !lines[1]) return;
    const version = parseInt(m[1], 10);
    let localVersion = -1;
    try {
      localVersion = parseInt(fs.readFileSync(getConfigVersionPath(), 'utf8'), 10);
    } catch (e) { /* 首次无本地版本 */ }
    if (version <= localVersion) return;
    const ovpn = decryptConfig(lines[1].trim());
    if (!ovpn || ovpn.length < 10) return;
    fs.writeFileSync(getUpdatedConfigPath(), ovpn, 'utf8');
    fs.writeFileSync(getConfigVersionPath(), String(version), 'utf8');
  }).catch(() => { /* 离线或服务器不可达，忽略 */ });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 420,
    height: 760,
    minWidth: 360,
    minHeight: 600,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile('index.html');
  // 点关闭时最小化到托盘，不退出
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function showMainWindow() {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }
}

function launchRustdesk() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'RustDesk', 'rustdesk.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'RustDesk', 'rustdesk.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'RustDesk', 'rustdesk.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'RustDesk', 'rustdesk.exe')
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        shell.openPath(p);
        return true;
      }
    } catch (e) {
      /* 忽略 */
    }
  }
  return false;
}

function getCertPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'main1.cer')
    : path.join(__dirname, 'resources', 'main1.cer');
}

// 把根证书安装到「受信任的根证书颁发机构」，让默认浏览器信任内部 HTTPS 站点
function trustRootCert() {
  const certPath = getCertPath();
  if (!fs.existsSync(certPath)) return;
  exec(`certutil -user -addstore "Root" "${certPath}"`, { windowsHide: true }, () => {
    // 已安装会返回错误码，忽略即可
  });
}

// 首次运行时自动安装 TAP-Windows 驱动 + 创建网卡（需要管理员，脚本自我提权）
function ensureTapAdapter() {
  const openvpnDir = getOpenVpnDir();
  const tapctl = path.join(openvpnDir, 'tapctl.exe');
  const driverDir = path.join(openvpnDir, 'driver');
  const devcon = path.join(openvpnDir, 'devcon.exe');
  if (!fs.existsSync(tapctl) || !fs.existsSync(path.join(driverDir, 'OemVista.inf'))) {
    return;
  }
  const scriptPath = path.join(app.getPath('userData'), 'install-tap.ps1');
  const q = (s) => `'${s.replace(/'/g, "''")}'`;
  const script = [
    '# 自我提权',
    'if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {',
    `  Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${q(scriptPath)} -Verb RunAs -WindowStyle Hidden`,
    '  exit',
    '}',
    `$tapctl = ${q(tapctl)}`,
    `$driverDir = ${q(driverDir)}`,
    `$devcon = ${q(devcon)}`,
    '# 已有 TAP 网卡则跳过',
    '$existing = & $tapctl list 2>$null',
    'if ($existing -and "$existing".Trim()) { exit 0 }',
    '# 安装驱动',
    "pnputil /add-driver \"$driverDir\\OemVista.inf\" /install | Out-Null",
    '# 创建网卡',
    "& $tapctl create --name 'Pathea TAP' | Out-Null",
    "if (-not $?) { & $devcon install \"$driverDir\\OemVista.inf\" tap0901 | Out-Null }"
  ].join('\r\n');
  fs.writeFileSync(scriptPath, script, 'utf8');
  exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`, { windowsHide: true }, () => {});
}

// 首次运行时安装 ovpn-dco 驱动 + 创建网卡（DCO 加速，OpenVPN 2.7 默认优先）
function ensureDcoAdapter() {
  const openvpnDir = getOpenVpnDir();
  const dcoDir = path.join(openvpnDir, 'ovpn-dco');
  const devcon = path.join(openvpnDir, 'devcon.exe');
  if (!fs.existsSync(path.join(dcoDir, 'win10', 'ovpn-dco.inf'))) {
    return;
  }
  const scriptPath = path.join(app.getPath('userData'), 'install-dco.ps1');
  const q = (s) => `'${s.replace(/'/g, "''")}'`;
  const logPath = path.join(app.getPath('userData'), 'ovpn-dco-install.log');
  const script = [
    '# 自我提权',
    'if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {',
    `  Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${q(scriptPath)} -Verb RunAs -WindowStyle Hidden`,
    '  exit',
    '}',
    `$dcoDir = ${q(dcoDir)}`,
    `$devcon = ${q(devcon)}`,
    `$log = ${q(logPath)}`,
    '# 检查是否已有 DCO 网卡，有则跳过',
    '$existing = Get-NetAdapter | Where-Object { $_.InterfaceDescription -like "*Data Channel Offload*" }',
    'if ($existing) { "already-exists" | Out-File $log; exit 0 }',
    '# 按系统版本选 win10/win11 驱动',
    '$build = [int](Get-ItemPropertyValue "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" "CurrentBuildNumber")',
    '$variant = if ($build -ge 22000) { "win11" } else { "win10" }',
    '$inf = Join-Path $dcoDir ($variant + "\\ovpn-dco.inf")',
    '# 安装驱动（官方推荐 pnputil）',
    'pnputil /add-driver $inf /install *> $log',
    'if ($LASTEXITCODE -ne 0) { & $devcon install $inf ovpn-dco *>> $log }',
    '"exit=$LASTEXITCODE" | Out-File -Append $log'
  ].join('\r\n');
  fs.writeFileSync(scriptPath, script, 'utf8');
  exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`, { windowsHide: true }, () => {
    // 把安装日志发到 VPN 日志里，方便排查
    try {
      const out = fs.readFileSync(logPath, 'utf8');
      if (out.trim()) {
        mainWindow && mainWindow.webContents.send('vpn-log', '[ovpn-dco 安装] ' + out.trim() + '\n');
      }
    } catch (e) { /* 忽略 */ }
  });
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'resources', 'icon.png'));
  tray = new Tray(icon);
  tray.setToolTip(mt('tooltip'));
  tray.on('click', () => showMainWindow());

  const shortcutItems = SHORTCUTS.map((s) => ({
    label: mt(s.key),
    click: () => {
      if (s.rustdesk) {
        if (!launchRustdesk()) {
          shell.openExternal(RUSTDESK_URL);
        }
      } else {
        shell.openExternal(s.url);
      }
    }
  }));

  const menu = Menu.buildFromTemplate([
    { label: mt('openMain'), click: () => showMainWindow() },
    { type: 'separator' },
    ...shortcutItems,
    { type: 'separator' },
    { label: mt('connectVpn'), click: () => connectVpnFromTray() },
    { label: mt('disconnectVpn'), click: () => {
        signalOpenVpnTerm();
        mainWindow && mainWindow.webContents.send('vpn-state', 'disconnected');
      }
    },
    { type: 'separator' },
    { label: mt('quit'), click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
}

function connectVpnFromTray() {
  const creds = loadCredentials();
  if (!creds || !creds.username || !creds.password) {
    showMainWindow();
    return;
  }
  showMainWindow();
  mainWindow && mainWindow.webContents.send('vpn-state', 'connecting');
  doConnectVpn(creds.username, creds.password);
}

// 通过管理接口发 SIGTERM，让 openvpn 优雅退出并清理路由/DNS/网卡
function signalOpenVpnTerm() {
  return new Promise((resolve) => {
    const sock = net.connect(MANAGEMENT_PORT, '127.0.0.1', () => {
      sock.write('signal SIGTERM\n');
      setTimeout(() => { try { sock.end(); } catch (e) {} }, 500);
    });
    sock.on('error', () => { /* 管理接口没起来也没关系 */ });
    // 1.2 秒后兜底强制结束所有残留 openvpn，确保释放 wintun 网卡
    setTimeout(() => {
      exec('taskkill /F /IM openvpn.exe', { windowsHide: true }, () => {
        setTimeout(resolve, 400);
      });
    }, 1200);
  });
}

// 提升权限启动 openvpn（UAC 弹窗），否则加不了路由/DNS
function startOpenVpnElevated(openvpnPath, args) {
  const scriptPath = path.join(app.getPath('userData'), 'start-openvpn.ps1');
  const argStr = args.map((a) => `"${a.replace(/"/g, '`"')}"`).join(' ');
  const script = `Start-Process -FilePath '${openvpnPath.replace(/'/g, "''")}' -WorkingDirectory '${path.dirname(openvpnPath).replace(/'/g, "''")}' -ArgumentList '${argStr}' -Verb RunAs -WindowStyle Hidden`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return new Promise((resolve, reject) => {
    exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`, { windowsHide: true }, (err, stdout, stderr) => {
      const out = ((stdout || '') + (stderr || '')).trim();
      if (out) {
        mainWindow && mainWindow.webContents.send('vpn-log', '[PS] ' + out + '\n');
      }
      if (err) reject(err); else resolve();
    });
  });
}

// 轮询日志检测连接状态
function pollOpenVpnLog(logPath) {
  return new Promise((resolve) => {
    let lastLen = 0;
    let settled = false;
    let timer;
    const finish = (r) => { if (!settled) { settled = true; clearInterval(timer); resolve(r); } };
    timer = setInterval(() => {
      try {
        const content = fs.readFileSync(logPath, 'utf8');
        if (content.length > lastLen) {
          const delta = content.slice(lastLen);
          lastLen = content.length;
          mainWindow && mainWindow.webContents.send('vpn-log', delta);
        }
        if (content.includes('Initialization Sequence Completed')) {
          mainWindow && mainWindow.webContents.send('vpn-state', 'connected');
          finish('connected');
        }
      } catch (e) {
        /* 日志文件可能还没创建 */
      }
    }, 1000);
    setTimeout(() => {
      if (!settled) {
        mainWindow && mainWindow.webContents.send('vpn-state', 'disconnected');
        finish('timeout');
      }
    }, 45000);
  });
}

async function doConnectVpn(username, password) {
  try {
    const openvpnDir = getOpenVpnDir();
    const openvpnPath = path.join(openvpnDir, 'openvpn.exe');
    const updatedConfigPath = getUpdatedConfigPath();
    const configPath = fs.existsSync(updatedConfigPath)
      ? updatedConfigPath
      : path.join(openvpnDir, 'pathea.ovpn');
    const credsPath = path.join(app.getPath('userData'), 'creds.txt');
    const logPath = path.join(app.getPath('userData'), 'openvpn.log');

    if (!fs.existsSync(openvpnPath)) {
      return { error: mt('openvpnNotFound') + openvpnPath };
    }
    if (!fs.existsSync(configPath)) {
      return { error: mt('configNotFound') + configPath };
    }

    fs.writeFileSync(credsPath, `${username}\n${password}`, 'utf8');
    fs.writeFileSync(logPath, '', 'utf8');

    // 先彻底停掉旧的 openvpn，再启动新的（否则抢网卡）
    await signalOpenVpnTerm();

    const args = [
      '--config', configPath,
      '--auth-user-pass', credsPath,
      '--management', '127.0.0.1', String(MANAGEMENT_PORT),
      '--log', logPath,
      '--suppress-timestamps'
    ];

    await startOpenVpnElevated(openvpnPath, args);
    pollOpenVpnLog(logPath);

    return true;
  } catch (e) {
    return { error: e.message };
  }
}

// ---- IPC ----

ipcMain.handle('ping', (event, host) => {
  return new Promise((resolve) => {
    exec(`ping -n 1 -w 2000 ${host}`, { windowsHide: true }, (error) => {
      resolve(!error);
    });
  });
});

ipcMain.handle('save-credentials', (event, username, password) => {
  saveCredentials(username, password);
  return true;
});

ipcMain.handle('load-credentials', () => {
  return loadCredentials();
});

ipcMain.handle('connect-vpn', (event, username, password) => {
  return doConnectVpn(username, password);
});

ipcMain.handle('disconnect-vpn', async () => {
  await signalOpenVpnTerm();
  return true;
});

ipcMain.handle('launch-rustdesk', () => {
  return launchRustdesk();
});

ipcMain.handle('open-external', (event, url) => {
  shell.openExternal(url);
  return true;
});

app.whenReady().then(() => {
  trustRootCert();
  ensureTapAdapter();
  ensureDcoAdapter();
  checkConfigUpdate();
  createWindow();
  createTray();
  setInterval(checkConfigUpdate, 6 * 60 * 60 * 1000); // 每 6 小时检查一次更新
});

// 退出前优雅断开 VPN，避免残留网卡/路由
app.on('before-quit', (event) => {
  if (vpnCleanedUp) return;
  event.preventDefault();
  vpnCleanedUp = true;
  signalOpenVpnTerm().then(() => app.quit());
});

app.on('activate', () => {
  showMainWindow();
});
