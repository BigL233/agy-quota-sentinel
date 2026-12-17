import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const POWERSHELL_AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapePsSingleQuoted(str) {
  return String(str || '').replace(/'/g, "''");
}

function escapeAppleScript(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Encodes arbitrary UTF-16 string safely into a VBScript expression using ChrW()
 * so Chinese characters, quotes, and newlines render flawlessly on any Windows codepage.
 */
function toVbsStringExpr(str) {
  const s = String(str || '');
  if (!s) return '""';
  const parts = [];
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 10) parts.push('vbCrLf');
    else if (code === 13) continue;
    else parts.push(`ChrW(${code})`);
  }
  // Group into chunks so VBScript line length stays compact
  const chunks = [];
  for (let i = 0; i < parts.length; i += 40) {
    chunks.push(parts.slice(i, i + 40).join('&'));
  }
  return chunks.join(' & _\r\n  ');
}

function runCommand(bin, args, timeoutMs = 12_000) {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ ok: false, error: 'notification command timed out' });
    }, timeoutMs);
    timer.unref?.();

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c) => { stderr += c; });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `exit ${code}` });
    });
  });
}

/**
 * Fires a clean, system-wide TopMost global alert dialog with ZERO console window flash.
 * On Windows, uses native `wscript.exe` (GUI subsystem) with `vbSystemModal` (4096) + `vbExclamation` (48).
 */
export function sendGlobalModalAlert({ title, body, sound = true }) {
  try {
    if (process.platform === 'win32') {
      const vbsPath = path.join(os.tmpdir(), `agy-sentinel-alert-${Date.now()}.vbs`);
      const vbs = [
        'Option Explicit',
        'Dim msgTitle, msgBody, fso',
        `msgTitle = ${toVbsStringExpr(title)}`,
        `msgBody = ${toVbsStringExpr(body)}`,
        // 4096 (vbSystemModal / TopMost over all windows) + 48 (vbExclamation + native alert sound)
        'MsgBox msgBody, 4096 + 48, msgTitle',
        'On Error Resume Next',
        'Set fso = CreateObject("Scripting.FileSystemObject")',
        'fso.DeleteFile WScript.ScriptFullName, True',
      ].join('\r\n');

      fs.writeFileSync(vbsPath, vbs, 'ascii');
      const child = spawn('wscript.exe', ['//NoLogo', vbsPath], {
        stdio: 'ignore',
        detached: true,
        windowsHide: false,
      });
      child.unref();

      if (sound) {
        // Optional subtle two-tone chime via hidden PowerShell
        const beepCmd = '[console]::beep(988, 160); Start-Sleep -Milliseconds 60; [console]::beep(1318, 220)';
        const beepChild = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', beepCmd], {
          stdio: 'ignore',
          detached: true,
          windowsHide: true,
        });
        beepChild.unref();
      }
      return { ok: true };
    }

    if (process.platform === 'darwin') {
      const script = `display alert "${escapeAppleScript(title)}" message "${escapeAppleScript(body)}" as critical`;
      const child = spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true });
      child.unref();
      return { ok: true };
    }

    const child = spawn('notify-send', ['-u', 'critical', '-t', '0', String(title), String(body)], {
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Fires a native OS toast notification (Windows 10/11 WinRT Toast / macOS Notification / Linux notify-send).
 */
export async function sendToastNotification({ title, body, sound = true }) {
  if (process.platform === 'win32') {
    const xmlLiteral = `<toast scenario="alarm"><visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text><text>${escapeXml(body)}</text></binding></visual></toast>`;
    const psXmlSingle = escapePsSingleQuoted(xmlLiteral);
    const psTitleSingle = escapePsSingleQuoted(title);
    const psBodySingle = escapePsSingleQuoted(body);
    const psScript = `
$ErrorActionPreference = 'Stop'
${sound ? 'try { [console]::beep(880, 140); Start-Sleep -Milliseconds 60; [console]::beep(1175, 180) } catch {}' : ''}
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('${psXmlSingle}')
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_AUMID}')
  $notifier.Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  $ni = New-Object System.Windows.Forms.NotifyIcon
  $ni.Icon = [System.Drawing.SystemIcons]::Warning
  $ni.Visible = $true
  $ni.ShowBalloonTip(5000, '${psTitleSingle}', '${psBodySingle}', [System.Windows.Forms.ToolTipIcon]::Warning)
  Start-Sleep -Seconds 3
  $ni.Dispose()
}
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    return runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], 12_000);
  }

  if (process.platform === 'darwin') {
    const script = `display notification "${escapeAppleScript(body)}" with title "${escapeAppleScript(title)}"${sound ? ' sound name "Glass"' : ''}`;
    return runCommand('osascript', ['-e', script]);
  }

  return runCommand('notify-send', ['-u', 'critical', String(title), String(body)]);
}

async function postJson(url, payload, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 160)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export async function dispatchAlerts(notifications, alertPayload) {
  const { title, body, event } = alertPayload;
  const results = [];

  const useModal = Boolean(notifications.modalDialog);
  if (useModal) {
    const r = sendGlobalModalAlert({ title, body, sound: Boolean(notifications.sound) });
    results.push({ channel: 'modalDialog', ...r });
  }

  if (notifications.toast) {
    const playToastSound = Boolean(notifications.sound) && !useModal;
    const r = await sendToastNotification({ title, body, sound: playToastSound });
    results.push({ channel: 'toast', ...r });
  }

  if (notifications.discordWebhook) {
    const isTest = event?.kind === 'test';
    const r = await postJson(notifications.discordWebhook, {
      username: 'AGY Quota Sentinel',
      embeds: [
        {
          title,
          description: body,
          color: isTest ? 0x38bdf8 : 0xf43f5e,
          timestamp: new Date().toISOString(),
          footer: { text: 'AGY Quota Sentinel v2 · Distributed Guard' },
        },
      ],
    });
    results.push({ channel: 'discord', ...r });
  }

  if (notifications.barkUrl) {
    const base = notifications.barkUrl.replace(/\/+$/, '');
    const r = await postJson(base, {
      title,
      body,
      group: 'AGY Quota Sentinel',
      level: 'timeSensitive',
    });
    results.push({ channel: 'bark', ...r });
  }

  if (notifications.serverChanKey) {
    const key = notifications.serverChanKey.trim();
    const url = key.startsWith('http') ? key : `https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`;
    const r = await postJson(url, { title, desp: body });
    results.push({ channel: 'serverchan', ...r });
  }

  if (notifications.feishuWebhook) {
    const r = await postJson(notifications.feishuWebhook, {
      msg_type: 'text',
      content: { text: `${title}\n${body}` },
    });
    results.push({ channel: 'feishu', ...r });
  }

  if (notifications.dingtalkWebhook) {
    const r = await postJson(notifications.dingtalkWebhook, {
      msgtype: 'text',
      text: { content: `${title}\n${body}` },
    });
    results.push({ channel: 'dingtalk', ...r });
  }

  if (notifications.telegramBotToken && notifications.telegramChatId) {
    const url = `https://api.telegram.org/bot${encodeURIComponent(notifications.telegramBotToken)}/sendMessage`;
    const r = await postJson(url, {
      chat_id: notifications.telegramChatId,
      text: `${title}\n${body}`,
    });
    results.push({ channel: 'telegram', ...r });
  }

  if (notifications.customWebhook) {
    const r = await postJson(notifications.customWebhook, {
      source: 'agy-quota-sentinel',
      title,
      body,
      timestamp: new Date().toISOString(),
      event: event || null,
    });
    results.push({ channel: 'customWebhook', ...r });
  }

  return results;
}
