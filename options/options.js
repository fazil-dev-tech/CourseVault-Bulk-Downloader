/**
 * CourseVault Bulk Downloader - Options Script
 */

document.addEventListener('DOMContentLoaded', () => {
  const optExtensionEnabled = document.getElementById('opt-extension-enabled');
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

  scheduleEnabled.addEventListener('change', () => {
    scheduleTimesRow.style.display = scheduleEnabled.checked ? 'flex' : 'none';
  });

  // Load existing settings
  chrome.storage.local.get(['settings', 'extensionEnabled'], (res) => {
    optExtensionEnabled.checked = res.extensionEnabled !== false;
    const s = res.settings || {};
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
});

