/**
 * CourseVault Bulk Downloader - Options Script
 */
import { pickTargetDirectory, getDirectoryHandle, getTargetFolderName, getCustomTargetFolder, setCustomTargetFolder } from '../core/storage.js';

document.addEventListener('DOMContentLoaded', () => {
  const optExtensionEnabled = document.getElementById('opt-extension-enabled');
  const btnOptionsChooseFolder = document.getElementById('btn-options-choose-folder');
  const btnOptionsCustomPath = document.getElementById('btn-options-custom-path');
  const optionsFolderStatus = document.getElementById('options-folder-status');
  const optSaveAsPrompt = document.getElementById('opt-save-as-prompt');
  const defaultQuality = document.getElementById('default-quality');
  const fallbackRule = document.getElementById('fallback-rule');
  const padNumbers = document.getElementById('pad-numbers');
  const subfolderMode = document.getElementById('subfolder-mode');
  const maxPathLen = document.getElementById('max-path-len');
  const concurrency = document.getElementById('concurrency');
  const hlsConcurrency = document.getElementById('hls-concurrency');
  const speedCap = document.getElementById('speed-cap');
  const scheduleEnabled = document.getElementById('schedule-enabled');
  const scheduleTimesRow = document.getElementById('schedule-times-row');
  const scheduleStart = document.getElementById('schedule-start');
  const scheduleEnd = document.getElementById('schedule-end');
  const toleranceSec = document.getElementById('tolerance-sec');
  const maxRetries = document.getElementById('max-retries');
  const btnSave = document.getElementById('btn-save-settings');
  const saveStatus = document.getElementById('save-status');

  async function updateFolderStatusUI() {
    if (!optionsFolderStatus) return;
    try {
      const handle = await getDirectoryHandle('default');
      if (handle && handle.name) {
        optionsFolderStatus.textContent = `📁 Direct Disk Streaming Active: ${handle.name} (Directly writing to selected drive)`;
        optionsFolderStatus.style.color = '#34d399';
        return;
      }
    } catch (e) {}

    try {
      const customPath = await getCustomTargetFolder();
      if (customPath) {
        const cleanPath = customPath.replace(/^[\\\/]+|[\\\/]+$/g, '');
        const display = /^[a-zA-Z]:/.test(cleanPath) ? cleanPath : `D:\\${cleanPath}`;
        optionsFolderStatus.textContent = `📁 Target Download Destination: ${display}`;
        optionsFolderStatus.style.color = '#34d399';
        return;
      }
    } catch (e) {}

    try {
      const savedName = await getTargetFolderName();
      const folder = (savedName && savedName !== 'CourseVault' && savedName !== 'trms') ? savedName : 'COURSES';
      optionsFolderStatus.textContent = `📁 Target Download Destination: D:\\${folder}`;
      optionsFolderStatus.style.color = '#34d399';
    } catch (e) {
      optionsFolderStatus.textContent = '📁 Target Download Destination: D:\\COURSES';
      optionsFolderStatus.style.color = '#34d399';
    }
  }

  updateFolderStatusUI();

  if (btnOptionsChooseFolder) {
    btnOptionsChooseFolder.addEventListener('click', async () => {
      try {
        const handle = await pickTargetDirectory(true);
        if (handle) {
          await updateFolderStatusUI();
          alert(`Destination drive/folder successfully set to: ${handle.name}\nDirect Disk Streaming is now active!`);
        }
      } catch (err) {
        if (err && err.name !== 'AbortError') {
          const fallback = prompt(`Folder selection: ${err.message}\n\nEnter custom folder or drive path directly (e.g. D:\\COURSES):`, 'D:\\COURSES');
          if (fallback !== null && fallback.trim() !== '') {
            await setCustomTargetFolder(fallback.trim());
            await updateFolderStatusUI();
          }
        }
      }
    });
  }

  if (btnOptionsCustomPath) {
    btnOptionsCustomPath.addEventListener('click', async () => {
      const current = await getCustomTargetFolder();
      const input = prompt(
        'Enter custom destination folder or drive path (e.g., D:\\COURSES or D:\\MyVideos):',
        current || 'D:\\COURSES'
      );
      if (input !== null && input.trim() !== '') {
        await setCustomTargetFolder(input.trim());
        await updateFolderStatusUI();
      }
    });
  }

  scheduleEnabled.addEventListener('change', () => {
    scheduleTimesRow.style.display = scheduleEnabled.checked ? 'flex' : 'none';
  });

  // Load existing settings
  chrome.storage.local.get(['settings', 'extensionEnabled'], (res) => {
    optExtensionEnabled.checked = res.extensionEnabled !== false;
    const s = res.settings || {};
    if (optSaveAsPrompt) optSaveAsPrompt.checked = !!s.saveAsPrompt;
    if (s.defaultQuality) defaultQuality.value = s.defaultQuality;
    if (s.fallbackRule) fallbackRule.value = s.fallbackRule;
    if (s.padNumbers !== undefined) padNumbers.checked = !!s.padNumbers;
    if (s.subfolderMode) subfolderMode.value = s.subfolderMode;
    if (s.maxPathLength) maxPathLen.value = s.maxPathLength;
    if (s.concurrency) concurrency.value = s.concurrency;
    if (s.hlsConcurrency) hlsConcurrency.value = s.hlsConcurrency;
    if (s.speedCapMBs !== undefined) speedCap.value = s.speedCapMBs;
    if (s.toleranceSec) toleranceSec.value = s.toleranceSec;
    if (s.maxRetries) maxRetries.value = s.maxRetries;

    if (s.schedule) {
      scheduleEnabled.checked = !!s.schedule.enabled;
      scheduleTimesRow.style.display = s.schedule.enabled ? 'flex' : 'none';
      if (s.schedule.startTime) scheduleStart.value = s.schedule.startTime;
      if (s.schedule.endTime) scheduleEnd.value = s.schedule.endTime;
    }
  });

  btnSave.addEventListener('click', () => {
    const newSettings = {
      saveAsPrompt: optSaveAsPrompt ? optSaveAsPrompt.checked : false,
      defaultQuality: (defaultQuality && defaultQuality.value) ? defaultQuality.value : 'best',
      fallbackRule: (fallbackRule && fallbackRule.value) ? fallbackRule.value : 'best',
      padNumbers: padNumbers.checked,
      subfolderMode: subfolderMode.value,
      maxPathLength: parseInt(maxPathLen.value, 10) || 240,
      concurrency: parseInt(concurrency.value, 10) || 6,
      hlsConcurrency: parseInt(hlsConcurrency.value, 10) || 24,
      speedCapMBs: parseFloat(speedCap.value) || 0,
      toleranceSec: parseFloat(toleranceSec.value) || 1.0,
      maxRetries: parseInt(maxRetries.value, 10) || 6,
      schedule: {
        enabled: scheduleEnabled.checked,
        startTime: scheduleStart.value,
        endTime: scheduleEnd.value
      }
    };

    const isExtensionEnabled = optExtensionEnabled.checked;

    chrome.storage.local.set({ settings: newSettings, extensionEnabled: isExtensionEnabled }, () => {
      chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: newSettings });
      chrome.runtime.sendMessage({ type: 'TOGGLE_EXTENSION', enabled: isExtensionEnabled });
      saveStatus.textContent = 'Settings saved successfully!';
      setTimeout(() => {
        saveStatus.textContent = '';
      }, 3000);
    });
  });

  // Direct disk commit listener in options page (writes directly to D: when options is open)
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'COMMIT_FILE_FROM_BLOB_URL') {
      (async () => {
        try {
          const handle = await getDirectoryHandle('default');
          if (!handle) {
            sendResponse({ success: false, error: 'No directory handle in options' });
            return;
          }
          const fileHandle = await handle.getFileHandle(message.filename, { create: true });
          const writable = await fileHandle.createWritable();
          const resp = await fetch(message.blobUrl);
          if (resp.body && typeof resp.body.pipeTo === 'function') {
            await resp.body.pipeTo(writable);
          } else {
            const buf = await resp.arrayBuffer();
            await writable.write(buf);
            await writable.close();
          }
          console.log(`[Options] Direct disk commit successful for ${message.filename}`);
          sendResponse({ success: true, folderName: handle.name });
        } catch (err) {
          console.warn('[Options] Direct disk commit failed:', err);
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }
  });
});

