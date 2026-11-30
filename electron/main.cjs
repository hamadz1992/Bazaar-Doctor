'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
// Electron patches fs to expose app.asar as a virtual directory; use original-fs for the physical archive.
const rawFs = require('original-fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

let selectedProjectRoot = null;
let selectedInstallRoot = null;
let scanMode = 'installed';
let apiProcess = null;
let postgresServiceName = null;
let mainWindow = null;
const appDataFile = () => path.join(app.getPath('userData'), 'doctor-settings.json');

function loadSettings() {
  try {
    const value = JSON.parse(fs.readFileSync(appDataFile(), 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}
function saveSettings() {
  fs.mkdirSync(path.dirname(appDataFile()), { recursive: true });
  fs.writeFileSync(appDataFile(), JSON.stringify({ projectRoot: selectedProjectRoot, installRoot: selectedInstallRoot, scanMode }, null, 2), 'utf8');
}
function isProjectRoot(root) {
  if (!root || !path.isAbsolute(root)) return false;
  return fs.existsSync(path.join(root, 'package.json')) &&
    fs.existsSync(path.join(root, 'server', 'index.mjs'));
}
function listRootExecutables(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.exe$/i.test(entry.name))
      .map(entry => path.join(root, entry.name));
  } catch { return []; }
}
function detectApplicationExecutable(root) {
  const executables = listRootExecutables(root);
  if (!executables.length) return null;
  const preferred = executables.find(file => /bazaar|بازار|kolchi|belma3qoul/i.test(path.basename(file)) && !/uninstall|unins|update/i.test(path.basename(file)));
  if (preferred) return preferred;
  // Electron installers often use the product's localized display name for the EXE.
  // When an app.asar is present, accept the only non-uninstaller EXE in the app root.
  const viable = executables.filter(file => !/uninstall|unins|update|crashpad/i.test(path.basename(file)));
  return viable.length === 1 && fs.existsSync(path.join(root, 'resources', 'app.asar')) ? viable[0] : null;
}
function isInstalledBazaar(root) {
  if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) return false;
  const base = path.basename(root).toLowerCase();
  const exe = !!detectApplicationExecutable(root);
  const asar = fs.existsSync(path.join(root, 'resources', 'app.asar'));
  const unpacked = fs.existsSync(path.join(root, 'resources', 'app', 'package.json'));
  const unpackedAsar = fs.existsSync(path.join(root, 'resources', 'app.asar.unpacked'));
  // Bazaar's installed folder name is bazaar-kolchi-belma3qoul; the app executable
  // itself may have an Arabic product name instead of Bazaar.exe.
  return exe || ((asar || unpackedAsar) && /bazaar|kolchi|belma3qoul/i.test(base)) || unpacked;
}
function resolveInstalledRoot(selectedPath) {
  if (!selectedPath) return null;
  let start = path.resolve(selectedPath);
  try { if (fs.statSync(start).isFile()) start = path.dirname(start); } catch { return null; }
  if (isInstalledBazaar(start)) return start;
  // Support installers that create a named wrapper folder around the actual Electron app.
  const queue = [{ dir: start, depth: 0 }];
  while (queue.length) {
    const current = queue.shift();
    if (current.depth >= 2) continue;
    let entries = [];
    try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = path.join(current.dir, entry.name);
      if (isInstalledBazaar(child)) return child;
      if (/bazaar|kolchi|belma3qoul/i.test(entry.name)) queue.push({ dir: child, depth: current.depth + 1 });
    }
  }
  return null;
}
function installedFiles(root) {
  const candidates = [
    ['resources/app.asar','حزمة تطبيق Electron'],
    ['resources/app.asar.unpacked','ملفات ASAR الخارجية'],
    ['resources/app/package.json','مصدر التطبيق المفكوك'],
    ['resources/default_app.asar','حزمة Electron الافتراضية'],
    ['resources/app-update.yml','إعدادات تحديث التطبيق'],
    ['locales','ملفات اللغة'],
    ['resources','موارد التطبيق']
  ];
  const results = candidates.map(([rel,label]) => ({...exists(root,rel),label}));
  const executables = listRootExecutables(root);
  for (const file of executables) {
    results.unshift({ path: file, relativePath: path.basename(file), exists: true, size: fs.statSync(file).size, label: /bazaar|بازار|kolchi|belma3qoul/i.test(path.basename(file)) ? 'ملف تشغيل Bazaar' : 'ملف تشغيل التطبيق (اسم مخصص)' });
  }
  return results;
}
async function findInstalledCandidates() {
  const roots = new Set();
  const addRoot = value => {
    if (!value) return;
    let candidate = String(value).trim().replace(/^"|"$/g, '').replace(/,\s*\d+\s*$/, '');
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) candidate = path.dirname(candidate);
      if (isInstalledBazaar(candidate)) roots.add(path.resolve(candidate));
    } catch {}
  };

  // 1) Windows uninstall registry (machine-wide and per-user, including 32-bit apps).
  if (process.platform === 'win32') {
    const keys = [
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKCU\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    ];
    for (const key of keys) {
      try {
        const { stdout } = await execFileAsync('reg.exe', ['query', key, '/s'], { timeout: 3500, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
        const blocks = stdout.split(/\r?\n(?=HKEY_)/i);
        for (const block of blocks) {
          if (!/bazaar/i.test(block)) continue;
          const install = block.match(/^\s*InstallLocation\s+REG_\w+\s+(.+)$/im);
          const icon = block.match(/^\s*DisplayIcon\s+REG_\w+\s+(.+)$/im);
          const uninstall = block.match(/^\s*UninstallString\s+REG_\w+\s+(.+)$/im);
          if (install) addRoot(install[1]);
          if (icon) addRoot(icon[1]);
          if (uninstall) { const exe = uninstall[1].match(/"([^\"]+\.exe)"/i); if (exe) addRoot(exe[1]); }
        }
      } catch {}
    }
  }

  // 2) Known install roots and direct Bazaar-named folders in common locations.
  const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA,
    process.env.APPDATA, process.env.PROGRAMDATA, app.getPath('userData'), app.getPath('desktop'),
    app.getPath('documents'), app.getPath('downloads')].filter(Boolean);
  const names = ['Bazaar', 'Bazaar POS', 'Bazaar Desktop', 'BazaarKolchiBelMa3qoul', 'Bazaar Kolchi Bel Ma3qoul', 'bazaar-kolchi-belma3qoul'];
  for (const base of bases) {
    for (const name of names) addRoot(path.join(base, name));
    try { for (const entry of fs.readdirSync(base, { withFileTypes: true })) if (entry.isDirectory() && /bazaar/i.test(entry.name)) addRoot(path.join(base, entry.name)); } catch {}
  }

  // 3) Bounded scan of local fixed drives. Skip Windows/system and dependency trees.
  if (process.platform === 'win32') {
    let driveRoots = [];
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { $_.DeviceID + '\\' }"],
        { timeout: 5000, windowsHide: true, maxBuffer: 256 * 1024 });
      driveRoots = stdout.split(/\r?\n/).map(x => x.trim()).filter(x => /^[A-Z]:\\$/i.test(x));
    } catch {}
    const skip = new Set(['$recycle.bin', 'system volume information', 'windows', 'programdata\\microsoft', 'node_modules', '.git', 'windowsapps']);
    const deadline = Date.now() + 7000;
    for (const drive of driveRoots) {
      const queue = [{ dir: drive, depth: 0 }];
      let visited = 0;
      while (queue.length && Date.now() < deadline && visited < 3500) {
        const current = queue.shift(); visited++;
        let entries;
        try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); } catch { continue; }
        // Check this directory as a possible install root.
        if (isInstalledBazaar(current.dir)) roots.add(path.resolve(current.dir));
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const lower = entry.name.toLowerCase();
          if (skip.has(lower) || lower.startsWith('$')) continue;
          const child = path.join(current.dir, entry.name);
          if (/bazaar/i.test(entry.name)) addRoot(child);
          // Search deeply in likely application/user folders; limit other branches.
          const likely = /^(program files|program files \(x86\)|users|apps|applications|software|pos|programs|desktop|downloads)$/i.test(entry.name);
          if (current.depth < 2 || likely || /bazaar/i.test(entry.name)) {
            if (current.depth < 6) queue.push({ dir: child, depth: current.depth + 1 });
          }
        }
      }
      if (Date.now() >= deadline) break;
    }
  }
  return [...roots].map(root => ({ path: root, name: path.basename(root) }));
}
function exists(root, relative) {
  const target = path.join(root, relative);
  try {
    const io = relative.replace(/\\/g, '/').toLowerCase() === 'resources/app.asar' ? rawFs : fs;
    const st = io.statSync(target);
    return { path: relative, exists: true, directory: st.isDirectory(), size: st.size, isFile: st.isFile() };
  } catch { return { path: relative, exists: false, directory: false, isFile: false }; }
}
function inspectAsarFile(filePath) {
  let fd;
  try {
    // Use original-fs: Electron virtualizes .asar paths through the regular fs module.
    const stat = rawFs.statSync(filePath);
    if (!stat.isFile()) return { exists: true, readable: false, valid: false, size: stat.size, status: 'not-a-regular-file', error: 'المسار موجود لكنه ليس ملفاً عادياً على القرص.' };
    if (stat.size === 0) return { exists: true, readable: true, valid: false, size: 0, status: 'empty', error: 'الملف موجود لكن حجمه صفر بايت.' };
    if (stat.size < 16) return { exists: true, readable: true, valid: false, size: stat.size, status: 'truncated', error: 'رأس حزمة ASAR أقصر من 16 بايت.' };

    fd = rawFs.openSync(filePath, 'r');
    const prefix = Buffer.alloc(16);
    const prefixBytes = rawFs.readSync(fd, prefix, 0, 16, 0);
    if (prefixBytes !== 16) {
      return { exists: true, readable: true, valid: false, size: stat.size, status: 'truncated-header', error: 'تعذرت قراءة أول 16 بايت من رأس ASAR.' };
    }

    // Verified against the customer's actual app.asar:
    // [0]=4, [4]=JSON length + 8, [8]=JSON length + 4,
    // [12]=JSON length, and JSON starts at byte offset 16.
    const pickleMarker = prefix.readUInt32LE(0);
    const outerPickleLength = prefix.readUInt32LE(4);
    const innerPickleLength = prefix.readUInt32LE(8);
    const jsonLength = prefix.readUInt32LE(12);
    const jsonOffset = 16;

    const maxHeaderSize = 64 * 1024 * 1024;
    if (
      pickleMarker !== 4 ||
      jsonLength < 2 ||
      jsonLength > maxHeaderSize ||
      outerPickleLength !== jsonLength + 8 ||
      innerPickleLength !== jsonLength + 4 ||
      jsonOffset + jsonLength > stat.size
    ) {
      return {
        exists: true, readable: true, valid: false, size: stat.size,
        status: 'invalid-header',
        error: `أطوال رأس ASAR غير متطابقة. marker=${pickleMarker}, outer=${outerPickleLength}, inner=${innerPickleLength}, json=${jsonLength}.`
      };
    }

    const jsonBuffer = Buffer.alloc(jsonLength);
    const jsonBytes = rawFs.readSync(fd, jsonBuffer, 0, jsonLength, jsonOffset);
    if (jsonBytes !== jsonLength) {
      return { exists: true, readable: true, valid: false, size: stat.size, status: 'truncated-json', error: 'لم تتم قراءة كامل بيانات JSON داخل رأس ASAR.' };
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonBuffer.toString('utf8'));
    } catch (error) {
      return {
        exists: true, readable: true, valid: false, size: stat.size,
        status: 'invalid-json',
        error: `تعذرت قراءة JSON عند الإزاحة ${jsonOffset} بطول ${jsonLength}: ${error.message}`
      };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
      return { exists: true, readable: true, valid: false, size: stat.size, status: 'invalid-manifest', error: 'فهرس ملفات الحزمة غير موجود أو غير صالح.' };
    }

    return {
      exists: true, readable: true, valid: true, size: stat.size,
      status: 'valid-header',
      headerJsonOffset: jsonOffset,
      headerJsonSize: jsonLength,
      fileCount: Object.keys(parsed.files).length,
      manifest: parsed.files
    };
  } catch (error) {
    let exists = false;
    try { exists = rawFs.existsSync(filePath); } catch {}
    return { exists, readable: false, valid: false, size: null, status: 'unreadable', error: error.message };
  } finally {
    if (fd !== undefined) {
      try { rawFs.closeSync(fd); } catch {}
    }
  }
}
function checkFirebaseInstallation(root, asarInspection) {
  const resources = path.join(root, 'resources');
  const credentialPath = path.join(resources, 'firebase-fcm-sender.json');
  const unpacked = path.join(resources, 'app.asar.unpacked');
  const sdkCandidates = [
    path.join(unpacked, 'node_modules', 'firebase-admin', 'package.json'),
    path.join(resources, 'app', 'node_modules', 'firebase-admin', 'package.json')
  ];
  const notificationCandidates = [
    path.join(unpacked, 'server', 'firebase-notifications.mjs'),
    path.join(resources, 'app', 'server', 'firebase-notifications.mjs')
  ];
  let credential = { exists: false, readable: false, valid: false, error: 'ملف حساب الخدمة غير موجود ضمن resources.' };
  try {
    if (rawFs.existsSync(credentialPath)) {
      const st = rawFs.statSync(credentialPath);
      credential.exists = st.isFile();
      if (credential.exists) {
        const data = JSON.parse(rawFs.readFileSync(credentialPath, 'utf8'));
        credential.readable = true;
        credential.valid = data?.type === 'service_account' && !!data.project_id && !!data.client_email && !!data.private_key;
        credential.projectId = typeof data.project_id === 'string' ? data.project_id : null;
        credential.error = credential.valid ? null : 'ملف JSON مقروء لكن حقول حساب خدمة Firebase الأساسية غير مكتملة.';
      } else credential.error = 'المسار موجود لكنه ليس ملفاً عادياً.';
    }
  } catch (error) {
    credential.error = error instanceof SyntaxError ? 'ملف بيانات اعتماد Firebase ليس JSON صالحاً.' : error.message;
  }
  const sdkPath = sdkCandidates.find(p => { try { return rawFs.statSync(p).isFile(); } catch { return false; } }) || null;
  const notificationPath = notificationCandidates.find(p => { try { return rawFs.statSync(p).isFile(); } catch { return false; } }) || null;
  const manifest = asarInspection?.manifest || {};
  const manifestHas = (tree, target) => {
    if (!tree || typeof tree !== 'object') return false;
    let node = tree;
    for (const part of target.replace(/\\/g, '/').split('/').filter(Boolean)) {
      node = node?.[part];
      if (!node) return false;
      if (node.files && typeof node.files === 'object') node = node.files;
    }
    return !!node;
  };
  const sdkInAsar = manifestHas(manifest, 'node_modules/firebase-admin/package.json');
  const serverInAsar = manifestHas(manifest, 'server/firebase-notifications.mjs');
  return {
    credential: { path: credentialPath, ...credential },
    sdk: { present: !!sdkPath || sdkInAsar, path: sdkPath, bundledInAsar: sdkInAsar },
    notificationModule: { present: !!notificationPath || serverInAsar, path: notificationPath, bundledInAsar: serverInAsar },
    connectionTested: false,
    note: 'تم فحص الملفات محلياً فقط؛ لم يتم إرسال إشعار تجريبي أو الاتصال بمشروع Firebase.'
  };
}

function readPackage(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); }
  catch (error) { return { __error: error.message }; }
}
function checkPort(port, host = '127.0.0.1', timeout = 1800) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => { socket.destroy(); resolve({ ok: false, port, error: 'timeout' }); }, timeout);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve({ ok: true, port }); });
    socket.once('error', error => { clearTimeout(timer); resolve({ ok: false, port, error: error.code || error.message }); });
  });
}
function checkApi() {
  return new Promise(resolve => {
    const started = Date.now();
    const req = http.get('http://127.0.0.1:8787/api/health', { timeout: 2500 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { if (body.length < 2500) body += chunk; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, responseTimeMs: Date.now() - started, details: body }));
    });
    req.on('error', error => resolve({ ok: false, error: error.code || error.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}
async function getPostgresServices() {
  if (process.platform !== 'win32') return { supported: false, services: [] };
  try {
    const script = "Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object Name,Status | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 7000, windowsHide: true });
    const raw = stdout.trim();
    const parsed = raw ? JSON.parse(raw) : [];
    const services = (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).map(s => ({ name: String(s.Name), status: String(s.Status) }));
    return { supported: true, services };
  } catch (error) { return { supported: true, services: [], error: error.message }; }
}
function scanProjectFiles(root) {
  const files = [
    ['package.json', 'إعدادات المشروع'],
    ['.env', 'إعدادات البيئة المحلية'],
    ['server/index.mjs', 'خادم API'],
    ['server/db.mjs', 'اتصال قاعدة البيانات'],
    ['server/db-check.mjs', 'فحص اتصال قاعدة البيانات'],
    ['server/migrate.mjs', 'ترحيلات قاعدة البيانات'],
    ['server/auth.mjs', 'المصادقة والصلاحيات'],
    ['server/products.mjs', 'السلع'],
    ['server/customers.mjs', 'العملاء'],
    ['server/sales.mjs', 'المبيعات'],
    ['server/returns.mjs', 'المرتجعات'],
    ['server/inventory.mjs', 'المخزون'],
    ['server/expenses.mjs', 'المصاريف'],
    ['server/suppliers.mjs', 'الموردون'],
    ['server/reports.mjs', 'التقارير'],
    ['server/users.mjs', 'المستخدمون'],
    ['server/backup.mjs', 'النسخ الاحتياطي'],
    ['server/settings.mjs', 'الإعدادات'],
    ['electron/main.cjs', 'تشغيل تطبيق سطح المكتب'],
    ['electron/preload.cjs', 'واجهة Electron الآمنة'],
    ['src', 'مصدر الواجهة'],
    ['node_modules', 'المكتبات المثبتة'],
    ['database', 'ملفات قاعدة البيانات والترحيل'],
    ['tests', 'اختبارات المشروع'],
    ['scripts', 'أدوات الصيانة']
  ].map(([file, label]) => ({ ...exists(root, file), label }));
  return files;
}
async function runDbCheck(root) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const { stdout, stderr } = await execFileAsync(npm, ['run', 'db:check'], { cwd: root, timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024, shell: process.platform === 'win32' });
    return { ok: true, output: (stdout + '\n' + stderr).trim().slice(-6000) };
  } catch (error) {
    return { ok: false, output: ((error.stdout || '') + '\n' + (error.stderr || '') + '\n' + error.message).trim().slice(-6000) };
  }
}


function databaseConfigPath() {
  return path.join(process.env.ProgramData || process.env.PROGRAMDATA || 'C:\\ProgramData', 'Bazaar', 'database.json');
}
function loadInstalledPg(root) {
  const resources = path.join(root, 'resources');
  const candidates = [
    path.join(resources, 'app.asar.unpacked', 'node_modules', 'pg'),
    path.join(resources, 'app', 'node_modules', 'pg'),
    path.join(resources, 'app.asar', 'node_modules', 'pg')
  ];
  let lastError = null;
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, 'package.json'))) return require(candidate);
    } catch (error) { lastError = error; }
  }
  const error = new Error('لم يتم العثور على مكتبة PostgreSQL (pg) ضمن ملفات Bazaar المنشورة.');
  error.code = 'BAZAAR_PG_DRIVER_MISSING';
  if (lastError) error.cause = lastError;
  throw error;
}
function extractExpectedTables(migrationsDir) {
  const tables = new Set();
  let migrationFiles = [];
  if (!migrationsDir) return { tables: [], migrationFiles: [], readable: false };
  try {
    migrationFiles = fs.readdirSync(migrationsDir)
      .filter(name => /^\d+_.*\.sql$/i.test(name))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    for (const name of migrationFiles) {
      const sql = fs.readFileSync(path.join(migrationsDir, name), 'utf8')
        .replace(/--[^\r\n]*/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ');
      const regex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:"?([\w]+)"?)\s*\.\s*)?"?([\w]+)"?/gi;
      let match;
      while ((match = regex.exec(sql))) {
        const schemaName = (match[1] || 'public').toLowerCase();
        if (schemaName === 'public') tables.add(match[2].toLowerCase());
      }
    }
    return { tables: [...tables].sort(), migrationFiles, readable: true, directory: migrationsDir };
  } catch {
    return { tables: [], migrationFiles: [], readable: false, directory: migrationsDir };
  }
}
function findInstalledMigrationsDirectory(root) {
  const candidates = [
    path.join(root, 'resources', 'app.asar.unpacked', 'database', 'migrations'),
    path.join(root, 'resources', 'app', 'database', 'migrations'),
    // Electron's patched fs can read files directly from app.asar.
    path.join(root, 'resources', 'app.asar', 'database', 'migrations')
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory() &&
          fs.readdirSync(candidate).some(name => /^\d+_.*\.sql$/i.test(name))) return candidate;
    } catch {}
  }
  return null;
}
function normalizeMigrationVersion(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d+)/);
  return match ? String(Number(match[1])).padStart(3, '0') : text;
}

function safeDatabaseFailure(error, stage = 'غير محددة', passwordToRedact = '') {
  const code = String(error?.code || error?.errno || 'UNKNOWN');
  const messages = {
    '28P01': 'رفض PostgreSQL بيانات المصادقة. تحقق من اسم المستخدم وكلمة المرور في إعدادات Bazaar.',
    '3D000': 'قاعدة البيانات المحددة غير موجودة على خادم PostgreSQL.',
    '08001': 'تعذر إنشاء اتصال بقاعدة البيانات.',
    'ECONNREFUSED': 'رفض الخادم الاتصال. تحقق من تشغيل خدمة PostgreSQL والمنفذ المحدد.',
    'ETIMEDOUT': 'انتهت مهلة الاتصال بقاعدة البيانات.',
    'BAZAAR_PG_DRIVER_MISSING': 'تعذر تحميل مكتبة PostgreSQL من ملفات تثبيت Bazaar.'
  };
  let diagnostic = String(error?.message || error || 'سبب غير معروف')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 700);
  if (passwordToRedact) diagnostic = diagnostic.split(passwordToRedact).join('[محجوب]');
  return {
    code,
    stage,
    errorName: String(error?.name || 'Error'),
    diagnostic,
    message: messages[code] || `فشل الفحص أثناء: ${stage}. راجع التفاصيل التقنية لمعرفة السبب.`
  };
}
async function inspectInstalledDatabase() {
  if (!selectedInstallRoot || !isInstalledBazaar(selectedInstallRoot)) {
    return { ok: false, status: 'no-install', message: 'حدد مجلد تثبيت Bazaar أولاً.' };
  }
  const configPath = databaseConfigPath();
  let config;
  try {
    if (!rawFs.existsSync(configPath)) return { ok: false, status: 'config-missing', message: 'لم يتم العثور على إعداد اتصال قاعدة البيانات في ProgramData\\Bazaar\\database.json.' };
    config = JSON.parse(rawFs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    return { ok: false, status: 'config-invalid', message: error instanceof SyntaxError ? 'ملف إعداد قاعدة البيانات ليس JSON صالحاً.' : 'تعذرت قراءة ملف إعداد قاعدة البيانات.' };
  }
  const host = String(config?.host || '').trim();
  const port = Number(config?.port || 5432);
  const database = String(config?.database || '').trim();
  const username = String(config?.username || '').trim();
  const password = typeof config?.password === 'string' ? config.password : '';
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !database || !username || !password) {
    return { ok: false, status: 'config-incomplete', message: 'ملف إعداد قاعدة البيانات موجود، لكن أحد حقول الاتصال الأساسية ناقص. لم يتم عرض أي قيمة سرية.' };
  }

  let Client;
  try {
    const pg = loadInstalledPg(selectedInstallRoot);
    Client = pg.Client || pg.default?.Client;
    if (!Client) throw new Error('PostgreSQL Client export missing');
  } catch (error) {
    const safe = safeDatabaseFailure(error, 'تحميل مكتبة PostgreSQL من تثبيت Bazaar', password);
    return { ok: false, status: 'driver-missing', ...safe };
  }

  let client;
  try {
    client = new Client({
      host, port, database, user: username, password,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
      statement_timeout: 8000,
      application_name: 'Bazaar Doctor ReadOnly'
    });
  } catch (error) {
    const safe = safeDatabaseFailure(error, 'تهيئة عميل PostgreSQL', password);
    return { ok: false, status: 'client-init-failed', ...safe, readOnly: true };
  }
  let inTransaction = false;
  let stage = 'الاتصال بخادم PostgreSQL';
  try {
    await client.connect();
    stage = 'بدء معاملة القراءة فقط';
    await client.query('BEGIN READ ONLY');
    inTransaction = true;
    stage = 'ضبط مهلة الاستعلامات';
    await client.query("SET LOCAL statement_timeout = '8000ms'");
    stage = 'قراءة هوية الخادم وإصدار PostgreSQL';
    const identity = (await client.query(`
      SELECT current_database() AS database,
             current_user AS username,
             inet_server_addr()::text AS server_address,
             inet_server_port() AS server_port,
             current_setting('server_version') AS server_version
    `)).rows[0];
    stage = 'جرد جداول schema public';
    const tableRows = (await client.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `)).rows;
    const actualTables = tableRows.map(row => row.table_name);
    const migrationsDir = findInstalledMigrationsDirectory(selectedInstallRoot);
    const expected = extractExpectedTables(migrationsDir);
    const actualSet = new Set(actualTables.map(name => name.toLowerCase()));
    const missingTables = expected.readable ? expected.tables.filter(name => !actualSet.has(name)) : [];
    const unexpectedTables = expected.readable ? actualTables.filter(name => !new Set(expected.tables).has(name.toLowerCase()) && name.toLowerCase() !== 'schema_migrations') : [];

    const migrationTableExists = actualSet.has('schema_migrations');
    let appliedVersions = [];
    let migrationTrackingReadable = false;
    let migrationTrackingError = null;
    if (migrationTableExists) {
      stage = 'قراءة سجل الترحيلات';
      try {
        const result = await client.query('SELECT version FROM public.schema_migrations ORDER BY version');
        appliedVersions = result.rows.map(row => String(row.version));
        migrationTrackingReadable = true;
      } catch (error) {
        migrationTrackingError = String(error?.code || error?.message || 'query-failed');
      }
    }
    const expectedMigrationEntries = expected.migrationFiles.map(name => ({
      file: name,
      version: normalizeMigrationVersion(name.split('_', 1)[0]),
      rawVersion: name.split('_', 1)[0]
    }));
    const expectedVersions = expectedMigrationEntries.map(item => item.version);
    const appliedEntries = appliedVersions.map(version => ({ rawVersion: version, version: normalizeMigrationVersion(version) }));
    const expectedSet = new Set(expectedVersions);
    const appliedSet = new Set(appliedEntries.map(item => item.version));
    const pendingMigrations = migrationTrackingReadable
      ? expectedMigrationEntries.filter(item => !appliedSet.has(item.version))
      : [];
    // Version 011 is a documented historical gap in this Bazaar installation.
    // Keep it visible as informational history, but never classify it as a repair issue.
    const knownHistoricalMigrationVersions = new Set(['011']);
    const historicalAppliedMigrations = migrationTrackingReadable
      ? appliedEntries.filter(item => knownHistoricalMigrationVersions.has(item.version) && !expectedSet.has(item.version))
      : [];
    const unknownAppliedMigrations = migrationTrackingReadable
      ? appliedEntries.filter(item => !expectedSet.has(item.version) && !knownHistoricalMigrationVersions.has(item.version))
      : [];
    const duplicateExpectedVersions = expectedMigrationEntries.filter((item, index) => expectedVersions.indexOf(item.version) !== index);
    const appliedVersionCounts = new Map();
    for (const item of appliedEntries) appliedVersionCounts.set(item.version, (appliedVersionCounts.get(item.version) || 0) + 1);
    const duplicateAppliedMigrations = [...appliedVersionCounts.entries()].filter(([, count]) => count > 1).map(([version, count]) => ({ version, count }));
    // Count integrity is checked independently from set membership. A record can match
    // an expected version while the raw row count is still inconsistent (e.g. hidden,
    // blank, or repeated records), so never report a clean ledger on set comparison alone.
    const appliedDistinctVersionCount = appliedSet.size;
    const comparableAppliedMigrationCount = appliedEntries.filter(item => !knownHistoricalMigrationVersions.has(item.version)).length;
    const migrationCountMismatch = expected.readable && migrationTrackingReadable
      ? comparableAppliedMigrationCount !== expectedMigrationEntries.length
      : null;
    const migrationCountConsistent = expected.readable && migrationTrackingReadable &&
      migrationCountMismatch === false &&
      pendingMigrations.length === 0 &&
      unknownAppliedMigrations.length === 0 &&
      duplicateExpectedVersions.length === 0 &&
      duplicateAppliedMigrations.length === 0;
    stage = 'فحص القيود غير المتحقق منها';
    const unvalidated = (await client.query(`
      SELECT conname AS name, conrelid::regclass::text AS table_name
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND NOT convalidated
      ORDER BY conrelid::regclass::text, conname
      LIMIT 100
    `)).rows;
    stage = 'فحص الفهارس غير الصالحة';
    const invalidIndexes = (await client.query(`
      SELECT indexrelid::regclass::text AS name, indrelid::regclass::text AS table_name
      FROM pg_index WHERE NOT indisvalid
        AND indrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
      ORDER BY indrelid::regclass::text
      LIMIT 100
    `)).rows;
    stage = 'إنهاء معاملة القراءة فقط';
    await client.query('COMMIT');
    inTransaction = false;

    return {
      ok: true, status: 'connected',
      identity: {
        database: identity.database, username: identity.username,
        serverAddress: identity.server_address, serverPort: identity.server_port,
        serverVersion: identity.server_version
      },
      schema: {
        tableCount: actualTables.length,
        expectedTableCount: expected.readable ? expected.tables.length : null,
        expectedTablesReadable: expected.readable,
        migrationFilesCount: expected.migrationFiles.length,
        missingTables,
        unexpectedTables,
        migrationTrackingPresent: migrationTableExists,
        appliedMigrationCount: appliedVersions.length,
        comparableAppliedMigrationCount,
        appliedDistinctVersionCount,
        expectedMigrationCount: expected.migrationFiles.length,
        migrationCountMismatch,
        pendingMigrations,
        expectedMigrationEntries,
        appliedMigrationEntries: appliedEntries,
        unknownAppliedMigrations,
        historicalAppliedMigrations,
        knownHistoricalMigrationVersions: [...knownHistoricalMigrationVersions],
        duplicateExpectedVersions,
        duplicateAppliedMigrations,
        migrationTrackingReadable,
        migrationTrackingError,
        migrationCountConsistent,
        migrationDirectoryFound: !!migrationsDir,
        migrationDirectory: migrationsDir ? path.relative(selectedInstallRoot, migrationsDir) : null,
        unvalidatedConstraints: unvalidated,
        invalidIndexes
      },
      readOnly: true,
      note: 'تم تنفيذ استعلامات قراءة فقط داخل معاملة READ ONLY. لم تُعدّل أي بيانات أو بنية.'
    };
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => {});
    const safe = safeDatabaseFailure(error, stage, password);
    return { ok: false, status: 'query-failed', ...safe, readOnly: true };
  } finally {
    await client.end().catch(() => {});
  }
}


function base64Url(value) {
  return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function googleJsonRequest(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body == null ? null : Buffer.from(body);
    const req = https.request({
      protocol: target.protocol, hostname: target.hostname, port: target.port || 443,
      path: `${target.pathname}${target.search}`, method: options.method || 'GET',
      headers: { ...(options.headers || {}), ...(payload ? { 'Content-Length': payload.length } : {}) },
      timeout: options.timeout || 15000
    }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size <= 1024 * 1024) chunks.push(chunk); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
        resolve({ status: res.statusCode || 0, ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('انتهت مهلة الاتصال بخدمات Google.')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function sendFirebaseDiagnosticNotification() {
  if (!selectedInstallRoot || !isInstalledBazaar(selectedInstallRoot)) {
    throw new Error('حدد مجلد تثبيت Bazaar الصحيح أولاً. لم يتم إرسال أي إشعار.');
  }

  const credentialPath = path.join(selectedInstallRoot, 'resources', 'firebase-fcm-sender.json');
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawFs.readFileSync(credentialPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('تعذرت قراءة ملف حساب خدمة Firebase داخل resources. لم يتم إرسال أي إشعار.');
  }
  if (serviceAccount?.type !== 'service_account' || !serviceAccount.project_id ||
      !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error('ملف حساب خدمة Firebase لا يحتوي على الحقول المطلوبة. لم يتم إرسال أي إشعار.');
  }

  // Read the currently active device token from Bazaar's own database.
  const configPath = databaseConfigPath();
  let db;
  try {
    db = JSON.parse(rawFs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('تعذر قراءة إعداد قاعدة بيانات Bazaar من ProgramData\\Bazaar\\database.json. لم يتم إرسال أي إشعار.');
  }
  const host = String(db?.host || '').trim();
  const port = Number(db?.port || 5432);
  const database = String(db?.database || '').trim();
  const username = String(db?.username || '').trim();
  const password = typeof db?.password === 'string' ? db.password : '';
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !database || !username || !password) {
    throw new Error('إعداد اتصال قاعدة بيانات Bazaar غير مكتمل. لم يتم إرسال أي إشعار.');
  }

  let Client;
  try {
    const pg = loadInstalledPg(selectedInstallRoot);
    Client = pg.Client || pg.default?.Client;
    if (!Client) throw new Error('PostgreSQL client is unavailable');
  } catch {
    throw new Error('تعذر تحميل مكتبة PostgreSQL من تثبيت Bazaar. لم يتم إرسال أي إشعار.');
  }

  const client = new Client({
    host, port, database, user: username, password,
    connectionTimeoutMillis: 6000, query_timeout: 8000,
    statement_timeout: 6000, application_name: 'Bazaar Doctor Firebase Test'
  });
  let token;
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const result = await client.query(
      'SELECT token FROM public.mobile_push_tokens WHERE active = true ORDER BY updated_at DESC, id DESC LIMIT 1'
    );
    token = result.rows?.[0]?.token;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '42P01') {
      throw new Error('جدول mobile_push_tokens غير موجود في قاعدة بيانات Bazaar. لم يتم إرسال أي إشعار.');
    }
    if (error.code === '28P01') {
      throw new Error('رفضت قاعدة البيانات بيانات الاتصال. لم يتم إرسال أي إشعار.');
    }
    throw new Error(`تعذر قراءة جهاز Bazaar النشط من قاعدة البيانات (${String(error.code || 'DB_ERROR')}). لم يتم إرسال أي إشعار.`);
  } finally {
    await client.end().catch(() => {});
  }
  if (typeof token !== 'string' || token.length < 40) {
    throw new Error('لم يتم العثور على جهاز هاتف نشط مسجل في Bazaar. لم يتم إرسال أي إشعار.');
  }

  // Exchange a short-lived service-account assertion for an FCM access token.
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64Url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3500
  }));
  const unsigned = `${header}.${claims}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned); signer.end();
  const assertion = `${unsigned}.${signer.sign(serviceAccount.private_key, 'base64url')}`;
  const oauth = await googleJsonRequest('https://oauth2.googleapis.com/token', {
    method: 'POST', timeout: 15000,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  }, new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion
  }).toString());

  if (!oauth.ok || !oauth.data?.access_token) {
    const reason = oauth.data?.error_description || oauth.data?.error || `HTTP ${oauth.status}`;
    throw new Error(`فشلت مصادقة Google: ${String(reason).slice(0, 240)}. لم يتم إرسال أي إشعار.`);
  }

  // The single button press authorizes one diagnostic notification to the one active Bazaar device.
  const message = {
    message: {
      token,
      notification: {
        title: 'اختبار إشعارات Bazaar',
        body: 'نجح اختبار Bazaar Doctor لاتصال خدمة الإشعارات.'
      },
      data: { type: 'bazaar_doctor_test', source: 'bazaar-doctor' },
      android: { priority: 'high', notification: { channel_id: 'bazaar_sales', sound: 'default' } }
    }
  };
  const sent = await googleJsonRequest(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(serviceAccount.project_id)}/messages:send`,
    { method: 'POST', timeout: 15000, headers: {
      Authorization: `Bearer ${oauth.data.access_token}`,
      'Content-Type': 'application/json'
    } },
    JSON.stringify(message)
  );
  if (!sent.ok) {
    const detail = sent.data?.error?.message || sent.data?.error?.status || `HTTP ${sent.status}`;
    throw new Error(`نجحت مصادقة Google لكن فشل إرسال إشعار الاختبار: ${String(detail).slice(0, 300)}.`);
  }
  return {
    ok: true,
    projectId: serviceAccount.project_id,
    messageId: typeof sent.data?.name === 'string' ? sent.data.name.split('/').pop() : null,
    message: 'نجحت مصادقة Google، وتم إرسال إشعار تجريبي واحد إلى جهاز Bazaar النشط وقبلت خدمة FCM الرسالة.'
  };
}

// Read-only diagnostics for the mobile app's optional cloud connection.
const MOBILE_REMOTE_JSON_URL =
  'https://hamadz1992.github.io/BazaarKolchiBelMa3qoul/remote.json';

function doctorHttpsGetText(target, timeoutMs = 7000) {
  return new Promise(resolve => {
    let finished = false;

    const finish = result => {
      if (finished) return;
      finished = true;
      resolve(result);
    };

    try {
      const targetUrl = new URL(target);

      if (targetUrl.protocol !== 'https:') {
        finish({ ok: false, status: null, error: 'يُسمح بروابط HTTPS فقط.' });
        return;
      }

      const req = https.get(targetUrl, {
        headers: { Accept: 'application/json' }
      }, res => {
        let body = '';
        let tooLarge = false;

        res.setEncoding('utf8');

        res.on('data', chunk => {
          body += chunk;

          if (body.length > 65536) {
            tooLarge = true;
            req.destroy(new Error('حجم الاستجابة أكبر من الحد المسموح.'));
          }
        });

        res.on('end', () => {
          if (tooLarge) return;

          const status = res.statusCode || 0;

          finish({
            ok: status >= 200 && status < 300,
            status,
            body,
            error: status >= 200 && status < 300
              ? null
              : `استجاب الخادم برمز HTTP ${status}.`
          });
        });

        res.on('error', error => {
          finish({ ok: false, status: res.statusCode || null, error: error.message });
        });
      });

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('انتهت مهلة الاتصال.'));
      });

      req.on('error', error => {
        finish({ ok: false, status: null, error: error.message });
      });
    } catch (error) {
      finish({ ok: false, status: null, error: error.message });
    }
  });
}

async function checkMobileRemoteDiagnostics() {
  const result = {
    remoteJson: {
      available: true,
      ok: false,
      status: null,
      urlAvailable: false,
      detail: ''
    },
    dns: {
      available: false,
      ok: false,
      hostname: null,
      address: null,
      detail: 'لم يتم العثور على رابط خارجي صالح.'
    },
    externalApi: {
      available: false,
      ok: false,
      url: null,
      status: null,
      detail: 'لم يتم العثور على رابط خارجي صالح.'
    }
  };

  // 1. Read the mobile app's remote.json endpoint.
  const remoteResponse = await doctorHttpsGetText(MOBILE_REMOTE_JSON_URL);

  result.remoteJson.status = remoteResponse.status;

  if (!remoteResponse.ok) {
    result.remoteJson.detail =
      remoteResponse.error || 'تعذر قراءة remote.json.';
    return result;
  }

  let remoteData;

  try {
    remoteData = JSON.parse(remoteResponse.body);
  } catch {
    result.remoteJson.detail = 'استجابة remote.json ليست JSON صالحاً.';
    return result;
  }

  result.remoteJson.ok = true;

  // 2. Extract and validate the optional cloud URL.
  const rawUrl = typeof remoteData.url === 'string'
    ? remoteData.url.trim()
    : '';

  if (!rawUrl) {
    result.remoteJson.detail =
      'تمت قراءة remote.json بنجاح، لكنه لا يحتوي على رابط للهاتف.';
    result.dns.detail = 'لا يوجد نطاق لفحص DNS.';
    result.externalApi.detail = 'لا يوجد رابط لاختبار API الخارجي.';
    return result;
  }

  let cloudUrl;

  try {
    cloudUrl = new URL(rawUrl);

    if (
      cloudUrl.protocol !== 'https:' ||
      !cloudUrl.hostname ||
      cloudUrl.username ||
      cloudUrl.password
    ) {
      throw new Error('الرابط ليس عنوان HTTPS صالحاً.');
    }
  } catch (error) {
    result.remoteJson.detail = `تمت قراءة الملف، لكن رابط الهاتف غير صالح: ${error.message}`;
    result.dns.detail = 'تعذر فحص DNS بسبب عدم صلاحية الرابط.';
    result.externalApi.detail = 'تم تجاوز اختبار API بسبب عدم صلاحية الرابط.';
    return result;
  }

  result.remoteJson.urlAvailable = true;
  result.remoteJson.url = cloudUrl.origin;
  result.remoteJson.updatedAt = remoteData.updatedAt || null;
  result.remoteJson.detail = `تمت قراءة remote.json واستخراج الرابط: ${cloudUrl.origin}`;

  // 3. Resolve the cloud hostname using DNS.
  result.dns.available = true;
  result.dns.hostname = cloudUrl.hostname;

  try {
    const dnsResult = await require('dns').promises.lookup(cloudUrl.hostname);

    result.dns.ok = true;
    result.dns.address = dnsResult.address;
    result.dns.detail =
      `نجح DNS للنطاق ${cloudUrl.hostname}؛ العنوان: ${dnsResult.address}`;
  } catch (error) {
    result.dns.ok = false;
    result.dns.detail =
      `فشل DNS للنطاق ${cloudUrl.hostname}: ${error.message}`;

    result.externalApi.detail =
      'تم تجاوز اختبار API الخارجي بسبب فشل DNS.';
    return result;
  }

  // 4. Test the external API health endpoint.
  const healthUrl = new URL('/api/health', cloudUrl.origin).toString();

  result.externalApi.available = true;
  result.externalApi.url = healthUrl;

  const healthResponse = await doctorHttpsGetText(healthUrl);

  result.externalApi.status = healthResponse.status;

  let healthData = null;

  if (healthResponse.ok) {
    try {
      healthData = JSON.parse(healthResponse.body);
    } catch {}
  }

  result.externalApi.ok = !!(
    healthResponse.ok &&
    healthResponse.status === 200 &&
    healthData?.ok === true &&
    healthData?.service === 'bazaar-api'
  );

  result.externalApi.detail = result.externalApi.ok
    ? `نجح الاتصال الخارجي؛ HTTP 200 والخدمة bazaar-api تستجيب.`
    : `فشل اختبار API الخارجي: ${
        healthResponse.error ||
        (healthData
          ? 'استجابة الخدمة لا تطابق القيم المتوقعة.'
          : 'تعذر الحصول على استجابة JSON صالحة.')
      }`;

  return result;
}

async function installedDiagnostics() {
  const root = selectedInstallRoot;
  if (!isInstalledBazaar(root)) throw new Error('مجلد التثبيت المحدد لا يحتوي على بنية تثبيت Bazaar المعروفة.');
  const files = installedFiles(root);
const [api, dbPort, postgres, mobileRemote] = await Promise.all([
  checkApi(),
  checkPort(5432),
  getPostgresServices(),
  checkMobileRemoteDiagnostics()
]);  const userDataCandidates = [
    path.join(app.getPath('appData'),'Bazaar'),
    path.join(app.getPath('appData'),'bazaar'),
    path.join(app.getPath('appData'),'Bazaar Kolchi Bel Ma3qoul'),
    path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Bazaar'),
    path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Bazaar', 'database-backups'),
    path.join(app.getPath('userData')),
    path.join(app.getPath('documents'),'Bazaar'),
    path.join(app.getPath('documents'),'Bazaar POS')
  ];
  const appDataRoot = app.getPath('appData');
  try { for (const entry of fs.readdirSync(appDataRoot, { withFileTypes: true })) { if (entry.isDirectory() && /bazaar/i.test(entry.name)) userDataCandidates.push(path.join(appDataRoot, entry.name)); } } catch {}
  const userData = [...new Set(userDataCandidates)].filter(p => fs.existsSync(p));
  const asarPath=path.join(root,'resources','app.asar');
  const asarInspection=rawFs.existsSync(asarPath) ? inspectAsarFile(asarPath) : { exists:false, readable:false, valid:false, size:null, status:'missing', error:'الملف غير موجود.' };
  const firebase = checkFirebaseInstallation(root, asarInspection);
  const exePath=detectApplicationExecutable(root);
  const findings=[];
  const add=(id,severity,title,detail,recommendation)=>findings.push({id,severity,title,detail,recommendation,repair:null});
  if(!exePath) add('exe','error','ملف تشغيل التطبيق غير محدد','لم أتمكن من تمييز ملف التشغيل بين ملفات EXE الموجودة في مجلد التثبيت.','تحقق من وجود ملف التشغيل بجانب مجلد resources، ثم أرسل اسمه إذا استمر التنبيه.');
  if(!fs.existsSync(asarPath) && !fs.existsSync(path.join(root,'resources','app','package.json'))) add('asar','error','ملفات تطبيق Electron غير موجودة','لا يوجد resources/app.asar ولا resources/app/package.json.','تحقق من سلامة تثبيت Bazaar وأعد تثبيت النسخة الرسمية عند الحاجة.');
  if (asarInspection.exists && !asarInspection.valid) {
    const reason = asarInspection.error || 'تعذر التحقق من بنية الحزمة.';
    add('asar-integrity', asarInspection.status === 'unreadable' ? 'warning' : 'error', 'تعذر التحقق من سلامة app.asar', `المسار: ${asarPath}\nالحالة: ${asarInspection.status}\nالتفاصيل: ${reason}`, 'لا تستبدل الحزمة الآن. تحقق من صلاحيات الملف أو أعد تثبيت Bazaar من مصدر موثوق بعد أخذ نسخة احتياطية من بيانات العميل.');
  }
  if (!firebase.credential.valid) add('firebase-credentials', 'error', 'بيانات اعتماد Firebase تحتاج إلى مراجعة', firebase.credential.error || 'تعذر التحقق من ملف حساب الخدمة.', 'تحقق من وجود resources\\firebase-fcm-sender.json وصحة حساب الخدمة من مصدر آمن. لا ترسل محتوى المفتاح الخاص لأي شخص.');
  if (!firebase.sdk.present) add('firebase-sdk', 'warning', 'مكتبة Firebase Admin غير ظاهرة في التثبيت', 'لم يتم العثور على firebase-admin داخل app.asar أو app.asar.unpacked.', 'تحقق من تضمين اعتماد firebase-admin في حزمة Bazaar المنشورة.');
  if (!firebase.notificationModule.present) add('firebase-module', 'warning', 'وحدة إشعارات Firebase غير موجودة', 'لم يتم العثور على server/firebase-notifications.mjs ضمن ملفات التطبيق المثبتة.', 'تحقق من تضمين وحدة إشعارات Firebase في بناء Bazaar.');

  const backups=[];
  const backupDirs = [...new Set([
    path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Bazaar', 'database-backups'),
    ...userData.flatMap(p=>['backups','backup','database-backups'].map(n=>path.join(p,n)))
  ])];
  for (const dir of backupDirs) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        const files = fs.readdirSync(dir).filter(name => {
          try { return fs.statSync(path.join(dir, name)).isFile(); } catch { return false; }
        });
        backups.push({ path: dir, exists: true, directory: true, fileCount: files.length });
      }
    } catch {}
  }
  const logs = [
    path.join(app.getPath('userData'), 'api-startup.log'),
    path.join(root, 'logs', 'api.log'),
    path.join(root, 'api-startup.log')
  ].filter(p => fs.existsSync(p));
  if (!api.ok) add('api', 'error', 'خادم API لا يستجيب', api.error || `HTTP ${api.status || '—'}`, 'تحقق من تشغيل خادم Bazaar وسجل التشغيل.');
  if (api.ok && api.status !== 200) add('api-status', 'warning', 'خادم API يستجيب برمز غير متوقع', `HTTP ${api.status}`, 'راجع استجابة الخادم وسجل التشغيل.');
  if (!dbPort.ok) add('postgres', 'error', 'منفذ PostgreSQL غير متاح', 'المنفذ المحلي 5432 لا يستجيب.', postgres.services.length ? 'تحقق من حالة خدمة PostgreSQL المثبتة.' : 'لم يتم العثور على خدمة PostgreSQL باسم معروف.');
  if (!backups.length) add('backup', 'warning', 'لم يتم العثور على مجلد نسخ احتياطية', 'لم يتم العثور على database-backups أو backups أو backup في المسارات المعروفة.', 'حدد مكان النسخ الاحتياطية وتأكد من وجود نسخة قابلة للاستعادة.');

  if (mobileRemote.remoteJson.available && !mobileRemote.remoteJson.ok) {
    add(
      'mobile-remote-json',
      'warning',
      'تعذر قراءة إعداد الاتصال السحابي للهاتف',
      mobileRemote.remoteJson.detail,
      'تحقق من إمكانية الوصول إلى remote.json وصحة استجابته.'
    );
  }

  if (mobileRemote.dns.available && !mobileRemote.dns.ok) {
    add(
      'mobile-cloud-dns',
      'warning',
      'فشل فحص DNS لنطاق الهاتف',
      mobileRemote.dns.detail,
      'تحقق من إعدادات DNS واتصال الإنترنت للنطاق المستخدم.'
    );
  }

  if (mobileRemote.externalApi.available && !mobileRemote.externalApi.ok) {
    add(
      'mobile-external-api',
      'warning',
      'واجهة API الخارجية للهاتف لا تستجيب بالشكل المتوقع',
      mobileRemote.externalApi.detail,
      'تحقق من حالة النفق الخارجي وخادم Bazaar API.'
    );
  }

  const appMeta={exePath,exeName:exePath?path.basename(exePath):null,asarPath,asarExists:asarInspection.exists,asarSize:asarInspection.size,asarSizeMB:asarInspection.size==null?null:Number((asarInspection.size/1024/1024).toFixed(2)),asarValid:asarInspection.valid,asarStatus:asarInspection.status,asarError:asarInspection.error||null,asarFileCount:asarInspection.fileCount||null,userData,firebase};
  return {
    app:'Bazaar Doctor',mode:'installed',checkedAt:new Date().toISOString(),projectRoot:root,
    project:{name:'Bazaar (النسخة المثبتة)',version:'غير مستخرج من الحزمة',scripts:[]},
    system:{platform:process.platform,release:os.release(),arch:os.arch(),hostname:os.hostname(),freeMemory:os.freemem(),totalMemory:os.totalmem()},
    firebase,files,missingFiles:files.filter(f=>!f.exists),expectedChecks:files,
    backups,logs,api,mobileRemote,database:{port:dbPort,services:postgres.services,serviceScanError:postgres.error||null},userData,installed:appMeta,
    runtime:{nodeVersion:process.versions.electron||'Electron',npmScriptCount:0,migrationsCount:0,migrationsDirectoryExists:false,nodeModulesExists:false,lockfileExists:false},
    capabilities:{api:false,dbCheck:false,dbAudit:false,tests:false,hardeningCheck:false,securityAudit:false},
    findings,summary:{errors:findings.filter(x=>x.severity==='error').length,warnings:findings.filter(x=>x.severity==='warning').length,info:findings.filter(x=>x.severity==='info').length,safeActions:0}
  };
}
async function diagnostics() {
  if (scanMode === 'installed') return installedDiagnostics();
  if (!isProjectRoot(selectedProjectRoot)) throw new Error('اختر مجلد مشروع Bazaar الصحيح أولاً؛ يجب أن يحتوي على package.json و server/index.mjs.');
  const root = selectedProjectRoot;
  const pkg = readPackage(root);
  const [api, dbPort, postgres] = await Promise.all([checkApi(), checkPort(5432), getPostgresServices()]);
  let lock = null;
  try { lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')); } catch {}
  const nodeModulesExists = fs.existsSync(path.join(root, 'node_modules'));
  const migrationsDir = path.join(root, 'database', 'migrations');
  const migrationFiles = fs.existsSync(migrationsDir) ? fs.readdirSync(migrationsDir).filter(name => /^\d+_.+\.sql$/i.test(name)) : [];
  const nodeVersion = process.version;
  const expectedFiles = ['server/index.mjs','server/db.mjs','server/db-check.mjs','server/migrate.mjs','server/auth.mjs','server/products.mjs','server/sales.mjs','server/inventory.mjs','server/backup.mjs','scripts/critical-hardening-check.cjs','scripts/security-audit.cjs','scripts/db-production-audit.mjs','database/migrations'];
  const expectedChecks = expectedFiles.map(file => ({ ...exists(root, file), required: true }));
  const files = scanProjectFiles(root);
  const missing = expectedChecks.filter(f => !f.exists);
  const scripts = pkg.scripts || {};
  const envPath = path.join(root, '.env');
  let envInfo = { exists: fs.existsSync(envPath), hasDatabaseUrl: false, hasFirebaseConfig: false, hasCloudflareToken: false };
  if (envInfo.exists) {
    try {
      const envText = fs.readFileSync(envPath, 'utf8');
      envInfo.hasDatabaseUrl = /^\s*DATABASE_URL\s*=\s*.+/m.test(envText);
      envInfo.hasFirebaseConfig = /FIREBASE|GOOGLE_APPLICATION_CREDENTIALS/.test(envText);
      envInfo.hasCloudflareToken = /^\s*CLOUDFLARE_TUNNEL_TOKEN\s*=\s*.+/m.test(envText);
    } catch {}
  }
  const backups = ['database-backups','backups','backup'].map(p => ({ ...exists(root, p) })).filter(x => x.exists && x.directory);
  const logs = [
    path.join(app.getPath('userData'), 'api-startup.log'),
    path.join(root, 'logs', 'api.log'),
    path.join(root, 'api-startup.log')
  ].filter(p => fs.existsSync(p));
  const findings = [];
  const add = (id, severity, title, detail, recommendation, repair = null) => findings.push({ id, severity, title, detail, recommendation, repair });
  if (!api.ok) add('api', 'error', 'خادم API لا يستجيب', api.error || `HTTP ${api.status || '—'}`, 'يمكن تشغيل خادم API من مجلد المشروع دون تعديل أي ملف.', 'start-api');
  if (api.ok && api.status !== 200) add('api-status', 'warning', 'خادم API يستجيب برمز غير متوقع', `HTTP ${api.status}`, 'افحص تفاصيل الخادم وسجل التشغيل.');
  if (!dbPort.ok) add('postgres', 'error', 'منفذ PostgreSQL غير متاح', 'المنفذ المحلي 5432 لا يستجيب.', postgres.services.length ? 'تحقق من حالة خدمة PostgreSQL المثبتة.' : 'لم يتم العثور على خدمة PostgreSQL باسم معروف.', postgres.services.some(s => s.status !== 'Running') ? 'start-postgres' : null);
  if (missing.length) add('files', 'error', 'ملفات أساسية مفقودة', missing.map(f => f.path).join('، '), 'استعد الملفات من نسخة موثوقة من نفس إصدار Bazaar. لن ينشئ Bazaar Doctor ملفات مصدر بديلة.');
  if (!nodeModulesExists) add('dependencies', 'warning', 'مجلد المكتبات غير موجود', 'لم يتم العثور على node_modules.', 'ثبّت اعتماديات المشروع يدوياً بعد مراجعة package-lock.json. لن يقوم Bazaar Doctor بتثبيت أو تغيير حزم تلقائياً.');
  if (!lock) add('lockfile', 'warning', 'ملف package-lock.json غير موجود أو غير صالح', 'تعذر قراءة ملف قفل الاعتماديات.', 'تحقق من ملف package-lock.json قبل تثبيت أي اعتماديات.');
  else if (lock.packages?.['']?.version && pkg.version && lock.packages[''].version !== pkg.version) add('lock-version', 'warning', 'إصدار package-lock لا يطابق package.json', `package.json: ${pkg.version} / package-lock: ${lock.packages[''].version}`, 'راجع توافق ملفات الاعتماديات يدوياً قبل تنفيذ npm install.');
  if (pkg.__error) add('package-json', 'error', 'تعذر قراءة package.json', pkg.__error, 'استعد ملف إعدادات المشروع من نسخة موثوقة مطابقة.');
  if (!scripts['db:audit']) add('db-audit-script', 'warning', 'أمر تدقيق قاعدة البيانات غير متوفر', 'لا يوجد db:audit في scripts.', 'تحقق من أن مجلد المشروع يعود إلى إصدار Bazaar المدعوم.');
  if (!envInfo.exists) add('env', 'warning', 'ملف .env غير موجود', 'لم يتم العثور على ملف إعدادات البيئة المحلي.', 'تحقق من إعدادات التشغيل. لن ينشئ Bazaar Doctor ملف إعدادات أو يكتب أسراراً.');
  else if (!envInfo.hasDatabaseUrl) add('db-config', 'error', 'DATABASE_URL غير مضبوط', 'ملف .env موجود لكن لم يتم العثور على DATABASE_URL غير فارغ.', 'أدخل إعداد الاتصال محلياً بنفسك ولا تشارك كلمة المرور مع أحد.');
  if (!backups.length) add('backup', 'warning', 'لم يتم العثور على مجلد نسخ احتياطية', 'لم يتم العثور على database-backups أو backups أو backup.', 'حدد مكان النسخ الاحتياطية وتأكد من وجود نسخة قابلة للاستعادة قبل أي عملية حساسة.');
  if (!envInfo.hasFirebaseConfig) add('firebase', 'info', 'لم يتم العثور على إعداد Firebase في .env', 'قد تكون بيانات الاعتماد محفوظة بطريقة أخرى أو أن Firebase غير مستخدم.', 'تحقق من إعداد Firebase داخل بيئتك دون كشف ملفات المفاتيح.');
  if (!envInfo.hasCloudflareToken) add('cloudflare', 'info', 'لم يتم العثور على رمز Cloudflare Tunnel في .env', 'قد يكون النفق غير مستخدم أو مضبوطاً خارج ملف .env.', 'تحقق من إعداد Cloudflare إذا كنت تستخدم الاتصال الخارجي.');
  const importantModules = ['customers','returns','expenses','suppliers','reports','users','backup','settings','catalog','sync'];
  const absentModules = importantModules.filter(m => !fs.existsSync(path.join(root, 'server', `${m}.mjs`)));
  if (absentModules.length) add('modules', 'error', 'وحدات خادم غير موجودة', absentModules.map(m => `server/${m}.mjs`).join('، '), 'قارن الملفات مع إصدار Bazaar المعتمد واستعد الناقص منها.');
  return {
    app: 'Bazaar Doctor', checkedAt: new Date().toISOString(), projectRoot: root,
    project: { name: pkg.name || 'Bazaar', version: pkg.version || 'غير معروف', scripts: Object.keys(scripts) },
    system: { platform: process.platform, release: os.release(), arch: os.arch(), hostname: os.hostname(), freeMemory: os.freemem(), totalMemory: os.totalmem() },
    api, database: { port: dbPort, services: postgres.services, serviceScanError: postgres.error || null },
    files, missingFiles: missing, expectedChecks, environment: envInfo, backups, logs,
    runtime: { nodeVersion, npmScriptCount: Object.keys(scripts).length, migrationsCount: migrationFiles.length, migrationsDirectoryExists: fs.existsSync(migrationsDir), nodeModulesExists, lockfileExists: !!lock },
    capabilities: { api: !!scripts.api, dbCheck: !!scripts['db:check'], dbAudit: !!scripts['db:audit'], dbMigrate: !!scripts['db:migrate'], tests: !!scripts.test, hardeningCheck: !!scripts.check, securityAudit: !!scripts['audit:security'] },
    findings, summary: { errors: findings.filter(x => x.severity === 'error').length, warnings: findings.filter(x => x.severity === 'warning').length, info: findings.filter(x => x.severity === 'info').length, safeActions: findings.filter(x => x.repair).length }
  };
}
ipcMain.handle('doctor:choose-project', async () => { return { ok: false, error: 'وضع مشروع التطوير غير متاح في نسخة العملاء.' }; /*
  const result = await dialog.showOpenDialog({ title: 'اختر مجلد مشروع Bazaar', properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
  const root = result.filePaths[0];
  if (!isProjectRoot(root)) return { ok: false, error: 'المجلد المحدد ليس جذر مشروع Bazaar المعروف. اختر المجلد الذي يحتوي على package.json و server/index.mjs.' };
  selectedProjectRoot = root; scanMode='development'; saveSettings();
  return { ok: true, projectRoot: root }; */
});
ipcMain.handle('doctor:get-project', async () => ({ installRoot: selectedInstallRoot, installedValid: isInstalledBazaar(selectedInstallRoot), mode: 'installed' }));

ipcMain.handle('doctor:choose-installed', async () => {
  try {
    const options = { title: 'اختر مجلد تثبيت Bazaar أو ملف Bazaar.exe', properties: ['openDirectory', 'openFile'],
      filters: [{ name: 'ملفات تشغيل Bazaar', extensions: ['exe'] }] };
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths?.[0]) return { ok: false, canceled: true };
    const root = resolveInstalledRoot(result.filePaths[0]);
    if (!root) return { ok: false, error: 'لم أجد ملفات تثبيت Bazaar داخل المسار المحدد. اختر مجلد التثبيت الذي يحتوي Bazaar.exe أو resources\\app.asar، أو اختر ملف التشغيل مباشرة.' };
    selectedInstallRoot = path.resolve(root); scanMode = 'installed'; saveSettings();
    return { ok: true, installRoot: selectedInstallRoot, mode: 'installed' };
  } catch (error) { return { ok: false, error: `تعذر فتح نافذة اختيار المسار: ${error.message}` }; }
});
ipcMain.handle('doctor:discover-installed', async()=>({candidates:await findInstalledCandidates()}));
ipcMain.handle('doctor:choose-installed-path', async (_event, root) => {
  if (!isInstalledBazaar(root)) return { ok: false, error: 'المسار المكتشف لم يعد يحتوي على ملفات تثبيت Bazaar.' };
  selectedInstallRoot = path.resolve(root); scanMode = 'installed'; saveSettings();
  return { ok: true, installRoot: selectedInstallRoot, mode: 'installed' };
});
ipcMain.handle('doctor:set-mode', async(_e,mode)=>{ return { ok: mode === 'installed', mode: 'installed', error: 'وضع العملاء يدعم البرنامج المثبت فقط.' }; /*
  if(mode==='installed'&&isInstalledBazaar(selectedInstallRoot)){scanMode='installed';saveSettings();return {ok:true,mode};}
  if(mode==='development'&&isProjectRoot(selectedProjectRoot)){scanMode='development';saveSettings();return {ok:true,mode};}
  return {ok:false,error:mode==='installed'?'اختر مجلد تثبيت Bazaar أولاً.':'اختر مجلد مشروع التطوير أولاً.'}; */
});

ipcMain.handle('doctor:diagnostics', diagnostics);

const BAZAAR_CACHE_DIR_NAMES = new Set(['cache', 'code cache', 'gpu cache', 'gpucache', 'dawncache', 'temp', 'tmp']);
const BAZAAR_TEMP_ROOT_NAMES = /^(bazaar|bazaar-kolchi-belma3qoul|bazaar kolchi bel ma3qoul)([-_ ].*)?$/i;
function cleanBazaarTemporaryFiles() {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const roots = new Set();
  const tempRoot = app.getPath('temp');
  const appDataRoot = app.getPath('appData');
  const localAppData = process.platform === 'win32' ? path.join(path.dirname(appDataRoot), 'Local') : appDataRoot;
  for (const parent of [tempRoot, localAppData]) {
    try {
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && BAZAAR_TEMP_ROOT_NAMES.test(entry.name)) roots.add(path.join(parent, entry.name));
      }
    } catch {}
  }
  // Also inspect the conventional Electron cache folders only under an identified Bazaar-specific profile.
  const cacheRoots = [];
  for (const root of roots) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && BAZAAR_CACHE_DIR_NAMES.has(entry.name.toLowerCase())) cacheRoots.push(path.join(root, entry.name));
      }
    } catch {}
  }
  let deletedFiles = 0, deletedBytes = 0, skippedFiles = 0;
  const errors = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { errors.push(`${dir}: ${e.message}`); return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isSymbolicLink()) { skippedFiles++; continue; }
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.isFile()) { skippedFiles++; continue; }
        const stat = fs.statSync(full);
        if (stat.mtimeMs > cutoff) { skippedFiles++; continue; }
        fs.unlinkSync(full);
        deletedFiles++;
        deletedBytes += stat.size;
      } catch (e) { skippedFiles++; if (errors.length < 20) errors.push(`${full}: ${e.message}`); }
    }
    // Remove only empty folders within an approved cache/temp root.
    try { if (dir !== path.dirname(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch {}
  }
  for (const root of cacheRoots) walk(root);
  return {
    ok: errors.length === 0,
    deletedFiles,
    deletedBytes,
    skippedFiles,
    scannedCacheFolders: cacheRoots.length,
    message: deletedFiles
      ? `تم حذف ${deletedFiles} ملفاً مؤقتاً قديماً وتحرير ${(deletedBytes / 1024 / 1024).toFixed(2)} MB.`
      : 'لم يتم العثور على ملفات مؤقتة قديمة وآمنة للحذف.',
    errors
  };
}

ipcMain.handle('doctor:auto-repair', async () => {
  if (scanMode !== 'installed') throw new Error('الإصلاح التلقائي متاح لوضع النسخة المثبتة فقط.');
  const actions = [];
  const cleanup = cleanBazaarTemporaryFiles();
  actions.push({
    action: 'clean-bazaar-temp',
    ok: cleanup.ok,
    message: `${cleanup.message} تم تجاوز الملفات الحديثة أو المستخدمة أو غير القابلة للحذف: ${cleanup.skippedFiles}.`,
    details: { deletedFiles: cleanup.deletedFiles, deletedBytes: cleanup.deletedBytes, skippedFiles: cleanup.skippedFiles, scannedCacheFolders: cleanup.scannedCacheFolders, errors: cleanup.errors }
  });
  const before = await diagnostics();
  if (!before.api?.ok) {
    const exePath = before.installed?.exePath;
    if (process.platform !== 'win32' || !exePath || !fs.existsSync(exePath)) {
      actions.push({ action: 'start-bazaar-api', ok: false, message: 'تعذر تحديد ملف تشغيل Bazaar أو أن تشغيله التلقائي غير مدعوم على هذا النظام.' });
    } else {
      try {
        const escapedExe = exePath.replace(/'/g, "''");
        const ps = `$p = Get-CimInstance Win32_Process -Filter "Name='${path.basename(exePath).replace(/'/g, "''")}'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -eq '${escapedExe}' }; if ($p) { 'RUNNING' } else { 'STOPPED' }`;
        const state = await execFileAsync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', ps], { timeout: 9000, windowsHide: true });
        if (state.stdout.trim().includes('RUNNING')) {
          actions.push({ action: 'start-bazaar-api', ok: false, message: 'تطبيق Bazaar يعمل بالفعل، لكن API لا يستجيب. لم أوقف التطبيق أو أشغّل نسخة ثانية حتى لا أخاطر بجلسة المستخدم أو قاعدة البيانات.' });
        } else {
          const approval = await dialog.showMessageBox(mainWindow, {
            type: 'warning',
            buttons: ['تشغيل Bazaar', 'إلغاء'],
            defaultId: 1,
            cancelId: 1,
            title: 'تأكيد تشغيل Bazaar',
            message: 'واجهة API لا تستجيب. هل تسمح بتشغيل تطبيق Bazaar المثبت؟',
            detail: 'سيتم تشغيل ملف التطبيق الأصلي فقط، دون إيقاف عمليات قائمة أو تعديل ملفات التثبيت. قد ينفذ Bazaar إجراءات بدء التشغيل الاعتيادية الخاصة به.'
          });
          if (approval.response === 0) {
            const child = spawn(exePath, [], { detached: true, stdio: 'ignore', windowsHide: false });
            child.unref();
            await new Promise(r => setTimeout(r, 7000));
            const apiAfterLaunch = await checkApi();
            actions.push({ action: 'start-bazaar-api', ok: apiAfterLaunch.ok, message: apiAfterLaunch.ok ? 'تم تشغيل Bazaar وأصبحت واجهة API تستجيب.' : `تم تشغيل تطبيق Bazaar، لكن API لم يستجب بعد (${apiAfterLaunch.error || `HTTP ${apiAfterLaunch.status || '—'}`}). لم يتم إجراء أي تعديل على قاعدة البيانات.` });
          } else {
            actions.push({ action: 'start-bazaar-api', ok: false, message: 'ألغيت عملية تشغيل Bazaar بناءً على اختيارك.' });
          }
        }
      } catch (error) {
        actions.push({ action: 'start-bazaar-api', ok: false, message: `تعذر التحقق من حالة Bazaar أو تشغيله: ${error.message}` });
      }
    }
  }
  const services = before.database?.services || [];
  const stopped = services.filter(s => s.status !== 'Running');
  if (process.platform === 'win32' && !before.database?.port?.ok && services.length === 1 && stopped.length === 1) {
    const service = stopped[0].name;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', `Start-Service -Name '${service.replace(/'/g, "''")}'`], { timeout: 12000, windowsHide: true });
      await new Promise(r => setTimeout(r, 1800));
      const port = await checkPort(5432);
      actions.push({ action: 'start-postgres', ok: port.ok, message: port.ok ? `تم تشغيل ${service} وأصبح المنفذ 5432 متاحاً.` : `تم إرسال أمر تشغيل ${service} لكن المنفذ 5432 لم يصبح متاحاً.` });
    } catch (error) {
      actions.push({ action: 'start-postgres', ok: false, message: `تعذر تشغيل ${service}: ${error.message}` });
    }
  }
  const after = await diagnostics();
  return { report: after, actions };
});
ipcMain.handle('doctor:database-inspect', async () => inspectInstalledDatabase());
ipcMain.handle('doctor:firebase-full-test', async () => sendFirebaseDiagnosticNotification());

const PROJECT_CHECKS = Object.freeze({
  hardening: { script: 'check', label: 'فحص سلامة الكود والإعدادات', timeout: 90000 },
  security: { script: 'audit:security', label: 'التدقيق الأمني', timeout: 90000 },
  tests: { script: 'test', label: 'اختبارات المشروع', timeout: 120000 },
  database: { script: 'db:audit', label: 'تدقيق سلامة البيانات (قراءة فقط)', timeout: 120000 }
});
async function runProjectCheck(root, checkId) {
  const check = PROJECT_CHECKS[checkId];
  if (!check) throw new Error('فحص غير معروف.');
  const pkg = readPackage(root);
  if (pkg.__error || !pkg.scripts || typeof pkg.scripts[check.script] !== 'string') {
    return { ok: false, checkId, label: check.label, output: `الأمر npm run ${check.script} غير موجود في package.json لهذا المشروع.` };
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const { stdout, stderr } = await execFileAsync(npm, ['run', check.script], {
      cwd: root, timeout: check.timeout, windowsHide: true, maxBuffer: 3 * 1024 * 1024,
      shell: process.platform === 'win32', env: { ...process.env, CI: '1', FORCE_COLOR: '0' }
    });
    return { ok: true, checkId, label: check.label, output: (stdout + '\n' + stderr).trim().slice(-18000) };
  } catch (error) {
    return {
      ok: false, checkId, label: check.label,
      output: ((error.stdout || '') + '\n' + (error.stderr || '') + '\n' + (error.killed ? 'انتهت مهلة الفحص.' : error.message)).trim().slice(-18000)
    };
  }
}
ipcMain.handle('doctor:project-check', async (_event, checkId) => {
  if (scanMode!=='development' || !isProjectRoot(selectedProjectRoot)) throw new Error('هذا الفحص متاح في وضع مشروع التطوير فقط.');
  return runProjectCheck(selectedProjectRoot, checkId);
});

ipcMain.handle('doctor:db-check', async () => {
  if (scanMode!=='development' || !isProjectRoot(selectedProjectRoot)) throw new Error('هذا الفحص متاح في وضع مشروع التطوير فقط.');
  return runDbCheck(selectedProjectRoot);
});
ipcMain.handle('doctor:repair', async (_event, action) => {
  if (scanMode!=='development' || !isProjectRoot(selectedProjectRoot)) throw new Error('هذا الفحص متاح في وضع مشروع التطوير فقط.');
  if (action === 'start-postgres') {
    if (process.platform !== 'win32') return { ok: false, message: 'تشغيل خدمة PostgreSQL تلقائياً مدعوم حالياً على Windows فقط.' };
    const result = await getPostgresServices();
    const stopped = result.services.filter(s => s.status !== 'Running');
    if (!stopped.length) return { ok: false, message: 'لم يتم العثور على خدمة PostgreSQL متوقفة قابلة للتشغيل.' };
    if (stopped.length !== 1 || result.services.length !== 1) return { ok: false, message: 'تم العثور على أكثر من خدمة PostgreSQL أو إعداد غير واضح. لم يتم تشغيل أي خدمة لتجنب التأثير على قاعدة بيانات أخرى.' };
    const service = stopped[0].name;
    try {
      await execFileAsync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', `Start-Service -Name '${service.replace(/'/g, "''")}'`], { timeout: 12000, windowsHide: true });
      await new Promise(r => setTimeout(r, 1600));
      const port = await checkPort(5432);
      return { ok: port.ok, message: port.ok ? `تم تشغيل ${service} وأصبح المنفذ 5432 متاحاً.` : `تم إرسال أمر تشغيل ${service} لكن المنفذ 5432 لم يصبح متاحاً. قد تحتاج صلاحيات مسؤول.` };
    } catch (error) { return { ok: false, message: `تعذر تشغيل خدمة PostgreSQL: ${error.message}. جرّب تشغيل Bazaar Doctor كمسؤول.` }; }
  }
  if (action === 'start-api') {
    if (apiProcess && !apiProcess.killed) return { ok: false, message: 'بدأ Bazaar Doctor تشغيل API بالفعل.' };
    const current = await checkApi();
    if (current.ok) return { ok: true, message: 'خادم API يعمل بالفعل.' };
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    apiProcess = spawn(npm, ['run', 'api'], { cwd: selectedProjectRoot, env: { ...process.env }, windowsHide: true, detached: false, stdio: 'ignore', shell: process.platform === 'win32' });
    const child = apiProcess;
    child.once('error', error => { apiProcess = null; console.error('API launch error:', error); });
    child.once('exit', () => { if (apiProcess === child) apiProcess = null; });
    await new Promise(r => setTimeout(r, 2200));
    const check = await checkApi();
    return { ok: check.ok, message: check.ok ? 'تم تشغيل API والتحقق من استجابته.' : 'تم إرسال أمر تشغيل API لكن فحص /api/health لم يؤكد الجاهزية. راجع إعدادات قاعدة البيانات وسجل التشغيل.' };
  }
  return { ok: false, message: 'إجراء الإصلاح غير معروف أو غير مسموح.' };
});
ipcMain.handle('doctor:export-report', async () => {
  const report = await diagnostics();
  const result = await dialog.showSaveDialog({ title: 'حفظ تقرير Bazaar Doctor', defaultPath: `Bazaar-Doctor-${new Date().toISOString().slice(0,10)}.json`, filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  fs.writeFileSync(result.filePath, JSON.stringify(report, null, 2), 'utf8');
  return { ok: true, filePath: result.filePath };
});
ipcMain.handle('doctor:open-project-folder', async () => {
  if (!isProjectRoot(selectedProjectRoot)) return { ok: false };
  await shell.openPath(selectedProjectRoot); return { ok: true };
});
function createWindow() {
  const win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 960, minHeight: 680,
    title: 'Bazaar Doctor', icon: path.join(__dirname, '..', 'build', 'icon.ico'), autoHideMenuBar: true, backgroundColor: '#f3f6fb',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  mainWindow = win;
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  win.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));
}
app.whenReady().then(() => {
  // Show the UI immediately. Discovery runs asynchronously from the renderer;
  // registry queries must never block BrowserWindow creation.
  const settings = loadSettings();
  selectedProjectRoot = settings.projectRoot || null;
  selectedInstallRoot = settings.installRoot || null;
  scanMode = 'installed';
  createWindow();
});
app.on('window-all-closed', () => { if (apiProcess && !apiProcess.killed) apiProcess.kill(); if (process.platform !== 'darwin') app.quit(); });
